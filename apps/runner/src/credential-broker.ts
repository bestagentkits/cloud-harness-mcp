import { createHash } from 'node:crypto';
import { chmodSync, chownSync, lstatSync, mkdirSync, realpathSync, rmSync, type Stats } from 'node:fs';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { inspect } from 'node:util';
import {
  AccountConnectionIdSchema,
  HarnessError,
  ManagedCliRuntimeIdSchema,
  RuntimeAccountFlagsSchema,
  type AccountConnection,
  type AccountRuntimeKind,
  type ManagedCliRuntimeId,
  type ModelProviderKind,
  type RuntimeAccountFlags
} from '@cloud-harness/contracts';
import type { RuntimeAccountConnectionStore, RuntimeAccountGrantInput, RuntimeAccountUseScope } from './runtime-account-connection-store.js';

const REDACTED = '[REDACTED]';

/**
 * A provider key in transit inside the runner. It serializes, stringifies and inspects as a
 * redaction marker, so a log line, error or event that captures it by accident leaks nothing.
 * Only `reveal()` returns the value, and only the Model Gateway hand-off calls it.
 */
export class RedactedSecret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return REDACTED;
  }

  toString(): string {
    return REDACTED;
  }

  [inspect.custom](): string {
    return REDACTED;
  }
}

/** The runner-side decrypting path of the encrypted model credential store. */
export interface ModelCredentialResolver {
  decryptCredentialSecret(principalId: string, credentialId: string): { activeVersion: number; secret: string };
}

/** An API-key credential resolved for the Model Gateway. It never travels toward a container. */
export interface GatewayCredential {
  connectionId: AccountConnection['connectionId'];
  grantRevision: number;
  provider: ModelProviderKind;
  credentialId: string;
  credentialVersion: number;
  secret: RedactedSecret;
}

/** A per-connection native credential home, produced for a later mount into that connection's session only. */
export interface NativeCredentialHome {
  connectionId: AccountConnection['connectionId'];
  grantRevision: number;
  runtime: ManagedCliRuntimeId;
  homePath: string;
}

/**
 * Provider checks. Auth status is derived from these results, never from stored bytes alone.
 * A check reports an outcome only; its own error text is never surfaced, because a provider
 * response can echo a credential.
 */
export interface RuntimeCredentialVerifier {
  verifyApiKey?(input: { provider: ModelProviderKind; secret: RedactedSecret }): Promise<RuntimeCredentialCheck>;
  verifyNativeLogin?(input: { provider: ModelProviderKind; runtime: ManagedCliRuntimeId; homePath: string }): Promise<RuntimeCredentialCheck>;
}

export type RuntimeCredentialCheck = 'verified' | 'auth_failed' | 'unavailable';

export interface RuntimeCredentialPreflight {
  connection: AccountConnection;
  outcome: RuntimeCredentialCheck | 'not_checked';
}

/** Called after access to a connection ended; `scope` names the one project a revoked grant covered. */
export type RuntimeConnectionEndedListener = (principalId: string, connectionId: string, scope?: { projectId: string }) => void;

export interface RuntimeConnectionRevocation {
  connection: AccountConnection;
  // The revocation committed but the native home could not be removed yet; retry with
  // `cleanupNativeHome`, which needs no revision.
  cleanupPending: boolean;
}

export interface CredentialBrokerOptions {
  connections: RuntimeAccountConnectionStore;
  credentials: ModelCredentialResolver;
  /** Runner-managed state directory that holds native credential homes. */
  nativeHomeRoot: string;
  flags?: RuntimeAccountFlags | undefined;
  verifier?: RuntimeCredentialVerifier | undefined;
  /**
   * The uid and gid the agent container runs the CLI as. Only the per-runtime home directory, the one
   * mounted into that connection's agent container, is handed to it; every ancestor stays the runner's.
   * Absent keeps the whole tree runner-owned.
   */
  homeOwner?: { uid: number; gid: number } | undefined;
}

function refused(code: 'AUTHORIZATION_REQUIRED' | 'FORBIDDEN', message: string): HarnessError {
  return new HarnessError(code, message, code === 'FORBIDDEN' ? 403 : 401, false);
}

function assertUsable(connection: AccountConnection, runtimeKind: AccountRuntimeKind): void {
  if (connection.status === 'revoked') throw refused('FORBIDDEN', 'runtime account connection is revoked');
  if (connection.status === 'disabled') throw refused('FORBIDDEN', 'runtime account connection is disabled');
  if (connection.status !== 'active') throw refused('AUTHORIZATION_REQUIRED', 'runtime account connection needs to be signed in again');
  if (!connection.runtimeKinds.includes(runtimeKind)) {
    throw new HarnessError('INVALID_INPUT', `runtime account connection does not serve ${runtimeKind}`, 400, false);
  }
}

/**
 * The only component that resolves a runtime credential (ADR 0015 decision 6). It re-reads the
 * owner's connection on every call, so a revocation applies to the next run at once.
 */
export class CredentialBroker {
  private readonly endedListeners = new Set<RuntimeConnectionEndedListener>();
  private readonly connections: RuntimeAccountConnectionStore;
  private readonly credentials: ModelCredentialResolver;
  private readonly nativeHomeRoot: string;
  private readonly flags: RuntimeAccountFlags;
  private readonly verifier: RuntimeCredentialVerifier;
  private readonly homeOwner: { uid: number; gid: number } | undefined;

  constructor(options: CredentialBrokerOptions) {
    if (!isAbsolute(options.nativeHomeRoot)) throw new Error('native credential home root must be an absolute path');
    this.connections = options.connections;
    this.credentials = options.credentials;
    this.nativeHomeRoot = options.nativeHomeRoot;
    this.flags = options.flags ?? RuntimeAccountFlagsSchema.parse({});
    this.verifier = options.verifier ?? {};
    if (options.homeOwner !== undefined
      && (!Number.isSafeInteger(options.homeOwner.uid) || options.homeOwner.uid < 1 || !Number.isSafeInteger(options.homeOwner.gid) || options.homeOwner.gid < 1)) {
      throw new Error('native credential home owner must be a non-root uid and gid');
    }
    this.homeOwner = options.homeOwner;
  }

  /**
   * Resolves an API-key or organization connection for the Model Gateway. The result must stay
   * runner-side. The caller must own the connection or hold a grant on it for the run's project;
   * anything else reads as NOT_FOUND. A granted organization credential is decrypted as its
   * administering principal, never copied to the member.
   */
  resolveGatewayCredential(
    principalId: string,
    connectionId: string,
    runtimeKind: AccountRuntimeKind,
    scope: RuntimeAccountUseScope = { projectId: null }
  ): GatewayCredential {
    // With grants off, only the caller's own connection is usable; a grant is not honoured.
    const { connection, ownerPrincipalId } = this.flags.accountGrants
      ? this.connections.getUsable(principalId, connectionId, scope)
      : { connection: this.connections.get(principalId, connectionId), ownerPrincipalId: principalId };
    if (connection.authMode === 'native-subscription' || connection.credentialRef === null) {
      throw new HarnessError('INVALID_INPUT', 'runtime account connection does not use an API key', 400, false);
    }
    assertUsable(connection, runtimeKind);
    let resolved: { activeVersion: number; secret: string };
    try {
      resolved = this.credentials.decryptCredentialSecret(ownerPrincipalId, connection.credentialRef);
    } catch (error) {
      // Never echo the cause. Only a missing ACTIVE credential means re-authorize; a keyring
      // or storage failure is the runner's problem, not the connection's.
      if (error instanceof HarnessError && error.code === 'NOT_FOUND') {
        throw refused('AUTHORIZATION_REQUIRED', 'the model credential behind this connection is not active');
      }
      throw new HarnessError('UNAVAILABLE', 'the model credential behind this connection could not be read', 503, true);
    }
    return {
      connectionId: connection.connectionId,
      grantRevision: connection.grantRevision,
      provider: connection.provider,
      credentialId: connection.credentialRef,
      credentialVersion: resolved.activeVersion,
      secret: new RedactedSecret(resolved.secret)
    };
  }

  /**
   * Produces the isolated credential home for a native-subscription connection, creating it on
   * first use. The harness never reads what the provider CLI writes there. Off unless the owner
   * enabled native subscription auth for this runtime.
   */
  materializeNativeHome(principalId: string, connectionId: string, runtime: ManagedCliRuntimeId): NativeCredentialHome {
    this.assertNativeEnabled(runtime);
    const connection = this.connections.get(principalId, connectionId);
    if (connection.authMode !== 'native-subscription') {
      throw new HarnessError('INVALID_INPUT', 'runtime account connection does not use a native subscription', 400, false);
    }
    // A home may be produced while the login is still pending, so the CLI can sign in into it,
    // but never for a revoked or disabled connection.
    assertUsable(connection.status === 'auth_required' ? { ...connection, status: 'active' } : connection, runtime);
    return this.home(principalId, connection, runtime);
  }

  /**
   * The credential home a noninteractive run of this connection mounts. Unlike
   * `materializeNativeHome`, the connection must already be signed in: a run cannot answer a login
   * prompt. Checked against the caller's ownership on every call, so another principal's connection
   * reads as NOT_FOUND and a revocation applies to the next run at once.
   */
  nativeHomeForRun(principalId: string, connectionId: string, runtime: ManagedCliRuntimeId): NativeCredentialHome {
    this.assertNativeEnabled(runtime);
    const connection = this.connections.get(principalId, connectionId);
    if (connection.authMode !== 'native-subscription') {
      throw new HarnessError('INVALID_INPUT', 'runtime account connection does not use a native subscription', 400, false);
    }
    assertUsable(connection, runtime);
    return this.home(principalId, connection, runtime);
  }

  private home(principalId: string, connection: AccountConnection, runtime: ManagedCliRuntimeId): NativeCredentialHome {
    const homePath = join(this.connectionHome(principalId, connection.connectionId), runtime);
    try {
      this.ensurePrivateDirectory(this.nativeHomeRoot);
      this.ensurePrivateDirectory(this.ownerHome(principalId));
      this.ensurePrivateDirectory(dirname(homePath));
      this.ensurePrivateDirectory(homePath, this.homeOwner);
    } catch (error) {
      // Filesystem errors carry the home path in their message; never let it reach a caller or a record.
      if (error instanceof HarnessError) throw error;
      throw new HarnessError('UNAVAILABLE', 'the native credential home is not available', 503, false);
    }
    return { connectionId: connection.connectionId, grantRevision: connection.grantRevision, runtime, homePath };
  }

  /** Checks a connection against its provider and records the derived status. */
  async preflight(principalId: string, connectionId: string): Promise<RuntimeCredentialPreflight> {
    const connection = this.connections.get(principalId, connectionId);
    if (connection.status === 'revoked' || connection.status === 'disabled') return { connection, outcome: 'not_checked' };
    let outcome: RuntimeCredentialCheck | 'not_checked';
    if (connection.authMode === 'native-subscription') {
      const verify = this.verifier.verifyNativeLogin;
      const runtimes = connection.runtimeKinds.filter((kind): kind is ManagedCliRuntimeId =>
        ManagedCliRuntimeIdSchema.safeParse(kind).success && this.flags.nativeSubscriptionAuth[kind as ManagedCliRuntimeId]);
      if (runtimes.length === 0 || !verify) return { connection, outcome: 'not_checked' };
      // Every served runtime's home is checked; the connection is verified only when all are.
      const outcomes: RuntimeCredentialCheck[] = [];
      for (const runtime of runtimes) {
        const homePath = join(this.connectionHome(principalId, connection.connectionId), runtime);
        outcomes.push(this.isPrivateHome(principalId, connection.connectionId, runtime)
          ? await this.check(() => verify({ provider: connection.provider, runtime, homePath }))
          : 'unavailable');
      }
      outcome = outcomes.includes('auth_failed') ? 'auth_failed' : outcomes.every((item) => item === 'verified') ? 'verified' : 'unavailable';
    } else {
      if (connection.credentialRef === null || !this.verifier.verifyApiKey) return { connection, outcome: 'not_checked' };
      let secret: RedactedSecret;
      try {
        secret = new RedactedSecret(this.credentials.decryptCredentialSecret(principalId, connection.credentialRef).secret);
      } catch {
        // A local read failure is not a provider answer, so the status is left as it is.
        return { connection, outcome: 'unavailable' };
      }
      outcome = await this.check(() => this.verifier.verifyApiKey!({ provider: connection.provider, secret }));
    }
    if (outcome === 'verified') return { connection: this.connections.recordCheck(principalId, connectionId, 'active', true), outcome };
    if (outcome === 'auth_failed') return { connection: this.connections.recordCheck(principalId, connectionId, 'auth_required', false), outcome };
    return { connection, outcome };
  }

  /**
   * Registers a callback run after a connection is revoked or deleted, or a grant on it is revoked, so
   * running agents on it end. A grant revocation names its project, and only that project's runs end.
   */
  onConnectionEnded(listener: RuntimeConnectionEndedListener): void {
    this.endedListeners.add(listener);
  }

  private notifyEnded(principalId: string, connectionId: string, scope?: { projectId: string }): void {
    for (const listener of this.endedListeners) {
      try { listener(principalId, connectionId, scope); } catch { /* one listener's failure never undoes the revocation */ }
    }
  }

  /**
   * Revokes the connection for every later run, then removes its native home. The revocation
   * stands even when the removal fails; the result says so and `cleanupNativeHome` retries it.
   */

  revoke(principalId: string, connectionId: string, expectedGrantRevision: number): RuntimeConnectionRevocation {
    const revoked = this.connections.revoke(principalId, connectionId, expectedGrantRevision);
    this.notifyEndedForAll(principalId, revoked.connectionId, this.connections.granteesOf(revoked.connectionId));
    try {
      this.removeNativeHome(principalId, revoked.connectionId);
      return { connection: revoked, cleanupPending: false };
    } catch {
      return { connection: revoked, cleanupPending: true };
    }
  }

  /** Idempotently removes one connection's native home, keyed by owner and connection id only. */
  cleanupNativeHome(principalId: string, connectionId: string): void {
    this.removeNativeHome(principalId, AccountConnectionIdSchema.parse(connectionId));
  }

  /** Deletes the connection record and its native home. The referenced model credential is left alone. */
  delete(principalId: string, connectionId: string, expectedGrantRevision: number): void {
    // The home goes first: if its removal fails, the record stays so the delete can be retried
    // and no home is left without an owner.
    const current = this.connections.getAtRevision(principalId, connectionId, expectedGrantRevision);
    const grantees = this.connections.granteesOf(current.connectionId);
    this.removeNativeHome(principalId, current.connectionId);
    this.connections.delete(principalId, connectionId, expectedGrantRevision);
    this.notifyEndedForAll(principalId, current.connectionId, grantees);
  }

  /**
   * Reconnects an owned connection (see the store). A native connection keeps its home, so the
   * provider CLI signs in again into the same isolated directory.
   */
  reconnect(principalId: string, connectionId: string, expectedGrantRevision: number, input: { credentialRef: string | null }): AccountConnection {
    return this.connections.reconnect(principalId, connectionId, expectedGrantRevision, input);
  }

  /** Grants a member an owned organization connection in one of the owner's projects (see the store). Off unless the owner enabled grants. */
  grant(principalId: string, connectionId: string, expectedGrantRevision: number, input: RuntimeAccountGrantInput): AccountConnection {
    return this.connections.grant(principalId, connectionId, expectedGrantRevision, input);
  }

  /**
   * Revokes one member grant. The ended listener receives the grant's project, so only runs pinned to
   * that project would end. Account admission refuses every grantee today (GRANTEE_NOT_YET_SUPPORTED),
   * so no admitted run uses a grant yet and this scope matches none until grantee admission exists.
   */
  revokeGrant(principalId: string, connectionId: string, expectedGrantRevision: number, input: RuntimeAccountGrantInput): AccountConnection {
    const next = this.connections.revokeGrant(principalId, connectionId, expectedGrantRevision, input);
    this.notifyEnded(input.granteePrincipalId, next.connectionId, { projectId: input.projectId });
    return next;
  }

  /** Removes a member from every organization connection this principal administers and ends their runs on them. */
  removeMember(principalId: string, granteePrincipalId: string): AccountConnection[] {
    const affected = this.connections.removeMember(principalId, granteePrincipalId);
    for (const connection of affected) this.notifyEnded(granteePrincipalId, connection.connectionId);
    return affected;
  }

  private notifyEndedForAll(ownerId: string, connectionId: string, grantees: readonly string[]): void {
    this.notifyEnded(ownerId, connectionId);
    for (const grantee of grantees) this.notifyEnded(grantee, connectionId);
  }

  private assertNativeEnabled(runtime: ManagedCliRuntimeId): void {
    if (!this.flags.nativeSubscriptionAuth[runtime]) {
      throw new HarnessError('FEATURE_DISABLED', `native subscription auth is not enabled for ${runtime}`, 403, false);
    }
  }

  private async check(run: () => Promise<RuntimeCredentialCheck>): Promise<RuntimeCredentialCheck> {
    try {
      const outcome = await run();
      return outcome === 'verified' || outcome === 'auth_failed' ? outcome : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  // The principal id never becomes a path segment; its digest does.
  private ownerHome(principalId: string): string {
    return join(this.nativeHomeRoot, createHash('sha256').update(principalId, 'utf8').digest('hex').slice(0, 32));
  }

  private connectionHome(principalId: string, connectionId: string): string {
    return join(this.ownerHome(principalId), AccountConnectionIdSchema.parse(connectionId));
  }

  private ensurePrivateDirectory(path: string, owner?: { uid: number; gid: number }): void {
    if (owner !== undefined && posixOwnership() && process.getuid!() !== 0 && process.getuid!() !== owner.uid) {
      // A non-root runner cannot hand the home to the agent uid, and the CLI could not write it.
      throw new HarnessError('UNAVAILABLE', 'the runner cannot hand a native credential home to the agent container; run the runner as root', 503, false);
    }
    let created = false;
    try {
      mkdirSync(path, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // Only a directory this call just created is handed over; an existing one must already be
    // owned as expected, so a planted directory is never adopted.
    if (created && owner !== undefined && posixOwnership() && process.getuid!() === 0) {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new HarnessError('INTERNAL_ERROR', 'native credential home is not a private directory', 500, false);
      }
      try {
        chownSync(path, owner.uid, owner.gid);
      } catch {
        throw new HarnessError('UNAVAILABLE', 'the native credential home could not be handed to the agent container', 503, false);
      }
    }
    this.assertPrivateDirectory(path, lstatSync(path), owner?.uid);
  }

  private isPrivateHome(principalId: string, connectionId: string, runtime: ManagedCliRuntimeId): boolean {
    const owner = this.ownerHome(principalId);
    const connection = join(owner, connectionId);
    try {
      for (const path of [this.nativeHomeRoot, owner, connection]) this.assertPrivateDirectory(path, lstatSync(path));
      this.assertPrivateDirectory(join(connection, runtime), lstatSync(join(connection, runtime)), this.homeOwner?.uid);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fails closed unless the path is a real directory, never a symlink. On POSIX it must also be
   * owned by the expected uid (the runner's, or the agent's for a mounted home) with mode 0700: a
   * wider mode on such a directory is tightened, and a directory owned by anyone else is refused.
   * Windows has no uid or mode bits to check, so only the directory and symlink checks apply there.
   */
  private assertPrivateDirectory(path: string, stats: Stats, expectedUid?: number): void {
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new HarnessError('INTERNAL_ERROR', 'native credential home is not a private directory', 500, false);
    }
    if (!posixOwnership()) return;
    const runnerUid = process.getuid!();
    if (stats.uid !== (expectedUid !== undefined && runnerUid === 0 ? expectedUid : runnerUid)) {
      throw new HarnessError('INTERNAL_ERROR', 'native credential home is not owned by the runner', 500, false);
    }
    if ((stats.mode & 0o777) !== 0o700) {
      chmodSync(path, 0o700);
      const tightened = lstatSync(path);
      if (tightened.isSymbolicLink() || (tightened.mode & 0o777) !== 0o700) {
        throw new HarnessError('INTERNAL_ERROR', 'native credential home could not be made private', 500, false);
      }
    }
  }

  /**
   * Removes exactly one connection's home: the recomputed path, a real directory (never a
   * symlink), whose resolved location sits directly under this owner's directory inside the
   * root. Nothing broader is ever removed.
   */
  private removeNativeHome(principalId: string, connectionId: string): void {
    const home = this.connectionHome(principalId, connectionId);
    let stats;
    try {
      stats = lstatSync(home);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new HarnessError('INTERNAL_ERROR', 'native credential home is not a directory; refusing to remove it', 500, false);
    }
    const root = realpathSync(this.nativeHomeRoot);
    const resolved = realpathSync(home);
    const fromRoot = relative(root, resolved);
    const segments = fromRoot.split(sep);
    if (isAbsolute(fromRoot) || segments.length !== 2 || segments.some((segment) => segment === '' || segment === '..')
      || segments[1] !== connectionId) {
      throw new HarnessError('INTERNAL_ERROR', 'native credential home is outside its owner directory; refusing to remove it', 500, false);
    }
    rmSync(resolved, { recursive: true, force: false });
  }
}

/** Whether uid and mode bits exist to check here; Windows has neither. */
function posixOwnership(): boolean {
  return process.platform !== 'win32' && typeof process.getuid === 'function';
}
