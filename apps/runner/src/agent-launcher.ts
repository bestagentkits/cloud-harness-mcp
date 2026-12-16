import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { HarnessError, type ManagedCliRuntimeId } from '@cloud-harness/contracts';
import { inspectContainer, runDocker, spawnDocker } from './docker-engine.js';
import type { AgentGatewayControl } from './agent-gateway-control.js';
import {
  EGRESS_PROXY_LABEL,
  NATIVE_HOME_MOUNT,
  PROVIDER_EGRESS_ALIAS,
  PROVIDER_EGRESS_PORT,
  egressProxyName,
  type NativeLoginEgress
} from './native-login-egress.js';

export type AgentLaunchSpec = {
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  agentId: string;
  agentGeneration: number;
  containerName: string;
  networkName: string;
  image: string;
  gatewayUrl: string;
  /**
   * Present only for a native-login run (ADR 0016 section 1a): the connection's credential home on
   * the host, mounted into this agent container alone. The container then joins no Model Gateway and
   * reaches only the provider's hosts through its own attested egress proxy.
   */
  nativeLogin?: { runtime: ManagedCliRuntimeId; homePath: string };
};

/**
 * The complete `docker run` argv of one agent container. A native-login run adds exactly one bind
 * mount (its connection's home, read-write because the CLI refreshes its own login there) and the
 * proxy address; nothing else differs. The home path comes from the CredentialBroker, never from a
 * caller, and a comma would split the mount option, so one is refused.
 */
export function agentContainerRunArgs(spec: AgentLaunchSpec, instanceId: string): string[] {
  const native = spec.nativeLogin;
  if (native !== undefined && (!native.homePath.startsWith('/') || /[,\n\r\0]/u.test(native.homePath))) {
    throw new HarnessError('INTERNAL_ERROR', 'native credential home path cannot be mounted', 500, false);
  }
  return [
    'run', '--interactive', '--pull', 'never', '--name', spec.containerName,
    '--label', 'cloud-harness.agent-container=true',
    '--label', `cloud-harness.instance=${instanceId}`,
    '--label', `cloud-harness.workspace=${spec.workspaceId}`,
    '--label', `cloud-harness.workspace-generation=${spec.workspaceGeneration}`,
    '--label', `cloud-harness.agent=${spec.agentId}`,
    '--label', `cloud-harness.agent-generation=${spec.agentGeneration}`,
    '--network', spec.networkName,
    '--network-alias', `agent-${spec.agentId.slice(-12)}`,
    '--user', '10001:10001', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '256', '--memory', '1g', '--memory-swap', '1g', '--cpus', '1',
    ...(native === undefined
      ? ['--env', `AGENT_MODEL_GATEWAY_URL=${spec.gatewayUrl.replace(/\/$/, '')}/v1`]
      : [
          '--mount', `type=bind,source=${native.homePath},target=${NATIVE_HOME_MOUNT}`,
          '--label', 'cloud-harness.native-login=true',
          '--env', `AGENT_NATIVE_LOGIN_HOME=${NATIVE_HOME_MOUNT}`,
          '--env', `AGENT_EGRESS_PROXY_URL=http://${PROVIDER_EGRESS_ALIAS}:${PROVIDER_EGRESS_PORT}`
        ]),
    '--env', 'HOME=/tmp',
    spec.image
  ];
}

export type AgentRuntimeProcess = {
  process: ChildProcessWithoutNullStreams;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

export interface AgentLauncher {
  reconcile?(): Promise<void>;
  launch(spec: AgentLaunchSpec): Promise<AgentRuntimeProcess>;
  cleanup(spec: Pick<AgentLaunchSpec, 'containerName' | 'networkName'>, graceMs: number): Promise<void>;
  inspect(spec: Pick<AgentLaunchSpec, 'containerName' | 'networkName'>): Promise<{ container: boolean; network: boolean }>;
}

export class DockerAgentLauncher implements AgentLauncher {
  constructor(
    private readonly gateway: AgentGatewayControl,
    private readonly instanceId: string,
    private readonly egress?: NativeLoginEgress
  ) {}
  async reconcile(): Promise<void> {
    const containers = await runDocker([
      'ps', '-a',
      '--filter', 'label=cloud-harness.agent-container=true',
      '--filter', `label=cloud-harness.instance=${this.instanceId}`,
      '--format', '{{.Names}}'
    ], { timeoutMs: 30_000, maxBytes: 1_048_576 });
    if (containers.exitCode !== 0) {
      throw new HarnessError('UNAVAILABLE', 'agent container inventory failed', 503, true);
    }
    for (const name of containers.stdout.split('\n').filter(Boolean)) {
      const removed = await runDocker(['rm', '--force', name], { timeoutMs: 30_000, maxBytes: 16_384 });
      if (removed.exitCode !== 0 && !/No such container/i.test(removed.stderr)) {
        throw new HarnessError('UNAVAILABLE', 'startup agent container cleanup failed', 503, true);
      }
    }
    const proxies = await runDocker([
      'ps', '-a',
      '--filter', `label=${EGRESS_PROXY_LABEL}=true`,
      '--filter', `label=cloud-harness.instance=${this.instanceId}`,
      '--format', '{{.Names}}'
    ], { timeoutMs: 30_000, maxBytes: 1_048_576 });
    if (proxies.exitCode !== 0) {
      throw new HarnessError('UNAVAILABLE', 'agent egress proxy inventory failed', 503, true);
    }
    for (const name of proxies.stdout.split('\n').filter(Boolean)) {
      const removed = await runDocker(['rm', '--force', name], { timeoutMs: 30_000, maxBytes: 16_384 });
      if (removed.exitCode !== 0 && !/No such container/i.test(removed.stderr)) {
        throw new HarnessError('UNAVAILABLE', 'startup agent egress proxy cleanup failed', 503, true);
      }
    }
    const networks = await runDocker([
      'network', 'ls',
      '--filter', 'label=cloud-harness.agent-network=true',
      '--filter', `label=cloud-harness.instance=${this.instanceId}`,
      '--format', '{{.Name}}'
    ], { timeoutMs: 30_000, maxBytes: 1_048_576 });
    if (networks.exitCode !== 0) {
      throw new HarnessError('UNAVAILABLE', 'agent network inventory failed', 503, true);
    }
    const gatewayContainer = await this.gateway.gatewayContainer();
    for (const name of networks.stdout.split('\n').filter(Boolean)) {
      await runDocker(['network', 'disconnect', '--force', name, gatewayContainer], { timeoutMs: 30_000, maxBytes: 16_384 });
      const removed = await runDocker(['network', 'rm', name], { timeoutMs: 30_000, maxBytes: 16_384 });
      if (removed.exitCode !== 0 && !/No such network/i.test(removed.stderr)) {
        throw new HarnessError('UNAVAILABLE', 'startup agent network cleanup failed', 503, true);
      }
    }
  }


  async launch(spec: AgentLaunchSpec): Promise<AgentRuntimeProcess> {
    if (spec.nativeLogin !== undefined && !this.egress) {
      throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', 'the native-login provider egress profile is not configured', 503, false);
    }
    // A native-login run never joins the Model Gateway: its egress is the provider proxy alone.
    const gatewayContainer = spec.nativeLogin === undefined ? await this.gateway.gatewayContainer() : undefined;
    const network = await runDocker([
      'network', 'create', '--internal', '--driver', 'bridge',
      '--label', 'cloud-harness.agent-network=true',
      '--label', `cloud-harness.instance=${this.instanceId}`,
      '--label', `cloud-harness.workspace=${spec.workspaceId}`,
      '--label', `cloud-harness.agent=${spec.agentId}`,
      spec.networkName
    ], { timeoutMs: 30_000, maxBytes: 16_384 });
    if (network.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'agent network creation failed', 503, true);
    if (gatewayContainer !== undefined) {
      const connected = await runDocker(['network', 'connect', '--alias', 'model-gateway', spec.networkName, gatewayContainer], { timeoutMs: 30_000, maxBytes: 16_384 });
      if (connected.exitCode !== 0) {
        await runDocker(['network', 'rm', spec.networkName], { timeoutMs: 30_000, maxBytes: 16_384 });
        throw new HarnessError('UNAVAILABLE', 'model gateway could not join the agent network', 503, true);
      }
    } else if (spec.nativeLogin !== undefined && this.egress) {
      // Attested before the agent container exists. A failed attestation removes the proxy and the
      // agent network here, so nothing it started outlives the refused launch.
      try {
        await this.egress.start({
          instanceId: this.instanceId, workspaceId: spec.workspaceId, agentId: spec.agentId,
          agentContainerName: spec.containerName, egressNetwork: this.egress.networkName, image: spec.image,
          runtime: spec.nativeLogin.runtime
        }, spec.networkName);
      } catch (error) {
        await runDocker(['rm', '--force', egressProxyName(spec.containerName)], { timeoutMs: 30_000, maxBytes: 16_384 });
        await runDocker(['network', 'rm', spec.networkName], { timeoutMs: 30_000, maxBytes: 16_384 });
        throw error;
      }
    }

    const child = spawnDocker(agentContainerRunArgs(spec, this.instanceId));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    await waitForRunningContainer(spec.containerName, exited);
    return { process: child, exited };
  }

  async cleanup(spec: Pick<AgentLaunchSpec, 'containerName' | 'networkName'>, graceMs: number): Promise<void> {
    const seconds = Math.max(1, Math.ceil(graceMs / 1_000));
    const stopped = await runDocker(['stop', '--time', String(seconds), spec.containerName], {
      timeoutMs: graceMs + 10_000,
      maxBytes: 16_384
    });
    if (stopped.exitCode !== 0 && !/No such container/i.test(stopped.stderr)) {
      const killed = await runDocker(['kill', spec.containerName], { timeoutMs: 10_000, maxBytes: 16_384 });
      if (killed.exitCode !== 0 && !/No such container|is not running/i.test(killed.stderr)) {
        throw new HarnessError('UNAVAILABLE', 'agent container termination failed', 503, true);
      }
    }
    const removed = await runDocker(['rm', '--force', spec.containerName], { timeoutMs: 30_000, maxBytes: 16_384 });
    if (removed.exitCode !== 0 && !/No such container/i.test(removed.stderr)) {
      throw new HarnessError('UNAVAILABLE', 'agent container removal failed', 503, true);
    }
    const proxyName = egressProxyName(spec.containerName);
    const proxyRemoved = await runDocker(['rm', '--force', proxyName], { timeoutMs: 30_000, maxBytes: 16_384 });
    if (proxyRemoved.exitCode !== 0 && !/No such container/i.test(proxyRemoved.stderr)) {
      throw new HarnessError('UNAVAILABLE', 'agent egress proxy removal failed', 503, true);
    }
    const gatewayContainer = await this.gateway.gatewayContainer();
    const disconnected = await runDocker(['network', 'disconnect', '--force', spec.networkName, gatewayContainer], {
      timeoutMs: 30_000,
      maxBytes: 16_384
    });
    if (disconnected.exitCode !== 0 && !/No such network|network .* not found|is not connected/i.test(disconnected.stderr)) {
      throw new HarnessError('UNAVAILABLE', 'model gateway network disconnect failed', 503, true);
    }
    const networkRemoved = await runDocker(['network', 'rm', spec.networkName], { timeoutMs: 30_000, maxBytes: 16_384 });
    if (networkRemoved.exitCode !== 0 && !/No such network|network .* not found/i.test(networkRemoved.stderr)) {
      throw new HarnessError('UNAVAILABLE', 'agent network removal failed', 503, true);
    }
    const residual = await this.inspect(spec);
    if (residual.container || residual.network) {
      throw new HarnessError('UNAVAILABLE', 'agent cleanup could not confirm resource removal', 503, true);
    }
  }

  async inspect(spec: Pick<AgentLaunchSpec, 'containerName' | 'networkName'>): Promise<{ container: boolean; network: boolean }> {
    const [container, proxy, network] = await Promise.all([
      inspectContainer(spec.containerName),
      inspectContainer(egressProxyName(spec.containerName)),
      runDocker(['network', 'inspect', spec.networkName], { timeoutMs: 10_000, maxBytes: 4_096 })
    ]);
    return { container: container !== undefined || proxy !== undefined, network: network.exitCode === 0 };
  }
}

async function waitForRunningContainer(
  containerName: string,
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
): Promise<void> {
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let launchError: unknown;
  void exited.then(
    (result) => { exit = result; },
    (error: unknown) => { launchError = error; }
  );
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (launchError !== undefined) {
      throw new HarnessError('UNAVAILABLE', 'agent container process failed to start', 503, true);
    }
    if (exit !== undefined) {
      throw new HarnessError('UNAVAILABLE', `agent container exited during startup (${exit.code ?? exit.signal ?? 'unknown'})`, 503, true);
    }
    const inspection = await inspectContainer(containerName);
    if (inspection !== undefined) {
      const state = inspection.State;
      if (state !== null && typeof state === 'object' && 'Running' in state && state.Running === true) return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new HarnessError('TIMEOUT', 'agent container startup timed out', 504, true);
}
