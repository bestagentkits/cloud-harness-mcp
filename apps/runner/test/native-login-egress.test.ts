import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentContainerRunArgs, type AgentLaunchSpec } from '../src/agent-launcher.js';
import {
  NATIVE_HOME_MOUNT,
  NATIVE_LOGIN_PROVIDER_HOSTS,
  egressProxyName,
  egressProxyRunArgs,
  verifyAgentNetwork,
  verifyEgressNetwork,
  verifyEgressProxy,
  type EgressProxySpec
} from '../src/native-login-egress.js';

const base: AgentLaunchSpec = {
  ownerId: 'owner', workspaceId: 'ws_1', workspaceGeneration: 1, agentId: 'agent_abcdefghijklmnop', agentGeneration: 1,
  containerName: 'ch-agent-1', networkName: 'ch-agent-net-1', image: 'cloud-harness-agent:local', gatewayUrl: 'http://model-gateway:3210'
};
const home = '/var/lib/cloud-harness/runtime-homes/0123/acct_x/codex';

function mounts(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => (arg === '--mount' || arg === '-v' || arg === '--volume') ? [args[index + 1]!] : []);
}

describe('agent container argv', () => {
  it('has no mount and keeps the Model Gateway route without a native login', () => {
    const args = agentContainerRunArgs(base, 'instance');
    expect(mounts(args)).toEqual([]);
    expect(args).toContain('AGENT_MODEL_GATEWAY_URL=http://model-gateway:3210/v1');
    expect(args.join(' ')).not.toContain('AGENT_NATIVE_LOGIN_HOME');
  });

  it('mounts exactly the connection home, read-write, with the proxy and no gateway route', () => {
    const args = agentContainerRunArgs({ ...base, nativeLogin: { runtime: 'codex', homePath: home } }, 'instance');
    expect(mounts(args)).toEqual([`type=bind,source=${home},target=${NATIVE_HOME_MOUNT}`]);
    expect(args).toContain(`AGENT_NATIVE_LOGIN_HOME=${NATIVE_HOME_MOUNT}`);
    expect(args).toContain('AGENT_EGRESS_PROXY_URL=http://provider-egress:3128');
    expect(args.join(' ')).not.toContain('AGENT_MODEL_GATEWAY_URL');
    // The rest of the confinement is unchanged.
    for (const flag of ['--read-only', '--cap-drop', 'no-new-privileges', '--pids-limit']) expect(args).toContain(flag);
    expect(args[args.indexOf('--network') + 1]).toBe(base.networkName);
  });

  it('refuses a home path that could inject mount options', () => {
    for (const homePath of [`${home},readonly=false`, 'relative/home', `${home}\nx`]) {
      expect(() => agentContainerRunArgs({ ...base, nativeLogin: { runtime: 'codex', homePath } }, 'instance')).toThrow(/cannot be mounted/);
    }
  });

  it('names the native home mount only in the agent launcher and the sign-in launcher, so no executor, sandbox or helper gets it', () => {
    const sourceDir = join(import.meta.dirname, '../src');
    const files = readdirSync(sourceDir, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
    const naming = files.filter((file) => /NATIVE_HOME_MOUNT|nativeLogin\.homePath|native\.homePath/u.test(readFileSync(join(sourceDir, file), 'utf8')));
    expect(naming.map((file) => file.replaceAll('\\', '/')).sort()).toEqual(['agent-launcher.ts', 'native-login-egress.ts', 'native-signin.ts']);
  });
});

describe('provider egress proxy', () => {
  const spec: EgressProxySpec = {
    instanceId: 'instance', workspaceId: 'ws_1', agentId: 'agent_1', agentContainerName: 'ch-agent-1',
    egressNetwork: 'cloud-harness-native-login-egress', image: 'cloud-harness-agent:local', runtime: 'codex'
  };

  it('runs confined with no mount, no secret and only its runtime\'s provider hosts', () => {
    const args = egressProxyRunArgs(spec);
    expect(mounts(args)).toEqual([]);
    const env = args.flatMap((arg, index) => arg === '--env' ? [args[index + 1]!] : []);
    expect(env).toEqual(['ALLOWED_HOSTS=chatgpt.com,auth.openai.com', 'PROXY_PORT=3128']);
    expect(args[args.indexOf('--network') + 1]).toBe(spec.egressNetwork);
    for (const flag of ['--read-only', 'no-new-privileges']) expect(args).toContain(flag);
    expect(egressProxyRunArgs({ ...spec, runtime: 'claude-code' })).toContain('ALLOWED_HOSTS=api.anthropic.com,claude.ai,platform.claude.com');
    // Codex hosts never reach Anthropic and the reverse.
    expect(NATIVE_LOGIN_PROVIDER_HOSTS.codex.some((host) => NATIVE_LOGIN_PROVIDER_HOSTS['claude-code'].includes(host))).toBe(false);
  });

  const goodProxy = () => ({
    State: { Running: true },
    Config: { Image: spec.image, Env: ['PATH=/usr/bin', 'ALLOWED_HOSTS=chatgpt.com,auth.openai.com', 'PROXY_PORT=3128'] },
    HostConfig: { ReadonlyRootfs: true, Privileged: false, CapDrop: ['ALL'] },
    Mounts: [],
    NetworkSettings: { Networks: { [spec.egressNetwork]: {}, 'ch-agent-net-1': {} } }
  });

  it('attests the started proxy and fails closed on any drift', () => {
    expect(verifyEgressProxy(goodProxy(), spec, 'ch-agent-net-1')).toBeUndefined();
    expect(verifyEgressProxy(undefined, spec, 'ch-agent-net-1')).toMatch(/not running/);
    expect(verifyEgressProxy({ ...goodProxy(), Config: { Image: spec.image, Env: ['ALLOWED_HOSTS=chatgpt.com,example.com'] } }, spec, 'ch-agent-net-1')).toMatch(/allowlist/);
    expect(verifyEgressProxy({ ...goodProxy(), Mounts: [{ Source: '/' }] }, spec, 'ch-agent-net-1')).toMatch(/mount/);
    expect(verifyEgressProxy({ ...goodProxy(), NetworkSettings: { Networks: { [spec.egressNetwork]: {}, 'ch-agent-net-1': {}, bridge: {} } } }, spec, 'ch-agent-net-1')).toMatch(/network/);
    expect(verifyEgressProxy({ ...goodProxy(), HostConfig: { ReadonlyRootfs: false, CapDrop: ['ALL'] } }, spec, 'ch-agent-net-1')).toMatch(/confined/);
  });

  it('attests the agent network is internal with only the proxy, and the egress bridge is the runner\'s own', () => {
    const proxyName = egressProxyName('ch-agent-1');
    expect(verifyAgentNetwork({ Internal: true, Containers: { a: { Name: proxyName } } }, proxyName)).toBeUndefined();
    expect(verifyAgentNetwork({ Internal: false, Containers: { a: { Name: proxyName } } }, proxyName)).toMatch(/not internal/);
    expect(verifyAgentNetwork({ Internal: true, Containers: { a: { Name: proxyName }, b: { Name: 'model-gateway' } } }, proxyName)).toMatch(/unexpected member/);
    const bridge = {
      Driver: 'bridge', Internal: false, EnableIPv6: false,
      Options: { 'com.docker.network.bridge.enable_icc': 'false' },
      Labels: { 'cloud-harness.native-login-egress': 'true', 'cloud-harness.instance': 'instance' }
    };
    expect(verifyEgressNetwork(bridge, 'instance')).toBeUndefined();
    expect(verifyEgressNetwork(undefined, 'instance')).toMatch(/does not exist/);
    expect(verifyEgressNetwork({ ...bridge, EnableIPv6: true }, 'instance')).toMatch(/IPv6/);
    expect(verifyEgressNetwork({ ...bridge, Options: {} }, 'instance')).toMatch(/inter-container/);
    expect(verifyEgressNetwork(bridge, 'another-instance')).toMatch(/not managed/);
  });
});
