import { HarnessError } from '@cloud-harness/contracts';
import { inspectContainer, removeContainer, runDocker, type CommandResult } from './docker-engine.js';
import { EXECUTOR_HARDENING_ARGS, isSafeBindPath } from './toolbox-runner.js';

/**
 * The network-disabled tool sandbox of a `dependency-access` workspace's agents (the second phase of the
 * dependency bootstrap, see docs/adr/0012-two-phase-dependency-bootstrap.md).
 *
 * Agents never run their tools in a networked executor. On a `network-none` workspace they use its
 * executor; on a `dependency-access` workspace every agent tool call runs in this sibling container
 * instead. It mounts the same checkout, carries the executor hardening and resource bounds, and differs
 * from the executor in exactly the ways that keep an agent off the network and away from credentials:
 *
 * - `--network none` is fixed here and never derived from the workspace profile, and the started
 *   container is inspected and refused unless Docker reports that network mode;
 * - it receives no env file, so no runtime secret (GH_TOKEN included) is in any agent command;
 * - the user tools directory is mounted read-only and the shared download cache is replaced by a private
 *   tmpfs, so an agent cannot plant a binary or a poisoned cache entry that the networked executor later runs.
 *
 * Each sandbox carries the managed, instance, workspace, role and generation labels. A sandbox is reused
 * only while every label matches and it is running unpaused; anything else is removed by its exact name
 * and recreated. Removal checks the labels first, so cleanup never touches a container this workspace
 * does not own.
 */

export const AGENT_SANDBOX_ROLE = 'agent-tool-sandbox';
const SANDBOX_NAME = /^cloud-harness-ag-[a-z0-9_-]{16}$/u;
const INSTANCE_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{16,128}$/u;
const ENV_ENTRY = /^[A-Z][A-Z0-9_]{0,63}=[^\0\n\r]{0,4096}$/u;
/** The private download cache of a sandbox; tool caches written there die with the container. */
const CACHE_TMPFS = '/var/cache/harness:rw,nosuid,nodev,size=256m';

export type AgentSandboxMount = { source: string; target: string };

export type AgentSandboxSpec = {
  workspaceId: string;
  generation: number;
  image: string;
  /** Host path of the checkout tree the executor mounts at /workspace. */
  repositoryPath: string;
  toolsPath: string;
  ownerSkillsPath: string;
  /** Further read-only mounts: the built-in skills and the workspace's managed package releases. */
  readOnlyMounts: readonly AgentSandboxMount[];
  /** Fixed, non-secret environment entries (KEY=VALUE). */
  env: readonly string[];
};

export type AgentSandboxDocker = {
  run(args: string[], options: { timeoutMs: number; maxBytes: number }): Promise<CommandResult>;
  inspect(name: string): Promise<Record<string, unknown> | undefined>;
  remove(name: string): Promise<void>;
};

export function agentSandboxName(workspaceId: string): string {
  return `cloud-harness-ag-${workspaceId.slice(3, 19).toLowerCase()}`;
}

/** The complete `docker create` argument list of one sandbox. Validated, so no value can inject an option. */
export function agentSandboxCreateArgs(spec: AgentSandboxSpec, instanceId: string): string[] {
  const name = agentSandboxName(spec.workspaceId);
  if (!SANDBOX_NAME.test(name) || !INSTANCE_ID.test(instanceId) || !WORKSPACE_ID.test(spec.workspaceId)
    || !Number.isSafeInteger(spec.generation) || spec.generation < 1) {
    throw new HarnessError('INTERNAL_ERROR', 'agent sandbox identity is invalid', 500, false);
  }
  const mounts: Array<[string, string, 'rw' | 'ro']> = [
    [spec.repositoryPath, '/workspace', 'rw'],
    [spec.toolsPath, '/opt/user-tools', 'ro'],
    [spec.ownerSkillsPath, '/opt/cloud-harness/owner-skills', 'ro'],
    ...spec.readOnlyMounts.map((mount): [string, string, 'ro'] => [mount.source, mount.target, 'ro'])
  ];
  for (const [source, target] of mounts) {
    if (!isSafeBindPath(source) || !isSafeBindPath(target) || source.includes(':') || target.includes(':')) {
      throw new HarnessError('INTERNAL_ERROR', 'agent sandbox mount is invalid', 500, false);
    }
  }
  for (const entry of spec.env) {
    if (!ENV_ENTRY.test(entry)) throw new HarnessError('INTERNAL_ERROR', 'agent sandbox environment is invalid', 500, false);
  }
  return [
    'create', '--name', name,
    '--label', 'cloud-harness.managed=true',
    '--label', `cloud-harness.instance=${instanceId}`,
    '--label', `cloud-harness.workspace=${spec.workspaceId}`,
    '--label', `cloud-harness.role=${AGENT_SANDBOX_ROLE}`,
    '--label', `cloud-harness.generation=${spec.generation}`,
    ...EXECUTOR_HARDENING_ARGS,
    '--tmpfs', CACHE_TMPFS,
    '--network', 'none',
    '--workdir', '/workspace',
    ...mounts.flatMap(([source, target, mode]) => ['--volume', `${source}:${target}:${mode}`]),
    ...spec.env.flatMap((entry) => ['--env', entry]),
    spec.image
  ];
}

type Inspected = {
  Config?: { Labels?: Record<string, string> };
  HostConfig?: { NetworkMode?: string };
  State?: { Running?: boolean; Paused?: boolean };
};

function labelsOf(inspected: Record<string, unknown>): Record<string, string> {
  return (inspected as Inspected).Config?.Labels ?? {};
}

export class AgentToolSandboxes {
  private readonly docker: AgentSandboxDocker;
  private readonly pending = new Map<string, Promise<string>>();
  private readonly removals = new Map<string, Promise<void>>();

  constructor(private readonly instanceId: string, docker: Partial<AgentSandboxDocker> = {}) {
    this.docker = {
      run: docker.run ?? (async (args, options) => await runDocker(args, options)),
      inspect: docker.inspect ?? inspectContainer,
      remove: docker.remove ?? removeContainer
    };
  }

  /** True while a sandbox of this workspace is being created; a pause of the workspace must wait for it. */
  creating(workspaceId: string): boolean {
    return this.pending.has(workspaceId);
  }

  /**
   * The running sandbox of this workspace generation, created when missing. Concurrent callers share one
   * creation. Every failure refuses the call; nothing falls back to the networked executor.
   */
  async ensure(workspaceId: string, generation: number, spec: () => Promise<AgentSandboxSpec>): Promise<string> {
    // A release that is removing the sandbox finishes first, so a new caller never adopts a dying container.
    const removal = this.removals.get(workspaceId);
    if (removal) await removal.catch(() => undefined);
    const inFlight = this.pending.get(workspaceId);
    if (inFlight) return await inFlight;
    const task = this.ensureNow(workspaceId, generation, spec).finally(() => this.pending.delete(workspaceId));
    this.pending.set(workspaceId, task);
    return await task;
  }

  /** Removes this workspace's sandbox, and only a container whose labels name this instance and workspace. */
  async remove(workspaceId: string): Promise<void> {
    const name = agentSandboxName(workspaceId);
    const inspected = await this.docker.inspect(name);
    if (!inspected || !this.owns(inspected, workspaceId)) return;
    await this.docker.remove(name);
  }

  /**
   * Removes an idle sandbox. `stillIdle` is asked right before the container is removed, after every
   * await, and a sandbox being created or a false answer keeps it. Until the removal ends, `ensure` waits
   * for it, so an agent that starts meanwhile gets a new sandbox instead of the one being removed.
   * Returns whether it removed the container.
   */
  async release(workspaceId: string, stillIdle: () => boolean): Promise<boolean> {
    const name = agentSandboxName(workspaceId);
    const inspected = await this.docker.inspect(name);
    if (!inspected || !this.owns(inspected, workspaceId)) return false;
    if (this.pending.has(workspaceId) || this.removals.has(workspaceId) || !stillIdle()) return false;
    const removal = this.docker.remove(name).finally(() => this.removals.delete(workspaceId));
    this.removals.set(workspaceId, removal);
    await removal;
    return true;
  }

  private async ensureNow(workspaceId: string, generation: number, specFactory: () => Promise<AgentSandboxSpec>): Promise<string> {
    const name = agentSandboxName(workspaceId);
    const existing = await this.docker.inspect(name);
    if (existing && this.usable(existing, workspaceId, generation)) return name;
    if (existing) {
      // A same-named container this workspace does not own is never removed; the call is refused instead.
      if (!this.owns(existing, workspaceId)) {
        throw new HarnessError('UNAVAILABLE', 'the agent tool sandbox name is held by a container this workspace does not own', 503, false);
      }
      await this.docker.remove(name);
    }
    const spec = await specFactory();
    if (spec.workspaceId !== workspaceId || spec.generation !== generation) {
      throw new HarnessError('INTERNAL_ERROR', 'agent sandbox specification names another workspace', 500, false);
    }
    const created = await this.docker.run(agentSandboxCreateArgs(spec, this.instanceId), { timeoutMs: 30_000, maxBytes: 65_536 });
    if (created.exitCode !== 0) {
      // A failed create may mean another container took the name meanwhile; only an owned one is removed.
      await this.remove(workspaceId).catch(() => undefined);
      throw new HarnessError('UNAVAILABLE', 'the agent tool sandbox could not be created', 503, true);
    }
    const started = await this.docker.run(['start', name], { timeoutMs: 30_000, maxBytes: 65_536 });
    const verified = started.exitCode === 0 ? await this.docker.inspect(name) : undefined;
    if (!verified || !this.usable(verified, workspaceId, generation)) {
      await this.remove(workspaceId).catch(() => undefined);
      throw new HarnessError('UNAVAILABLE', 'the agent tool sandbox did not start network-disabled', 503, true);
    }
    return name;
  }

  private owns(inspected: Record<string, unknown>, workspaceId: string): boolean {
    const labels = labelsOf(inspected);
    return labels['cloud-harness.managed'] === 'true'
      && labels['cloud-harness.instance'] === this.instanceId
      && labels['cloud-harness.workspace'] === workspaceId
      && labels['cloud-harness.role'] === AGENT_SANDBOX_ROLE;
  }

  private usable(inspected: Record<string, unknown>, workspaceId: string, generation: number): boolean {
    const state = (inspected as Inspected).State;
    return this.owns(inspected, workspaceId)
      && labelsOf(inspected)['cloud-harness.generation'] === String(generation)
      && (inspected as Inspected).HostConfig?.NetworkMode === 'none'
      && state?.Running === true && state.Paused !== true;
  }
}
