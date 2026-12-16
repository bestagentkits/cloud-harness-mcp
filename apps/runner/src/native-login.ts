import type { DatabaseSync } from 'node:sqlite';
import { HarnessError, ManagedCliRuntimeIdSchema, RuntimeAccountFlagsSchema, type AgentRuntimeKind, type ManagedCliRuntimeId, type RunnerAgentsConfig, type RuntimeAccountFlags } from '@cloud-harness/contracts';
import type { AgentNativeLoginPort } from './agent-manager.js';
import { CredentialBroker, type ModelCredentialResolver } from './credential-broker.js';
import { NativeLoginEgress } from './native-login-egress.js';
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
  if (!credentials || !connections) throw new Error('native subscription login needs the model credential store (MODEL_CREDENTIAL_KEYRING)');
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
