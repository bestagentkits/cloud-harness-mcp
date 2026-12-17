import {
  HarnessError,
  ManagedCliRuntimeIdSchema,
  RuntimeAccountFlagsSchema,
  type RunnerAgentsConfig,
  NATIVE_SUBSCRIPTION_PROVIDER,
  RuntimeAccountCreateInputSchema,
  RuntimeAccountListToolInputSchema,
  RuntimeAccountRevisionInputSchema,
  RuntimeAccountSignInRefInputSchema,
  RuntimeAccountSignInStartInputSchema,
  runtimeAccountView,
  type ManagedCliRuntimeId,
  type NativeSignInCapabilities,
  type RuntimeAccountListResult,
  type RuntimeAccountSignInView,
  type RuntimeAccountView,
  type RuntimeAccountFlags,
  type AccountConnection,
  type AccountReasonCode,
  type RuntimeAccountHealthList,
  type RuntimeAccountHealthView
} from '@cloud-harness/contracts';
import type { RuntimeAccountHealth } from './runtime-account-health.js';
import { CredentialBroker, type ModelCredentialResolver } from './credential-broker.js';
import type { NativeLoginWiring } from './native-login.js';
import type { ModelCredentialLookup, RuntimeAccountConnectionStore } from './runtime-account-connection-store.js';
import { DockerNativeSignInLauncher, NativeSignInManager } from './native-signin.js';

export interface RuntimeAccountServiceOptions {
  connections: RuntimeAccountConnectionStore;
  /** The same broker the agent manager uses, so a revoke or delete here ends that connection's running agents. */
  broker: Pick<CredentialBroker, 'revoke' | 'delete' | 'materializeNativeHome' | 'onConnectionEnded'>;
  credentials: ModelCredentialLookup;
  flags: RuntimeAccountFlags;
  /** Present only when native login is enabled for at least one runtime and the agent image can run a sign-in. */
  signIn?: NativeSignInManager | undefined;
  /** Present only while runtime account admission is enabled, which is when health is tracked. */
  health?: Pick<RuntimeAccountHealth, 'state' | 'observations'> | undefined;
}

/**
 * Builds the operator surface. It reuses the native-login broker when the owner enabled native login,
 * so a revoke or delete ends that connection's running agents through the listeners the agent
 * manager registered on it. Without native login it builds a broker with every native flag off, which
 * can only revoke and delete; no agent uses a connection then, so there is no listener to miss.
 */
export function runtimeAccountServiceWiring(
  agents: RunnerAgentsConfig,
  connections: RuntimeAccountConnectionStore,
  credentials: ModelCredentialResolver & ModelCredentialLookup,
  nativeLogin: NativeLoginWiring | undefined,
  instanceId: string,
  sharedBroker?: CredentialBroker | undefined,
  health?: RuntimeAccountHealth | undefined
): RuntimeAccountService {
  const flags = RuntimeAccountFlagsSchema.parse({
    nativeSubscriptionAuth: { codex: agents.codexNativeLoginEnabled, 'claude-code': agents.claudeCodeNativeLoginEnabled }
  });
  const broker = sharedBroker ?? nativeLogin?.broker ?? new CredentialBroker({ connections, credentials, nativeHomeRoot: agents.nativeLoginHomeRoot });
  const signIn = nativeLogin
    ? new NativeSignInManager({
      launcher: new DockerNativeSignInLauncher(nativeLogin.egress, agents.image, instanceId),
      // The CLI's own login exited successfully after the provider issued its token: that provider
      // answer is what marks the connection signed in. The home itself is never read.
      outcome: { succeeded: (principalId, connectionId) => { signInSucceeded(connections, broker, principalId, connectionId); } }
    })
    : undefined;
  return new RuntimeAccountService({ connections, broker, credentials, flags, signIn, health });
}

/**
 * Marks a signed-in connection active. A connection deleted, revoked or disabled while the operator
 * signed in keeps no login: the home the CLI just wrote is removed and the sign-in fails with
 * CONNECTION_ENDED (the manager turns the thrown error into that failure).
 */
export function signInSucceeded(
  connections: Pick<RuntimeAccountConnectionStore, 'find' | 'recordCheck'>,
  broker: Pick<CredentialBroker, 'cleanupNativeHome'>,
  principalId: string,
  connectionId: string
): void {
  const current = connections.find(principalId, connectionId);
  if (current && current.status !== 'revoked' && current.status !== 'disabled') {
    const next = connections.recordCheck(principalId, connectionId, 'active', true);
    if (next.status === 'active') return;
  }
  broker.cleanupNativeHome(principalId, connectionId);
  throw new HarnessError('FORBIDDEN', 'runtime account connection ended during sign-in', 403, false);
}

/**
 * The operator surface over runtime account connections: list, create, revoke, delete and native
 * sign-in. Every call is scoped to the calling principal, so another owner's connection or sign-in
 * reads as NOT_FOUND. Results are the redacted projections from the contracts; no credential value
 * is accepted or returned.
 */
export class RuntimeAccountService {
  private readonly options: RuntimeAccountServiceOptions;

  constructor(options: RuntimeAccountServiceOptions) {
    this.options = options;
    options.broker.onConnectionEnded((principalId, connectionId) => options.signIn?.endConnection(principalId, connectionId));
  }

  nativeSignIn(): NativeSignInCapabilities {
    return Object.fromEntries(ManagedCliRuntimeIdSchema.options.map((runtime) => [runtime, this.availability(runtime)])) as NativeSignInCapabilities;
  }

  list(principalId: string, input: unknown = {}): RuntimeAccountListResult {
    const { runtime } = RuntimeAccountListToolInputSchema.parse(input);
    const connections = this.options.connections.list(principalId)
      .filter((connection) => runtime === undefined || connection.runtimeKinds.includes(runtime));
    return { accounts: connections.map(runtimeAccountView), nativeSignIn: this.nativeSignIn(), health: this.healthList(principalId, connections) };
  }

  /**
   * Each listed connection's upstream health for `principalId` (ADR 0016 section 5). Read-only: no
   * upstream call, no reservation, and the circuit read is always the caller's own.
   */
  private healthList(principalId: string, connections: readonly AccountConnection[]): RuntimeAccountHealthList {
    const health = this.options.health;
    if (!health) return { tracking: false, accounts: [] };
    return { tracking: true, accounts: connections.map((connection) => this.healthView(health, principalId, connection)) };
  }

  private healthView(
    health: NonNullable<RuntimeAccountServiceOptions['health']>, principalId: string, connection: AccountConnection
  ): RuntimeAccountHealthView {
    const state = health.state(connection, principalId);
    const quota = health.observations(connection.connectionId)
      .sort((a, b) => b.observedAt - a.observedAt)
      .slice(0, 16)
      .map((observation) => ({
        scope: observation.scope, model: observation.model, windowType: observation.windowType, windowSeconds: observation.windowSeconds,
        used: observation.used, remaining: observation.remaining, unit: observation.unit, resetAt: observation.resetAt,
        source: observation.source, observedAt: observation.observedAt, freshness: observation.freshness, confidence: observation.confidence,
        exhausted: observation.freshness === 'fresh' && observation.remaining === 0
      }));
    return {
      connectionId: connection.connectionId,
      standing: this.standing(connection, state, quota),
      cooldownUntil: state.cooldownUntil,
      circuit: { state: state.circuitOpenUntil === null ? 'closed' : 'open', failures: state.circuitFailures, openUntil: state.circuitOpenUntil },
      quota
    };
  }

  /** The admission health and quota checks, in admission's order, without a model, project or budget. */
  private standing(
    connection: AccountConnection,
    state: ReturnType<RuntimeAccountHealth['state']>,
    quota: RuntimeAccountHealthView['quota']
  ): AccountReasonCode | null {
    if (connection.status === 'revoked' || connection.status === 'disabled') return 'REVOKED';
    if (connection.status === 'auth_required') return 'AUTH_REQUIRED';
    if (connection.authMode === 'native-subscription' && !connection.runtimeKinds.some((kind) => {
      const cli = ManagedCliRuntimeIdSchema.safeParse(kind);
      return cli.success && this.options.flags.nativeSubscriptionAuth[cli.data];
    })) return 'PROVIDER_UNAVAILABLE';
    if (state.circuitOpenUntil !== null) return 'PROVIDER_UNAVAILABLE';
    if (state.cooldownUntil !== null) return 'RATE_LIMITED';
    // Model-scoped windows only refuse runs of that model, so the account-wide standing ignores them.
    const applicable = quota.filter((window) => window.scope !== 'model');
    if (applicable.some((window) => window.exhausted)) return 'QUOTA_EXHAUSTED';
    return applicable.some((window) => window.freshness === 'fresh') ? null : 'QUOTA_UNKNOWN';
  }

  /** The list with each connection's newest sign-in, for the Dashboard. */
  dashboardList(principalId: string): RuntimeAccountListResult & { signIns: RuntimeAccountSignInView[] } {
    return { ...this.list(principalId), signIns: this.options.signIn?.latest(principalId) ?? [] };
  }

  create(principalId: string, input: unknown): RuntimeAccountView {
    const parsed = RuntimeAccountCreateInputSchema.parse(input);
    if (parsed.authMode === 'api-key') {
      // The provider is the stored credential's own; a missing or foreign credential reads as not found.
      const provider = this.options.credentials.getCredentialProvider(principalId, parsed.credentialId);
      if (provider === undefined) throw new HarnessError('INVALID_INPUT', 'the referenced model credential was not found', 400, false);
      return runtimeAccountView(this.options.connections.connect(principalId, {
        provider, runtimeKinds: parsed.runtimeKinds, authMode: 'api-key', credentialRef: parsed.credentialId, displayLabel: parsed.displayLabel
      }));
    }
    this.assertSignInAvailable(parsed.runtime);
    return runtimeAccountView(this.options.connections.connect(principalId, {
      provider: NATIVE_SUBSCRIPTION_PROVIDER[parsed.runtime], runtimeKinds: [parsed.runtime], authMode: 'native-subscription',
      credentialRef: null, displayLabel: parsed.displayLabel
    }));
  }

  revoke(principalId: string, input: unknown): { account: RuntimeAccountView; cleanupPending: boolean } {
    const { connectionId, expectedGrantRevision } = RuntimeAccountRevisionInputSchema.parse(input);
    const result = this.options.broker.revoke(principalId, connectionId, expectedGrantRevision);
    return { account: runtimeAccountView(result.connection), cleanupPending: result.cleanupPending };
  }

  delete(principalId: string, input: unknown): { deleted: true } {
    const { connectionId, expectedGrantRevision } = RuntimeAccountRevisionInputSchema.parse(input);
    this.options.broker.delete(principalId, connectionId, expectedGrantRevision);
    return { deleted: true };
  }

  async startSignIn(principalId: string, input: unknown): Promise<RuntimeAccountSignInView> {
    const { connectionId } = RuntimeAccountSignInStartInputSchema.parse(input);
    const connection = this.options.connections.get(principalId, connectionId);
    if (connection.authMode !== 'native-subscription') {
      throw new HarnessError('INVALID_INPUT', 'only a native subscription connection signs in; an API-key connection uses its stored credential', 400, false);
    }
    const runtime = connection.runtimeKinds.map((kind) => ManagedCliRuntimeIdSchema.safeParse(kind)).find((result) => result.success)?.data;
    if (runtime === undefined) throw new HarnessError('INVALID_INPUT', 'runtime account connection serves no managed CLI', 400, false);
    this.assertSignInAvailable(runtime);
    // The broker refuses a revoked or disabled connection and creates the isolated home on first use.
    const home = this.options.broker.materializeNativeHome(principalId, connectionId, runtime);
    return await this.options.signIn!.start(principalId, connection.connectionId, runtime, home.homePath);
  }

  signInStatus(principalId: string, input: unknown): RuntimeAccountSignInView {
    return this.requireSignIn().status(principalId, RuntimeAccountSignInRefInputSchema.parse(input).signInId);
  }

  cancelSignIn(principalId: string, input: unknown): RuntimeAccountSignInView {
    return this.requireSignIn().cancel(principalId, RuntimeAccountSignInRefInputSchema.parse(input).signInId);
  }

  /** Stops every open sign-in container, for runner shutdown. */
  async close(): Promise<void> {
    await this.options.signIn?.close();
  }

  private requireSignIn(): NativeSignInManager {
    // Without a sign-in manager no sign-in can exist, so an id reads as not found.
    if (!this.options.signIn) throw new HarnessError('NOT_FOUND', 'native sign-in was not found', 404, false);
    return this.options.signIn;
  }

  private availability(runtime: ManagedCliRuntimeId): NativeSignInCapabilities[ManagedCliRuntimeId] {
    if (!NativeSignInManager.flowFor(runtime)) return 'unsupported';
    return this.options.flags.nativeSubscriptionAuth[runtime] && this.options.signIn ? 'available' : 'disabled';
  }

  private assertSignInAvailable(runtime: ManagedCliRuntimeId): void {
    const availability = this.availability(runtime);
    if (availability === 'unsupported') {
      throw new HarnessError('NOT_SUPPORTED', `${runtime} has no headless sign-in this instance can run yet`, 400, false);
    }
    if (availability === 'disabled') {
      throw new HarnessError('FEATURE_DISABLED', `native subscription login is not enabled for ${runtime} on this instance`, 403, false);
    }
  }
}
