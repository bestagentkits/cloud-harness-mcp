import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => {
  const state = {
    calls: [] as string[][],
    spawned: [] as string[][],
    proxyAllowlist: 'ALLOWED_HOSTS=chatgpt.com,auth.openai.com',
    egressNetwork: undefined as Record<string, unknown> | undefined
  };
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, truncated: false });
  return {
    state,
    runDocker: vi.fn(async (args: string[]) => {
      state.calls.push(args);
      if (args[0] === 'network' && args[1] === 'create' && args.includes('--driver') && args.includes('cloud-harness-native-login-egress')) {
        state.egressNetwork = {
          Driver: 'bridge', Internal: false, EnableIPv6: false,
          Options: { 'com.docker.network.bridge.enable_icc': 'false' },
          Labels: { 'cloud-harness.native-login-egress': 'true', 'cloud-harness.instance': 'instance' }
        };
      }
      return ok();
    }),
    inspectNetwork: vi.fn(async (name: string) => name === 'cloud-harness-native-login-egress'
      ? state.egressNetwork
      : { Internal: true, Containers: { proxy: { Name: 'ch-agent-1-egress' } } }),
    inspectContainer: vi.fn(async (name: string) => {
      if (name === 'ch-agent-1-egress') {
        state.calls.push(['inspect', name]);
        return {
          State: { Running: true },
          Config: { Image: 'cloud-harness-agent:local', Env: [state.proxyAllowlist, 'PROXY_PORT=3128'] },
          HostConfig: { ReadonlyRootfs: true, Privileged: false, CapDrop: ['ALL'] },
          Mounts: [],
          NetworkSettings: { Networks: { 'cloud-harness-native-login-egress': {}, 'ch-agent-net-1': {} } }
        };
      }
      return { State: { Running: true } };
    }),
    spawnDocker: vi.fn((args: string[]) => {
      state.spawned.push(args);
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      return child;
    })
  };
});

vi.mock('../src/docker-engine.js', () => docker);

const { DockerAgentLauncher } = await import('../src/agent-launcher.js');
const { NativeLoginEgress } = await import('../src/native-login-egress.js');

const spec = {
  ownerId: 'owner', workspaceId: 'ws_1', workspaceGeneration: 1, agentId: 'agent_abcdefghijklmnop', agentGeneration: 1,
  containerName: 'ch-agent-1', networkName: 'ch-agent-net-1', image: 'cloud-harness-agent:local', gatewayUrl: 'http://model-gateway:3210',
  nativeLogin: { runtime: 'codex' as const, homePath: '/var/lib/cloud-harness/runtime-homes/abc/acct_x/codex' }
};

function launcher() {
  const gateway = { gatewayContainer: vi.fn(async () => 'model-gateway') };
  return {
    gateway,
    launcher: new DockerAgentLauncher(gateway as never, 'instance', new NativeLoginEgress('cloud-harness-native-login-egress', 'instance'))
  };
}

beforeEach(() => {
  docker.state.calls.length = 0;
  docker.state.spawned.length = 0;
  docker.state.proxyAllowlist = 'ALLOWED_HOSTS=chatgpt.com,auth.openai.com';
  docker.state.egressNetwork = undefined;
});

describe('native-login agent launch', () => {
  it('starts and attests the egress proxy before the agent container, and never joins the Model Gateway', async () => {
    const { gateway, launcher: subject } = launcher();
    await subject.launch(spec);
    const calls = docker.state.calls.map((args) => args.join(' '));
    const proxyRun = calls.findIndex((call) => call.startsWith('run --detach') && call.includes('ch-agent-1-egress'));
    const join = calls.findIndex((call) => call === 'network connect --alias provider-egress ch-agent-net-1 ch-agent-1-egress');
    const attest = calls.findIndex((call) => call === 'inspect ch-agent-1-egress');
    expect(proxyRun).toBeGreaterThanOrEqual(0);
    expect(join).toBeGreaterThan(proxyRun);
    expect(attest).toBeGreaterThan(join);
    expect(gateway.gatewayContainer).not.toHaveBeenCalled();
    expect(calls.some((call) => call.includes('model-gateway'))).toBe(false);
    // The internal agent network is created as for any agent, and the egress bridge is the runner's own.
    expect(calls.some((call) => call.startsWith('network create --internal') && call.endsWith('ch-agent-net-1'))).toBe(true);
    expect(docker.state.spawned).toHaveLength(1);
    expect(docker.state.spawned[0]).toContain(`type=bind,source=${spec.nativeLogin.homePath},target=/run/cloud-harness/native-home`);
  });

  it('fails closed before any agent container when the proxy does not attest', async () => {
    docker.state.proxyAllowlist = 'ALLOWED_HOSTS=chatgpt.com,example.com';
    const { launcher: subject } = launcher();
    await expect(subject.launch(spec)).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    expect(docker.state.spawned).toHaveLength(0);
    const calls = docker.state.calls.map((args) => args.join(' '));
    expect(calls).toContain('rm --force ch-agent-1-egress');
    expect(calls).toContain('network rm ch-agent-net-1');
  });

  it('refuses a native launch when no egress profile is configured', async () => {
    const gateway = { gatewayContainer: vi.fn(async () => 'model-gateway') };
    const subject = new DockerAgentLauncher(gateway as never, 'instance');
    await expect(subject.launch(spec)).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    expect(docker.state.calls).toHaveLength(0);
    expect(docker.state.spawned).toHaveLength(0);
  });

  it('removes the egress proxy on cleanup and on startup reconciliation', async () => {
    const { launcher: subject } = launcher();
    await subject.cleanup({ containerName: 'ch-agent-1', networkName: 'ch-agent-net-1' }, 1_000).catch(() => undefined);
    expect(docker.state.calls.map((args) => args.join(' '))).toContain('rm --force ch-agent-1-egress');
    docker.state.calls.length = 0;
    await subject.reconcile();
    expect(docker.state.calls.map((args) => args.join(' '))).toContain('ps -a --filter label=cloud-harness.agent-egress-proxy=true --filter label=cloud-harness.instance=instance --format {{.Names}}');
  });
});
