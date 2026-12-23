import type { DatabaseSync } from 'node:sqlite';
import { HarnessError, ManagedCliRuntimeIdSchema, RuntimeAccountFlagsSchema, type AgentRuntimeKind, type ManagedCliRuntimeId, type RunnerAgentsConfig, type RuntimeAccountFlags } from '@cloud-harness/contracts';
import type { AgentAccountAdmissionPort, AgentNativeLoginPort } from './agent-manager.js';
import { CredentialBroker, type ModelCredentialResolver } from './credential-broker.js';
import { NativeLoginEgress } from './native-login-egress.js';
import { RuntimeAccountAdmission } from './runtime-account-admission.js';
import { RuntimeAccountHealth } from './runtime-account-health.js';
import { RuntimeAccountConnectionStore, type ModelCredentialLookup, type RuntimeAccountAuditSink, type RuntimeAccountProjectLookup } from './runtime-account-connection-store.js';

/** The uid and gid every agent container runs as (`agent-launcher.ts`); a mounted home is handed to it. */
const AGENT_CONTAINER_IDENTITY = Object.freeze({ uid: 10001, gid: 10001 });

export interface NativeLoginWiring {
  readonly port: AgentNativeLoginPort;
  readonly egress: NativeLoginEgress;
  readonly broker: CredentialBroker;
}

/**
 * The runner's one runtime account connection store. Native login, the credential broker and the
 * operator surface all share it, so every write goes through the same audit sink, project lookup,
 * grants flag and pending-audit retry.
 */
export function runtimeAccountConnectionsWiring(
  agents: RunnerAgentsConfig,
  database: DatabaseSync,
  credentials: ModelCredentialLookup,
  accounts: { audit?: RuntimeAccountAuditSink | undefined; projects?: RuntimeAccountProjectLookup | undefined } = {}
): RuntimeAccountConnectionStore {
  return new RuntimeAccountConnectionStore(database, credentials, { ...accounts, grantsEnabled: agents.runtimeAccountGrantsEnabled });
}

/**
 * Builds the native subscription login path (ADR 0016 section 1a) only when the owner turned it on
 * for at least one runtime. Off, nothing is constructed, so no home directory, egress network or
 * broker exists and every `accountConnectionId` spawn is refused.
 */
export function nativeLoginWiring(
  agents: RunnerAgentsConfig,
  connections: RuntimeAccountConnectionStore | undefined,
  credentials: (ModelCredentialResolver & ModelCredentialLookup) | undefined,
  instanceId: string
): NativeLoginWiring | undefined {
  const flags = RuntimeAccountFlagsSchema.parse({
    nativeSubscriptionAuth: { codex: agents.codexNativeLoginEnabled, 'claude-code': agents.claudeCodeNativeLoginEnabled },
    accountGrants: agents.runtimeAccountGrantsEnabled
  });
  if (!flags.nativeSubscriptionAuth.codex && !flags.nativeSubscriptionAuth['claude-code']) return undefined;
  if (!credentials || !connections) throw new Error('native subscription login needs the model credential store (SECRET_KEYRING or SECRET_KEYRING_FILE)');
  const broker = new CredentialBroker({
    connections,
    credentials,
    nativeHomeRoot: agents.nativeLoginHomeRoot,
    flags,
    homeOwner: AGENT_CONTAINER_IDENTITY
  });
  const egress = new NativeLoginEgress(agents.nativeLoginEgressNetwork, instanceId);
  return { broker, egress, port: nativeLoginPort(flags, broker, async () => await egress.ensureNetwork()) };
}

/**
 * The agent manager's view of native login: the owner's per-runtime flag first, then the
 * CredentialBroker's ownership and status checks, then the egress attestation.
 */
export function nativeLoginPort(
  flags: RuntimeAccountFlags,
  broker: Pick<CredentialBroker, 'nativeHomeForRun'> & Partial<Pick<CredentialBroker, 'onConnectionEnded'>>,
  ensureEgress: () => Promise<void>
): AgentNativeLoginPort {
  const enabledRuntime = (runtime: AgentRuntimeKind): ManagedCliRuntimeId => {
    const parsed = ManagedCliRuntimeIdSchema.safeParse(runtime);
    if (!parsed.success) throw new HarnessError('INVALID_INPUT', 'accountConnectionId needs an agent runtime that drives a managed CLI', 400, false);
    if (!flags.nativeSubscriptionAuth[parsed.data]) {
      throw new HarnessError('FEATURE_DISABLED', `native subscription login is not enabled for ${parsed.data} on this instance`, 403, false);
    }
    return parsed.data;
  };
  return {
    assertEnabled: (runtime) => { enabledRuntime(runtime); },
    homeForRun: (ownerId, connectionId, runtime) => broker.nativeHomeForRun(ownerId, connectionId, enabledRuntime(runtime)),
    ensureEgress,
    onConnectionEnded: (listener) => broker.onConnectionEnded?.(listener)
  };
}

/**
 * The one credential broker of the runtime account surface: the native-login broker when the owner
 * enabled native login, otherwise one with every native flag off. Sharing it means a revoke, delete or
 * grant revocation on the operator surface reaches the agent manager's listener.
 */
export function runtimeAccountBroker(
  agents: RunnerAgentsConfig,
  connections: RuntimeAccountConnectionStore,
  credentials: ModelCredentialResolver,
  nativeLogin: NativeLoginWiring | undefined
): CredentialBroker {
  return nativeLogin?.broker ?? new CredentialBroker({
    connections,
    credentials,
    nativeHomeRoot: agents.nativeLoginHomeRoot,
    flags: RuntimeAccountFlagsSchema.parse({ accountGrants: agents.runtimeAccountGrantsEnabled })
  });
}

/**
 * The upstream health and quota store (ADR 0016 section 5), shared by admission and the runtime
 * account listing. Built only while account admission is enabled; off, no table is created.
 */
export function accountHealthWiring(agents: RunnerAgentsConfig, database: DatabaseSync): RuntimeAccountHealth | undefined {
  return agents.runtimeAccountAdmissionEnabled ? new RuntimeAccountHealth({ database }) : undefined;
}

/**
 * Builds account admission (ADR 0016 section 4). With `AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED` on it
 * admits spawns. Off, and with the runtime account store present, it builds only a reader that never
 * admits and never creates its table: runs admitted before the flag was turned off are still re-checked
 * at launch and ended on revocation. Without the store there is nothing to read. Pools stay off: no
 * model profile binds a pool yet, so no spawn names one.
 */
export function accountAdmissionWiring(
  agents: RunnerAgentsConfig,
  database: DatabaseSync,
  connections: RuntimeAccountConnectionStore | undefined,
  broker: Pick<CredentialBroker, 'onConnectionEnded'> | undefined,
  projects: { projectOfWorkspace(ownerId: string, workspaceId: string): string | null },
  sharedHealth?: RuntimeAccountHealth | undefined
): AgentAccountAdmissionPort | undefined {
  const enabled = agents.runtimeAccountAdmissionEnabled;
  if (!enabled && (!connections || !broker)) return undefined;
  if (!connections || !broker) throw new Error('runtime account admission needs the model credential store (SECRET_KEYRING or SECRET_KEYRING_FILE)');
  const flags = RuntimeAccountFlagsSchema.parse({
    accountAdmission: enabled,
    accountGrants: agents.runtimeAccountGrantsEnabled,
    nativeSubscriptionAuth: { codex: agents.codexNativeLoginEnabled, 'claude-code': agents.claudeCodeNativeLoginEnabled }
  });
  // Upstream health and quota (ADR 0016 section 5) are kept only while admission is on: off, nothing
  // is created or written. The production signals are a run's reported turn end and the provider 5xx
  // statuses the Model Gateway recorded on its lease; no quota source is polled until a provider's
  // quota interface is verified (ADR 0016 open question 3).
  const health = enabled ? sharedHealth ?? accountHealthWiring(agents, database) : undefined;
  const admission = new RuntimeAccountAdmission({
    database, connections, flags, createSchema: enabled,
    ...(health ? {
      health: (connection, principalId) => health.reason(connection, principalId),
      quota: (connectionId, model) => health.quota(connectionId, model)
    } : {})
  });
  if (health) {
    broker.onConnectionEnded((_principalId, connectionId, scope) => {
      // A revoked grant leaves the connection itself as it was; a revoked or deleted connection's state goes.
      if (scope === undefined) health.forgetConnection(connectionId);
    });
  }
  return {
    admissionEnabled: enabled,
    admission,
    ...(health ? {
      observeTurn: (ownerId: string, agentId: string, generation: number, signal: { outcome: string | undefined; errorClass: string | undefined }) => {
        // Looked up whatever generation the agent now runs, so a restarted admitted agent still reports.
        const admitted = admission.admittedAccount(ownerId, agentId);
        if (!admitted) return;
        const connection = connections.find(admitted.connectionOwnerId, admitted.connectionId);
        // Keyed by the run's own principal: a run's self-reported signals only affect that principal's spawns.
        if (connection) health.recordTurn(connection, ownerId, signal, `${agentId}:${generation}`);
      },
      relayUpstreamStatuses: async (ownerId: string, agentId: string, generation: number, read: () => Promise<readonly number[]>) => {
        // Only an admitted run's lease is read, so other runs cost no gateway round trip.
        if (!admission.admittedAccount(ownerId, agentId)) return;
        const statuses = await read();
        // Re-checked after the read: the connection may have ended meanwhile.
        const admitted = admission.admittedAccount(ownerId, agentId);
        const connection = admitted ? connections.find(admitted.connectionOwnerId, admitted.connectionId) : undefined;
        if (!connection) return;
        // The gateway's own record of the provider's status; same run key, so the run counts once.
        for (const upstreamStatus of statuses) {
          health.recordTurn(connection, ownerId, { outcome: 'error', errorClass: undefined, upstreamStatus }, `${agentId}:${generation}`);
        }
      }
    } : {}),
    projectOfWorkspace: (ownerId, workspaceId) => projects.projectOfWorkspace(ownerId, workspaceId),
    onConnectionEnded: (listener) => { broker.onConnectionEnded(listener); },
    admittedConnectionId: (ownerId, agentId, generation) => admission.admittedConnectionId(ownerId, agentId, generation),
    admittedConnectionIds: (ownerId, agentIds) => admission.admittedConnectionIds(ownerId, agentIds)
  };
}
