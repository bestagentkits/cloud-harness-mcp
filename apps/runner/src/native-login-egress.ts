import { HarnessError, type ManagedCliRuntimeId } from '@cloud-harness/contracts';
import { inspectContainer, inspectNetwork, runDocker } from './docker-engine.js';

/**
 * The provider hosts a native-login agent container may reach, per runtime, and nothing else. Each
 * name is matched exactly (no subdomains), only on port 443, through the per-agent egress proxy.
 *
 * Sources, checked 2026-12-17 (recorded again in docs/security-model.md):
 * - Claude Code: the "Network access requirements" table of
 *   https://code.claude.com/docs/en/network-config lists `api.anthropic.com` (API requests),
 *   `claude.ai` (claude.ai account authentication) and `platform.claude.com` (OAuth token exchange,
 *   refresh and revocation). Telemetry and error-report hosts are left out; the driver turns that
 *   traffic off with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC.
 * - Codex: its documentation lists no hosts. They are taken from the openai/codex source:
 *   `https://chatgpt.com/backend-api/codex` (ChatGPT-mode model requests) and
 *   `https://auth.openai.com/oauth/token` (token refresh, codex-rs/login/src/auth/manager.rs).
 *   Verified 2026-12-17 against the `rust-v0.178.0` tag (fa33ba54), the release pinned in the
 *   manifest: `DEFAULT_CHATGPT_BASE_URL` and `CHATGPT_CODEX_BASE_URL` (chatgpt.com),
 *   `REFRESH_TOKEN_URL`/`REVOKE_TOKEN_URL` and the login `DEFAULT_ISSUER` (auth.openai.com). Other
 *   hosts in that release (OTLP metrics on ab.chatgpt.com, plugin sync on github.com, update
 *   checks on api.github.com) are telemetry or maintenance, not model or login, and stay blocked.
 *   Proxy use by the WebSocket transport and live behaviour still wait for the owner canary.
 */
export const NATIVE_LOGIN_PROVIDER_HOSTS: Readonly<Record<ManagedCliRuntimeId, readonly string[]>> = Object.freeze({
  codex: Object.freeze(['chatgpt.com', 'auth.openai.com']),
  'claude-code': Object.freeze(['api.anthropic.com', 'claude.ai', 'platform.claude.com'])
});

/** The name the agent container reaches its egress proxy under, on its own internal network only. */
export const PROVIDER_EGRESS_ALIAS = 'provider-egress';
export const PROVIDER_EGRESS_PORT = 3128;
/** Where the connection's credential home appears inside the agent container. */
export const NATIVE_HOME_MOUNT = '/run/cloud-harness/native-home';
/** The proxy program inside the agent image (`apps/agent-runtime/src/provider-egress-proxy.ts`). */
export const PROVIDER_EGRESS_PROXY_ENTRY = 'apps/agent-runtime/dist/provider-egress-proxy.js';

const EGRESS_NETWORK_LABEL = 'cloud-harness.native-login-egress';
export const EGRESS_PROXY_LABEL = 'cloud-harness.agent-egress-proxy';

export function egressUnavailable(reason: string): HarnessError {
  return new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', `the native-login provider egress profile is unavailable: ${reason}`, 503, false);
}

/** The sidecar proxy's container name, derived from its agent container so cleanup needs nothing else. */
export function egressProxyName(agentContainerName: string): string {
  return `${agentContainerName}-egress`;
}

export interface EgressProxySpec {
  readonly instanceId: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly agentContainerName: string;
  readonly egressNetwork: string;
  readonly image: string;
  readonly runtime: ManagedCliRuntimeId;
}

/**
 * The complete `docker run` argv of one agent's egress proxy. It has the agent container's
 * hardening, no mount, no secret and no credential: its whole configuration is the provider host
 * list. It starts on the egress bridge only and joins the agent's internal network afterwards.
 */
export function egressProxyRunArgs(spec: EgressProxySpec): string[] {
  return [
    'run', '--detach', '--pull', 'never', '--name', egressProxyName(spec.agentContainerName),
    '--label', `${EGRESS_PROXY_LABEL}=true`,
    '--label', `cloud-harness.instance=${spec.instanceId}`,
    '--label', `cloud-harness.workspace=${spec.workspaceId}`,
    '--label', `cloud-harness.agent=${spec.agentId}`,
    '--network', spec.egressNetwork,
    '--user', '10001:10001', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=8m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '64', '--memory', '128m', '--memory-swap', '128m', '--cpus', '0.25',
    '--env', `ALLOWED_HOSTS=${NATIVE_LOGIN_PROVIDER_HOSTS[spec.runtime].join(',')}`,
    '--env', `PROXY_PORT=${PROVIDER_EGRESS_PORT}`,
    '--entrypoint', 'node',
    spec.image, PROVIDER_EGRESS_PROXY_ENTRY
  ];
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The egress bridge must be the runner's own: a bridge, not internal, no IPv6, no inter-container traffic. */
export function verifyEgressNetwork(inspected: Record<string, unknown> | undefined, instanceId: string): string | undefined {
  if (!inspected) return 'the egress network does not exist';
  if (inspected.Driver !== 'bridge') return 'the egress network is not a bridge';
  if (inspected.Internal !== false) return 'the egress network is internal';
  if (inspected.EnableIPv6 !== false) return 'the egress network has IPv6 enabled';
  const options = record(inspected.Options);
  if (options['com.docker.network.bridge.enable_icc'] !== 'false') return 'the egress network allows inter-container traffic';
  const labels = record(inspected.Labels);
  if (labels[EGRESS_NETWORK_LABEL] !== 'true' || labels['cloud-harness.instance'] !== instanceId) return 'the egress network is not managed by this runner';
  return undefined;
}

/** The agent network must stay internal, with no member but the proxy before the agent starts. */
export function verifyAgentNetwork(inspected: Record<string, unknown> | undefined, proxyName: string): string | undefined {
  if (!inspected) return 'the agent network does not exist';
  if (inspected.Internal !== true) return 'the agent network is not internal';
  const members = Object.values(record(inspected.Containers)).map((entry) => record(entry).Name);
  if (members.length !== 1 || members[0] !== proxyName) return 'the agent network has an unexpected member';
  return undefined;
}

/** The started proxy must be exactly what `egressProxyRunArgs` asked for. */
export function verifyEgressProxy(inspected: Record<string, unknown> | undefined, spec: EgressProxySpec, agentNetwork: string): string | undefined {
  if (!inspected) return 'the egress proxy is not running';
  const state = record(inspected.State);
  if (state.Running !== true) return 'the egress proxy is not running';
  const config = record(inspected.Config);
  if (config.Image !== spec.image) return 'the egress proxy runs an unexpected image';
  const env = Array.isArray(config.Env) ? config.Env.filter((entry): entry is string => typeof entry === 'string') : [];
  const allowed = env.filter((entry) => entry.startsWith('ALLOWED_HOSTS='));
  if (allowed.length !== 1 || allowed[0] !== `ALLOWED_HOSTS=${NATIVE_LOGIN_PROVIDER_HOSTS[spec.runtime].join(',')}`) {
    return 'the egress proxy allowlist does not match the provider hosts';
  }
  const host = record(inspected.HostConfig);
  if (host.ReadonlyRootfs !== true || host.Privileged === true) return 'the egress proxy is not confined';
  const capDrop = Array.isArray(host.CapDrop) ? host.CapDrop : [];
  if (!capDrop.includes('ALL')) return 'the egress proxy keeps capabilities';
  if (Array.isArray(inspected.Mounts) && inspected.Mounts.length > 0) return 'the egress proxy has a mount';
  const networks = Object.keys(record(record(inspected.NetworkSettings).Networks)).sort();
  if (JSON.stringify(networks) !== JSON.stringify([spec.egressNetwork, agentNetwork].sort())) return 'the egress proxy joins an unexpected network';
  return undefined;
}

/**
 * Brings up and attests one agent's provider egress path. `ensureNetwork` runs at spawn, before
 * any reservation, so an unavailable profile refuses the spawn; `start` runs at launch, before the
 * agent container exists, and attests the proxy and both networks again. Every failure is
 * DEPENDENCY_EGRESS_UNAVAILABLE, and nothing falls back to another network.
 */
export class NativeLoginEgress {
  constructor(private readonly egressNetwork: string, private readonly instanceId: string) {}

  get networkName(): string {
    return this.egressNetwork;
  }

  async ensureNetwork(): Promise<void> {
    let inspected: Record<string, unknown> | undefined;
    try {
      inspected = await inspectNetwork(this.egressNetwork);
      if (!inspected) {
        const created = await runDocker([
          'network', 'create', '--driver', 'bridge',
          '--opt', 'com.docker.network.bridge.enable_icc=false',
          '--label', `${EGRESS_NETWORK_LABEL}=true`,
          '--label', `cloud-harness.instance=${this.instanceId}`,
          this.egressNetwork
        ], { timeoutMs: 30_000, maxBytes: 16_384 });
        // A concurrent spawn may have created it first; the inspection below decides either way.
        if (created.exitCode !== 0 && !/already exists/i.test(created.stderr)) throw new Error('network creation failed');
        inspected = await inspectNetwork(this.egressNetwork);
      }
    } catch {
      throw egressUnavailable('Docker could not provide the egress network');
    }
    const problem = verifyEgressNetwork(inspected, this.instanceId);
    if (problem) throw egressUnavailable(problem);
  }

  /** Starts the proxy on the egress bridge, joins it to the agent network and attests both. */
  async start(spec: EgressProxySpec, agentNetwork: string): Promise<void> {
    await this.ensureNetwork();
    const name = egressProxyName(spec.agentContainerName);
    const started = await runDocker(egressProxyRunArgs(spec), { timeoutMs: 60_000, maxBytes: 16_384 });
    if (started.exitCode !== 0) throw egressUnavailable('the egress proxy could not start');
    const joined = await runDocker(['network', 'connect', '--alias', PROVIDER_EGRESS_ALIAS, agentNetwork, name], { timeoutMs: 30_000, maxBytes: 16_384 });
    if (joined.exitCode !== 0) throw egressUnavailable('the egress proxy could not join the agent network');
    let proxy: Record<string, unknown> | undefined;
    let network: Record<string, unknown> | undefined;
    try {
      [proxy, network] = await Promise.all([inspectContainer(name), inspectNetwork(agentNetwork)]);
    } catch {
      throw egressUnavailable('Docker could not inspect the egress path');
    }
    const problem = verifyEgressProxy(proxy, spec, agentNetwork) ?? verifyAgentNetwork(network, name);
    if (problem) throw egressUnavailable(problem);
  }
}
