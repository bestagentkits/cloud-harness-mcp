import { describe, expect, it, vi } from 'vitest';
import { EXECUTOR_HARDENING_ARGS } from '../src/toolbox-runner.js';
import { AGENT_SANDBOX_ROLE, AgentToolSandboxes, agentSandboxCreateArgs, agentSandboxName, type AgentSandboxSpec } from '../src/agent-tool-sandbox.js';

const WORKSPACE = `ws_${'Abcdefgh'.repeat(3)}`;
const spec = (overrides: Partial<AgentSandboxSpec> = {}): AgentSandboxSpec => ({
  workspaceId: WORKSPACE,
  generation: 2,
  image: 'cloud-harness-executor:test',
  repositoryPath: `/jobs/${WORKSPACE}/repo`,
  toolsPath: `/jobs/${WORKSPACE}/tools`,
  ownerSkillsPath: `/jobs/${WORKSPACE}/toolkit-projection/owner-skills`,
  readOnlyMounts: [{ source: '/opt/builtin-skills', target: '/opt/cloud-harness/skills' }],
  env: ['HOME=/tmp/cloud-harness-home'],
  ...overrides
});

type Fake = { labels: Record<string, string>; network: string; running: boolean; paused?: boolean };

function fakeDocker(initial: Record<string, Fake> = {}) {
  const containers = new Map(Object.entries(initial));
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === 'create') {
      const labels: Record<string, string> = {};
      args.forEach((value, index) => {
        if (args[index - 1] === '--label') labels[value.slice(0, value.indexOf('='))] = value.slice(value.indexOf('=') + 1);
      });
      containers.set(args[args.indexOf('--name') + 1]!, { labels, network: args[args.indexOf('--network') + 1]!, running: false });
    }
    if (args[0] === 'start') containers.get(args[1]!)!.running = true;
    return { stdout: '', stderr: '', exitCode: 0, truncated: false };
  });
  const inspect = vi.fn(async (name: string) => {
    const container = containers.get(name);
    return container ? { Config: { Labels: container.labels }, HostConfig: { NetworkMode: container.network }, State: { Running: container.running, Paused: container.paused === true } } : undefined;
  });
  const remove = vi.fn(async (name: string) => { containers.delete(name); });
  return { containers, run, inspect, remove };
}

const owned = (generation = 2, overrides: Partial<Fake> = {}): Fake => ({
  labels: {
    'cloud-harness.managed': 'true', 'cloud-harness.instance': 'inst-1', 'cloud-harness.workspace': WORKSPACE,
    'cloud-harness.role': AGENT_SANDBOX_ROLE, 'cloud-harness.generation': String(generation)
  },
  network: 'none', running: true, ...overrides
});

describe('agent tool sandbox arguments', () => {
  it('fixes network none, the executor hardening, labels with the generation, read-only tools and a private cache', () => {
    const args = agentSandboxCreateArgs(spec(), 'inst-1');
    expect(args.slice(0, 3)).toEqual(['create', '--name', agentSandboxName(WORKSPACE)]);
    expect(args.filter((arg, index) => args[index - 1] === '--network')).toEqual(['none']);
    expect(args.join(' ')).toContain(EXECUTOR_HARDENING_ARGS.join(' '));
    for (const label of ['cloud-harness.managed=true', 'cloud-harness.instance=inst-1', `cloud-harness.workspace=${WORKSPACE}`, `cloud-harness.role=${AGENT_SANDBOX_ROLE}`, 'cloud-harness.generation=2']) {
      expect(args).toContain(label);
    }
    expect(args).toContain(`/jobs/${WORKSPACE}/repo:/workspace:rw`);
    expect(args).toContain(`/jobs/${WORKSPACE}/tools:/opt/user-tools:ro`);
    expect(args).toContain('/opt/builtin-skills:/opt/cloud-harness/skills:ro');
    expect(args).toContain('/var/cache/harness:rw,nosuid,nodev,size=256m');
    expect(args.some((arg) => arg.includes('/cache:/var/cache/harness'))).toBe(false);
    expect(args).not.toContain('--env-file');
    expect(args.at(-1)).toBe('cloud-harness-executor:test');
  });

  it('refuses identities, mounts and environment entries that could inject an option', () => {
    expect(() => agentSandboxCreateArgs(spec(), 'inst 1')).toThrow(/identity/u);
    expect(() => agentSandboxCreateArgs(spec({ generation: 0 }), 'inst-1')).toThrow(/identity/u);
    expect(() => agentSandboxCreateArgs(spec({ repositoryPath: 'relative/repo' }), 'inst-1')).toThrow(/mount/u);
    expect(() => agentSandboxCreateArgs(spec({ readOnlyMounts: [{ source: '/a:/etc', target: '/b' }] }), 'inst-1')).toThrow(/mount/u);
    expect(() => agentSandboxCreateArgs(spec({ readOnlyMounts: [{ source: '/a/../etc', target: '/b' }] }), 'inst-1')).toThrow(/mount/u);
    expect(() => agentSandboxCreateArgs(spec({ env: ['--privileged'] }), 'inst-1')).toThrow(/environment/u);
    expect(() => agentSandboxCreateArgs(spec({ env: ['A=b\nC=d'] }), 'inst-1')).toThrow(/environment/u);
  });
});

describe('agent tool sandbox lifecycle', () => {
  it('reuses a running sandbox of the same generation and recreates one of another generation', async () => {
    const docker = fakeDocker({ [agentSandboxName(WORKSPACE)]: owned(2) });
    const sandboxes = new AgentToolSandboxes('inst-1', docker);
    const factory = vi.fn(async () => spec({ generation: 3 }));
    await expect(sandboxes.ensure(WORKSPACE, 2, factory)).resolves.toBe(agentSandboxName(WORKSPACE));
    expect(factory).not.toHaveBeenCalled();
    await sandboxes.ensure(WORKSPACE, 3, factory);
    expect(docker.remove).toHaveBeenCalledWith(agentSandboxName(WORKSPACE));
    expect(docker.containers.get(agentSandboxName(WORKSPACE))!.labels['cloud-harness.generation']).toBe('3');
  });

  it('recreates a stopped or paused sandbox', async () => {
    for (const leftover of [owned(2, { running: false }), owned(2, { paused: true })]) {
      const docker = fakeDocker({ [agentSandboxName(WORKSPACE)]: leftover });
      await new AgentToolSandboxes('inst-1', docker).ensure(WORKSPACE, 2, async () => spec());
      expect(docker.run.mock.calls.map((call) => call[0][0])).toEqual(['create', 'start']);
    }
  });

  it('shares one creation between concurrent callers', async () => {
    const docker = fakeDocker();
    const sandboxes = new AgentToolSandboxes('inst-1', docker);
    const first = sandboxes.ensure(WORKSPACE, 2, async () => spec());
    expect(sandboxes.creating(WORKSPACE)).toBe(true);
    await Promise.all([first, sandboxes.ensure(WORKSPACE, 2, async () => spec())]);
    expect(docker.run.mock.calls.filter((call) => call[0][0] === 'create')).toHaveLength(1);
    expect(sandboxes.creating(WORKSPACE)).toBe(false);
  });

  it('fails closed and removes the container when Docker does not report network none after start', async () => {
    const docker = fakeDocker();
    docker.run.mockImplementation(async (args: string[]) => {
      if (args[0] === 'create') docker.containers.set(agentSandboxName(WORKSPACE), { ...owned(2), network: 'bridge', running: false });
      if (args[0] === 'start') docker.containers.get(args[1]!)!.running = true;
      return { stdout: '', stderr: '', exitCode: 0, truncated: false };
    });
    await expect(new AgentToolSandboxes('inst-1', docker).ensure(WORKSPACE, 2, async () => spec())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(docker.containers.has(agentSandboxName(WORKSPACE))).toBe(false);
  });

  it('fails closed when creation fails', async () => {
    const docker = fakeDocker();
    docker.run.mockResolvedValue({ stdout: '', stderr: 'boom', exitCode: 1, truncated: false });
    await expect(new AgentToolSandboxes('inst-1', docker).ensure(WORKSPACE, 2, async () => spec())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('leaves a foreign container alone when creation fails because it took the name meanwhile', async () => {
    const docker = fakeDocker();
    const foreign = owned(2, { labels: { ...owned(2).labels, 'cloud-harness.workspace': `ws_${'Zyxwvuts'.repeat(3)}` } });
    docker.run.mockImplementation(async (args: string[]) => {
      if (args[0] === 'create') docker.containers.set(agentSandboxName(WORKSPACE), foreign);
      return { stdout: '', stderr: 'Conflict. The container name is already in use', exitCode: 1, truncated: false };
    });
    await expect(new AgentToolSandboxes('inst-1', docker).ensure(WORKSPACE, 2, async () => spec())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(docker.remove).not.toHaveBeenCalled();
    expect(docker.containers.get(agentSandboxName(WORKSPACE))).toBe(foreign);
  });

  it('never removes or reuses a same-named container another instance or workspace owns', async () => {
    const foreign = owned(2, { labels: { ...owned(2).labels, 'cloud-harness.instance': 'inst-2' } });
    const docker = fakeDocker({ [agentSandboxName(WORKSPACE)]: foreign });
    const sandboxes = new AgentToolSandboxes('inst-1', docker);
    await expect(sandboxes.ensure(WORKSPACE, 2, async () => spec())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await sandboxes.remove(WORKSPACE);
    expect(docker.remove).not.toHaveBeenCalled();
    expect(docker.containers.has(agentSandboxName(WORKSPACE))).toBe(true);
  });

  it('removes its own sandbox and treats a missing one as removed', async () => {
    const docker = fakeDocker({ [agentSandboxName(WORKSPACE)]: owned(2) });
    const sandboxes = new AgentToolSandboxes('inst-1', docker);
    await sandboxes.remove(WORKSPACE);
    await sandboxes.remove(WORKSPACE);
    expect(docker.remove).toHaveBeenCalledTimes(1);
  });

  it('keeps a released sandbox when an agent became active after the release started', async () => {
    const docker = fakeDocker({ [agentSandboxName(WORKSPACE)]: owned(2) });
    const sandboxes = new AgentToolSandboxes('inst-1', docker);
    let active = 0;
    // The new agent starts while the release awaits Docker's inspection.
    docker.inspect.mockImplementationOnce(async (name: string) => {
      active = 1;
      const container = docker.containers.get(name)!;
      return { Config: { Labels: container.labels }, HostConfig: { NetworkMode: container.network }, State: { Running: true, Paused: false } };
    });
    expect(await sandboxes.release(WORKSPACE, () => active === 0)).toBe(false);
    expect(docker.remove).not.toHaveBeenCalled();
    expect(docker.containers.has(agentSandboxName(WORKSPACE))).toBe(true);
    // Once no agent is active, the release removes it.
    active = 0;
    expect(await sandboxes.release(WORKSPACE, () => active === 0)).toBe(true);
    expect(docker.containers.has(agentSandboxName(WORKSPACE))).toBe(false);
  });

  it('makes a caller wait for a release that is removing the sandbox before it ensures one', async () => {
    const docker = fakeDocker({ [agentSandboxName(WORKSPACE)]: owned(2) });
    const sandboxes = new AgentToolSandboxes('inst-1', docker);
    let finishRemoval: () => void = () => undefined;
    docker.remove.mockImplementationOnce(async (name: string) => {
      await new Promise<void>((resolve) => { finishRemoval = resolve; });
      docker.containers.delete(name);
    });
    const released = sandboxes.release(WORKSPACE, () => true);
    await vi.waitFor(() => expect(docker.remove).toHaveBeenCalledTimes(1));
    // A spawn that ensures now must not adopt the container being removed.
    const ensured = sandboxes.ensure(WORKSPACE, 2, async () => spec());
    await Promise.resolve();
    expect(docker.run).not.toHaveBeenCalled();
    finishRemoval();
    expect(await released).toBe(true);
    expect(await ensured).toBe(agentSandboxName(WORKSPACE));
    expect(docker.run.mock.calls.map((call) => call[0][0])).toEqual(['create', 'start']);
    expect(docker.containers.get(agentSandboxName(WORKSPACE))?.running).toBe(true);
  });

  it('refuses a specification that names another workspace or generation', async () => {
    const docker = fakeDocker();
    await expect(new AgentToolSandboxes('inst-1', docker).ensure(WORKSPACE, 2, async () => spec({ generation: 1 }))).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(docker.run).not.toHaveBeenCalled();
  });
});
