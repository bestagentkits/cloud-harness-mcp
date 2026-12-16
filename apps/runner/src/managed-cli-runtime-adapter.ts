import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ManagedCliRuntimeManifestSchema,
  type ManagedCliRuntimeEntry,
  type ManagedCliRuntimeId,
  type ManagedCliRuntimeManifest
} from '@cloud-harness/contracts';
import {
  AGENT_RUNTIME_ADAPTER_VERSION,
  PI_SESSION_HOSTS,
  runnerProtocolLifecycle,
  type AgentModelApi,
  type AgentRuntimeAdapter,
  type AgentRuntimeCapabilities,
  type AgentRuntimeProbe
} from './agent-runtime-adapter.js';
import { runDocker } from './docker-engine.js';
import { assertManagedCliVersionSupported, ManagedCliVersionRefusedError } from './managed-cli-version-gate.js';

/**
 * Where the opt-in agent image build installs the pinned CLIs (`docker/agent.Dockerfile`). It must
 * stay identical to `MANAGED_CLI_BIN_DIR` in apps/agent-runtime/src/managed-cli/descriptors.ts.
 */
export const MANAGED_CLI_BIN_DIR = '/opt/managed-cli-runtimes/node_modules/.bin';

/**
 * The Model Gateway wire APIs each managed CLI can drive in API-key mode. Codex speaks the
 * Responses API. Claude Code speaks only the Anthropic Messages API, which the gateway does not
 * route yet, so every Claude Code spawn is refused until it does, rather than handing it a
 * gateway it cannot use.
 */
export const MANAGED_CLI_MODEL_APIS: Readonly<Record<ManagedCliRuntimeId, readonly AgentModelApi[]>> = Object.freeze({
  codex: Object.freeze(['openai-responses'] as const),
  'claude-code': Object.freeze([] as const)
});

/** How long a refused version check is reused before the agent image is checked again. */
export const MANAGED_CLI_REFUSAL_TTL_MS = 30_000;

/** Reads the installed CLI's `--version` output; rejects when the CLI cannot be run. */
export type ManagedCliVersionReader = (entry: ManagedCliRuntimeEntry) => Promise<string>;

export interface ManagedCliRuntimeOptions {
  /** The instance switch of each managed CLI engine; off unless the operator turns it on. */
  readonly enabled: Readonly<Record<ManagedCliRuntimeId, boolean>>;
  /** The checked-in compatibility manifest; read only when at least one engine is on. */
  readonly manifest?: () => ManagedCliRuntimeManifest;
  readonly readVersion?: ManagedCliVersionReader;
}

export const MANAGED_CLI_RUNTIMES_OFF: ManagedCliRuntimeOptions = Object.freeze({
  enabled: Object.freeze({ codex: false, 'claude-code': false })
});

/** The checked-in manifest beside the runner package (`apps/runner/managed-cli-runtimes.json`). */
export function loadManagedCliRuntimeManifest(path = fileURLToPath(new URL('../managed-cli-runtimes.json', import.meta.url))): ManagedCliRuntimeManifest {
  return ManagedCliRuntimeManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * Reads a CLI's version from the agent image with the same confinement as a run and no network,
 * so the probe sees the exact executable a session would start.
 */
export function agentImageVersionReader(image: string): ManagedCliVersionReader {
  // Keyed by image ID and command, so the same image is run once and a retagged image again.
  const byImage = new Map<string, Promise<string>>();
  return async (entry) => {
    const inspected = await runDocker(['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 15_000, maxBytes: 1_024 });
    const imageId = inspected.stdout.trim();
    if (inspected.exitCode !== 0 || !/^sha256:[0-9a-f]{64}$/u.test(imageId)) throw new Error(`the agent image ${image} is not available`);
    const key = `${imageId}:${entry.command}`;
    let pending = byImage.get(key);
    if (!pending) {
      pending = readImageVersion(imageId, entry);
      byImage.set(key, pending);
      // Only an accepted read is kept; a failure is retried by the next probe after the adapter's TTL.
      pending.catch(() => byImage.delete(key));
    }
    return await pending;
  };
}

async function readImageVersion(image: string, entry: ManagedCliRuntimeEntry): Promise<string> {
  const result = await runDocker([
    'run', '--rm', '--pull', 'never', '--network', 'none',
    '--user', '10001:10001', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '64', '--memory', '256m', '--cpus', '0.5',
    '--env', 'HOME=/tmp',
    '--label', 'cloud-harness.managed-cli-probe=true',
    '--entrypoint', `${MANAGED_CLI_BIN_DIR}/${entry.command}`,
    image, '--version'
  ], { timeoutMs: 30_000, maxBytes: 4_096 });
  if (result.exitCode !== 0) throw new Error(`${entry.displayName} is not installed in the agent image; rebuild it with INCLUDE_MANAGED_CLI_RUNTIMES=true`);
  return result.stdout;
}

/**
 * A managed official CLI as an engine (ADR 0015). Each run is one bounded noninteractive CLI
 * invocation in the agent container, whose driver translates the CLI's JSON events into runner
 * records, so the runner side is the runner-protocol lifecycle. It keeps no session and is never
 * continued: a run interrupted by a runner restart ends interrupted and is never replayed.
 *
 * The probe refuses the engine while it is off, while the agent image lacks the CLI, and while
 * the installed version falls outside the manifest range. Concurrent probes share one check; a
 * refusal is reused for `MANAGED_CLI_REFUSAL_TTL_MS`. The image reader caches accepted output per
 * image ID, so a retagged image is checked again.
 */
export function managedCliAdapter(
  kind: ManagedCliRuntimeId,
  enabled: boolean,
  entry: ManagedCliRuntimeEntry | undefined,
  readVersion: ManagedCliVersionReader | undefined,
  options: { readonly now?: () => number } = {}
): AgentRuntimeAdapter {
  if (enabled && (!entry || !readVersion)) throw new Error(`the ${kind} agent runtime is enabled without a manifest entry and version reader`);
  if (entry && entry.id !== kind) throw new Error(`manifest entry ${entry.id} does not describe the ${kind} agent runtime`);
  if (entry && entry.agentRuntimePortVersion !== AGENT_RUNTIME_ADAPTER_VERSION) {
    throw new Error(`the ${kind} manifest entry targets port version ${entry.agentRuntimePortVersion}; this runner implements ${AGENT_RUNTIME_ADAPTER_VERSION}`);
  }
  const capabilities: AgentRuntimeCapabilities = Object.freeze({
    enabled,
    continuable: false,
    sessionHost: PI_SESSION_HOSTS[kind],
    resumesUnfinishedWork: false,
    modelApis: MANAGED_CLI_MODEL_APIS[kind],
    ...(entry ? { adapterRevision: entry.adapterRevision } : {})
  });
  const now = options.now ?? Date.now;
  /** The version check in flight, shared by concurrent probes. */
  let inFlight: Promise<AgentRuntimeProbe | string> | undefined;
  /** A failed check, reused until it expires so a burst of spawns does not start a container each. */
  let refused: { probe: AgentRuntimeProbe; until: number } | undefined;

  const unavailable = (reasonCode: NonNullable<AgentRuntimeProbe['reasonCode']>, reason: string, version?: string): AgentRuntimeProbe => ({
    kind, available: false, reasonCode, reason, ...(version === undefined ? {} : { version })
  });

  /** The accepted version, or the refusing probe. */
  const readAccepted = async (runtime: ManagedCliRuntimeEntry, reader: ManagedCliVersionReader): Promise<AgentRuntimeProbe | string> => {
    let output: string;
    try {
      output = await reader(runtime);
    } catch (error) {
      return unavailable('unavailable', error instanceof Error && /not installed/.test(error.message)
        ? error.message
        : `${runtime.displayName} could not be checked in the agent image`);
    }
    try {
      return assertManagedCliVersionSupported(runtime, output);
    } catch (error) {
      if (error instanceof ManagedCliVersionRefusedError) return unavailable('unsupported-version', error.message, error.reportedVersion);
      throw error;
    }
  };

  const check = async (): Promise<AgentRuntimeProbe> => {
    if (!enabled || !entry || !readVersion) return unavailable('disabled', `the ${kind} agent runtime is off on this instance`);
    if (refused && refused.until > now()) return refused.probe;
    inFlight ??= readAccepted(entry, readVersion).finally(() => { inFlight = undefined; });
    const accepted = await inFlight;
    if (typeof accepted !== 'string') {
      refused = { probe: accepted, until: now() + MANAGED_CLI_REFUSAL_TTL_MS };
      return accepted;
    }
    refused = undefined;
    const acceptedVersion = accepted;
    if (MANAGED_CLI_MODEL_APIS[kind].length === 0) {
      return unavailable('unavailable', `${entry.displayName} needs an Anthropic Messages route on the Model Gateway, which this release does not provide`, acceptedVersion);
    }
    return { kind, available: true, version: acceptedVersion };
  };

  return {
    contractVersion: AGENT_RUNTIME_ADAPTER_VERSION,
    kind,
    capabilities,
    async probe(lineageRootId) {
      const probe = await check();
      return lineageRootId === undefined ? probe : { ...probe, nativeSession: { host: capabilities.sessionHost, lineageRootId } };
    },
    async open() {
      return {
        kind,
        ...runnerProtocolLifecycle,
        startRecord: (base) => ({ ...base, runtime: kind }),
        async handleStorage(request) {
          return {
            response: { type: 'storage_response', id: request.id, ok: false, error: { code: 'unavailable', message: 'this agent runtime has no session store', retryable: false } },
            limitExceeded: false
          };
        },
        seal: async () => ({ resumable: false, overCap: false })
      };
    },
    inspect: async () => ({ resumable: false, overCap: false }),
    sealedLineage: () => false,
    isLineageSealed: async () => false
  };
}

/** Both managed CLI engines, built from the instance switches; the manifest is read only when one is on. */
export function managedCliAdapters(options: ManagedCliRuntimeOptions & { readonly now?: () => number }): AgentRuntimeAdapter[] {
  const anyEnabled = Object.values(options.enabled).some(Boolean);
  const manifest = anyEnabled ? (options.manifest ?? loadManagedCliRuntimeManifest)() : undefined;
  return (['codex', 'claude-code'] as const).map((kind) => managedCliAdapter(
    kind,
    options.enabled[kind],
    manifest?.runtimes.find((entry) => entry.id === kind),
    options.readVersion,
    options.now === undefined ? {} : { now: options.now }
  ));
}
