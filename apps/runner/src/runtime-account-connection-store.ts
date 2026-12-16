import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AccountConnectionSchema,
  HarnessError,
  ProjectIdSchema,
  type AccountAuthMode,
  type AccountConnection,
  type AccountConnectionId,
  type AccountConnectionStatus,
  type AccountOwnership,
  type AccountRuntimeKind,
  type ModelProviderKind
} from '@cloud-harness/contracts';

/**
 * Runtime account connections (ADR 0016 section 1). A row holds only the connection's
 * metadata; it has no secret column. An API-key connection references a credential in the
 * existing encrypted model credential store, so this table adds no ciphertext and nothing
 * here needs rekeying.
 *
 * Member grants (ADR 0016 section 2) live in their own table: a release that predates them
 * never reads it, so a rollback leaves the connection records it understands untouched.
 */
export function initializeRuntimeAccountConnectionSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_account_connections (
      connection_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      record_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runtime_account_connections_principal_idx
      ON runtime_account_connections(principal_id);
    CREATE TABLE IF NOT EXISTS runtime_account_grants (
      connection_id TEXT NOT NULL,
      grantee_principal_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      granted_by TEXT NOT NULL,
      granted_at INTEGER NOT NULL,
      PRIMARY KEY (connection_id, grantee_principal_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS runtime_account_grants_grantee_idx
      ON runtime_account_grants(grantee_principal_id, connection_id);
    CREATE TABLE IF NOT EXISTS runtime_account_pending_audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      principal_id TEXT NOT NULL,
      action TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      details_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

export interface RuntimeAccountConnectInput {
  provider: ModelProviderKind;
  runtimeKinds: AccountRuntimeKind[];
  authMode: AccountAuthMode;
  credentialRef: string | null;
  displayLabel: string;
  /**
   * Personal (the default) or organization ownership. An organization connection is administered
   * by the principal who creates it and reaches members only through project grants.
   */
  ownership?: Extract<AccountOwnership, { kind: 'organization' }> | undefined;
}

/** A member's grant on an organization connection, scoped to one project. */
export interface RuntimeAccountGrant {
  connectionId: AccountConnectionId;
  granteePrincipalId: string;
  projectId: string;
  grantedAt: number;
}

export interface RuntimeAccountGrantInput {
  granteePrincipalId: string;
  projectId: string;
}

/** The project a run uses a connection in; `null` when the run belongs to no project. */
export interface RuntimeAccountUseScope {
  projectId: string | null;
}

/** A connection the caller may use, and the principal whose stored credential backs it. */
export interface RuntimeAccountUsableConnection {
  connection: AccountConnection;
  ownerPrincipalId: string;
}

/**
 * Audit events of account changes, written on the store's own database connection inside the
 * change's transaction: a failed audit write rolls the change back. Details carry identifiers and
 * revisions only; a connection record holds no secret, so none can reach the audit trail.
 */
export interface RuntimeAccountAuditSink {
  record(database: DatabaseSync, principalId: string, action: string, subjectId: string, generation: number, details: Record<string, string | number>): void;
}

/** Whether a project is an active project of the given principal (the account's administrator). */
export interface RuntimeAccountProjectLookup {
  isActiveProject(principalId: string, projectId: string): boolean;
}

export interface RuntimeAccountConnectionStoreOptions {
  now?: (() => number) | undefined;
  audit?: RuntimeAccountAuditSink | undefined;
  /** Needed to create a grant; absent, every grant is refused because its project cannot be verified. */
  projects?: RuntimeAccountProjectLookup | undefined;
  /** The owner's `AGENT_RUNTIME_ACCOUNT_GRANTS_ENABLED`. Off, no organization account or grant can be created. */
  grantsEnabled?: boolean | undefined;
  /** Structured error log; receives identifiers only. */
  log?: ((entry: Record<string, string | number>) => void) | undefined;
}

/** What the store needs from the model credential store to accept a reference. */
export interface ModelCredentialLookup {
  getCredentialProvider(principalId: string, credentialId: string): ModelProviderKind | undefined;
}

function notFound(): HarnessError {
  // A missing row, another owner's row and an ungranted row read the same, so the error reveals nothing.
  return new HarnessError('NOT_FOUND', 'runtime account connection was not found', 404, false);
}

function newConnectionId(): AccountConnectionId {
  return `acct_${randomBytes(18).toString('base64url')}` as AccountConnectionId;
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
const controlCharacters = /[\u0000-\u001f\u007f]/u;

function validId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value.trim() !== value || controlCharacters.test(value)) {
    throw new HarnessError('INVALID_INPUT', `invalid ${field}`, 400, false);
  }
  return value;
}

function grantsDisabled(): HarnessError {
  return new HarnessError('FEATURE_DISABLED', 'runtime account grants are not enabled on this instance', 403, false);
}

export class RuntimeAccountConnectionStore {
  private readonly now: () => number;
  private readonly audit: RuntimeAccountAuditSink | undefined;
  private readonly projects: RuntimeAccountProjectLookup | undefined;
  private readonly grantsEnabled: boolean;
  private readonly log: (entry: Record<string, string | number>) => void;

  constructor(
    private readonly database: DatabaseSync,
    private readonly credentials: ModelCredentialLookup,
    options: RuntimeAccountConnectionStoreOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.audit = options.audit;
    this.projects = options.projects;
    this.grantsEnabled = options.grantsEnabled ?? false;
    this.log = options.log ?? ((entry) => { process.stderr.write(`${JSON.stringify(entry)}\n`); });
    initializeRuntimeAccountConnectionSchema(database);
    // A restart retries narrowing audits a previous run could not write.
    if (this.audit && this.pendingAuditCount() > 0) this.flushPendingAudits();
  }

  /**
   * Creates a connection. A personal one serves only its owner. An organization one uses the
   * `organization` auth mode, references a credential of the administering principal and reaches
   * members only through project grants. A native subscription is always personal: its login is
   * never shared (ADR 0016 sections 1a and 2), and it starts `auth_required`, because only a
   * provider result can make it active.
   */
  connect(principalId: string, input: RuntimeAccountConnectInput): AccountConnection {
    const organization = input.ownership?.kind === 'organization';
    if (organization !== (input.authMode === 'organization')) {
      throw new HarnessError('INVALID_INPUT', 'organization ownership and the organization auth mode go together', 400, false);
    }
    if (organization && !this.grantsEnabled) throw grantsDisabled();
    if (input.authMode !== 'native-subscription') {
      const provider = input.credentialRef === null ? undefined : this.credentials.getCredentialProvider(principalId, input.credentialRef);
      if (provider === undefined) {
        throw new HarnessError('INVALID_INPUT', 'the referenced model credential was not found', 400, false);
      }
      if (provider !== input.provider) {
        throw new HarnessError('INVALID_INPUT', 'the referenced model credential belongs to a different provider', 400, false);
      }
    }
    const stamp = this.now();
    const parsed = AccountConnectionSchema.safeParse({
      connectionId: newConnectionId(),
      provider: input.provider,
      runtimeKinds: input.runtimeKinds,
      authMode: input.authMode,
      credentialRef: input.credentialRef,
      ownership: input.ownership ?? { kind: 'personal', principalId },
      status: input.authMode === 'native-subscription' ? 'auth_required' : 'active',
      grantRevision: 1,
      lastVerifiedAt: null,
      observedPlan: null,
      permittedUse: 'self-hosted-owner',
      displayLabel: input.displayLabel,
      createdAt: stamp,
      updatedAt: stamp
    });
    if (!parsed.success) {
      throw new HarnessError('INVALID_INPUT', `invalid runtime account connection: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`, 400, false);
    }
    const record = parsed.data;
    return this.inTransaction(() => {
      this.database.prepare(`INSERT INTO runtime_account_connections (connection_id, principal_id, record_json, updated_at)
        VALUES (?, ?, ?, ?)`).run(record.connectionId, principalId, JSON.stringify(record), stamp);
      if (organization) this.recordAudit(principalId, 'runtime_account.organization_created', record, {});
      return record;
    });
  }

  /** One owned connection, or undefined. A row this release cannot parse is treated as absent. */
  find(principalId: string, connectionId: string): AccountConnection | undefined {
    const row = this.database.prepare('SELECT record_json FROM runtime_account_connections WHERE principal_id = ? AND connection_id = ?')
      .get(principalId, connectionId) as { record_json: string } | undefined;
    return row ? parseRecord(principalId, row.record_json) : undefined;
  }

  get(principalId: string, connectionId: string): AccountConnection {
    const record = this.find(principalId, connectionId);
    if (!record) throw notFound();
    return record;
  }

  /**
   * A connection the caller may use in this scope: one they own, or an organization connection
   * they hold a grant on for the run's project. Anything else reads as NOT_FOUND, exactly like a
   * missing row, so the check never reveals that a connection exists.
   */
  getUsable(principalId: string, connectionId: string, scope: RuntimeAccountUseScope): RuntimeAccountUsableConnection {
    const owned = this.find(principalId, connectionId);
    if (owned) return { connection: owned, ownerPrincipalId: principalId };
    if (scope.projectId === null) throw notFound();
    const granted = this.database.prepare(`SELECT 1 AS granted FROM runtime_account_grants
      WHERE connection_id = ? AND grantee_principal_id = ? AND project_id = ?`).get(connectionId, principalId, scope.projectId);
    if (!granted) throw notFound();
    const row = this.database.prepare('SELECT principal_id, record_json FROM runtime_account_connections WHERE connection_id = ?')
      .get(connectionId) as { principal_id: string; record_json: string } | undefined;
    if (!row) throw notFound();
    const connection = parseRecord(row.principal_id, row.record_json);
    // A grant only ever reaches an organization connection, inside its own project scope.
    if (!connection || !projectInScope(connection, scope.projectId)) throw notFound();
    return { connection, ownerPrincipalId: row.principal_id };
  }

  /**
   * Every connection of one owner this release understands. A row written by a newer release
   * (an unknown status or field) is skipped, never rewritten or deleted, so a rollback leaves
   * it intact for the release that wrote it.
   */
  list(principalId: string): AccountConnection[] {
    const rows = this.database.prepare('SELECT record_json FROM runtime_account_connections WHERE principal_id = ? ORDER BY connection_id')
      .all(principalId) as { record_json: string }[];
    return rows.flatMap((row) => {
      const record = parseRecord(principalId, row.record_json);
      return record ? [record] : [];
    });
  }

  /** The grants on one owned connection; another principal's connection reads as NOT_FOUND. */
  listGrants(principalId: string, connectionId: string): RuntimeAccountGrant[] {
    const connection = this.get(principalId, connectionId);
    const rows = this.database.prepare(`SELECT grantee_principal_id, project_id, granted_at FROM runtime_account_grants
      WHERE connection_id = ? ORDER BY grantee_principal_id, project_id`)
      .all(connection.connectionId) as { grantee_principal_id: string; project_id: string; granted_at: number }[];
    return rows.map((row) => ({
      connectionId: connection.connectionId, granteePrincipalId: row.grantee_principal_id, projectId: row.project_id, grantedAt: row.granted_at
    }));
  }

  /** The distinct principals holding any grant on a connection, so a revocation can reach their runs. */
  granteesOf(connectionId: string): string[] {
    const rows = this.database.prepare(`SELECT DISTINCT grantee_principal_id FROM runtime_account_grants
      WHERE connection_id = ? ORDER BY grantee_principal_id`).all(connectionId) as { grantee_principal_id: string }[];
    return rows.map((row) => row.grantee_principal_id);
  }

  /**
   * Grants a member the use of an owned organization connection in one of the administrator's own
   * active projects. A project that is not the administrator's reads as NOT_FOUND. The grant
   * revision is bumped and the grant audited in the same transaction, so every later admission
   * re-checks it. Granting an existing grant changes nothing. Off unless the owner enabled grants.
   */
  grant(principalId: string, connectionId: string, expectedGrantRevision: number, input: RuntimeAccountGrantInput): AccountConnection {
    if (!this.grantsEnabled) throw grantsDisabled();
    const grantee = validId(input.granteePrincipalId, 'grantee principal');
    const project = ProjectIdSchema.safeParse(input.projectId);
    if (!project.success) throw new HarnessError('INVALID_INPUT', 'invalid project id', 400, false);
    const projectId = project.data;
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    if (!this.projects?.isActiveProject(principalId, projectId)) {
      throw new HarnessError('NOT_FOUND', 'project was not found', 404, false);
    }
    if (current.ownership.kind !== 'organization') {
      throw new HarnessError('INVALID_INPUT', 'only an organization connection can be granted to members', 400, false);
    }
    if (current.status === 'revoked' || current.status === 'disabled') {
      throw new HarnessError('INVALID_INPUT', `a ${current.status} connection cannot be granted`, 400, false);
    }
    if (grantee === principalId) throw new HarnessError('INVALID_INPUT', 'the administering principal needs no grant', 400, false);
    if (!projectInScope(current, projectId)) {
      throw new HarnessError('INVALID_INPUT', 'the grant project is outside the connection scope', 400, false);
    }
    const next = this.inTransaction(() => {
      const stamp = this.now();
      const inserted = this.database.prepare(`INSERT OR IGNORE INTO runtime_account_grants
        (connection_id, grantee_principal_id, project_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)`)
        .run(current.connectionId, grantee, projectId, principalId, stamp);
      if (Number(inserted.changes) === 0) return current;
      const next = this.write(principalId, current, { ...current, grantRevision: current.grantRevision + 1, updatedAt: stamp });
      this.recordAudit(principalId, 'runtime_account.grant_created', next, { granteePrincipalId: grantee, projectId });
      return next;
    });
    return next;
  }

  /** Revokes one member grant and bumps the grant revision. A grant that does not exist reads as NOT_FOUND. */
  revokeGrant(principalId: string, connectionId: string, expectedGrantRevision: number, input: RuntimeAccountGrantInput): AccountConnection {
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    const next = this.inTransaction(() => {
      const removed = this.database.prepare(`DELETE FROM runtime_account_grants
        WHERE connection_id = ? AND grantee_principal_id = ? AND project_id = ?`)
        .run(current.connectionId, input.granteePrincipalId, input.projectId);
      if (Number(removed.changes) === 0) throw new HarnessError('NOT_FOUND', 'runtime account grant was not found', 404, false);
      return this.write(principalId, current, { ...current, grantRevision: current.grantRevision + 1, updatedAt: this.now() });
    });
    this.recordNarrowingAudit(principalId, 'runtime_account.grant_revoked', next, { granteePrincipalId: input.granteePrincipalId, projectId: input.projectId });
    return next;
  }

  /**
   * Removes a member from every organization connection this principal administers, bumping each
   * affected connection's grant revision. Returns the connections that lost a grant.
   */
  removeMember(principalId: string, granteePrincipalId: string): AccountConnection[] {
    const affected = this.inTransaction(() => {
      const changed: AccountConnection[] = [];
      for (const connection of this.list(principalId)) {
        const removed = this.database.prepare('DELETE FROM runtime_account_grants WHERE connection_id = ? AND grantee_principal_id = ?')
          .run(connection.connectionId, granteePrincipalId);
        if (Number(removed.changes) === 0) continue;
        changed.push(this.write(principalId, connection, { ...connection, grantRevision: connection.grantRevision + 1, updatedAt: this.now() }));
      }
      return changed;
    });
    for (const connection of affected) this.recordNarrowingAudit(principalId, 'runtime_account.member_removed', connection, { granteePrincipalId });
    return affected;
  }

  /** One owned connection, refused with CONFLICT unless it is still at the expected grant revision. */
  getAtRevision(principalId: string, connectionId: string, expectedGrantRevision: number): AccountConnection {
    const current = this.get(principalId, connectionId);
    this.assertRevision(current, expectedGrantRevision);
    return current;
  }

  /** Records a status reported by a provider check. The grant revision is unchanged. */
  recordCheck(principalId: string, connectionId: string, status: Extract<AccountConnectionStatus, 'active' | 'auth_required'>, verified: boolean): AccountConnection {
    const current = this.get(principalId, connectionId);
    if (current.status === 'revoked' || current.status === 'disabled') return current;
    const stamp = this.now();
    return this.write(principalId, current, {
      ...current,
      status,
      lastVerifiedAt: verified ? stamp : current.lastVerifiedAt,
      updatedAt: stamp
    });
  }

  /**
   * Reconnects an owned connection that needs signing in again or a replacement key. An API-key or
   * organization connection is re-pointed at a credential of the same owner and provider and is
   * active again; a native subscription returns to `auth_required`, because only a provider check
   * can make it active. The grant revision is bumped, so every later admission re-checks it. A
   * revoked or disabled connection is final and is refused: connect a new one instead.
   */
  reconnect(principalId: string, connectionId: string, expectedGrantRevision: number, input: { credentialRef: string | null }): AccountConnection {
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    if (current.status === 'revoked' || current.status === 'disabled') {
      throw new HarnessError('INVALID_INPUT', `a ${current.status} connection cannot be reconnected`, 400, false);
    }
    if (current.authMode === 'native-subscription') {
      if (input.credentialRef !== null) {
        throw new HarnessError('INVALID_INPUT', 'a native subscription connection never references a stored credential', 400, false);
      }
    } else {
      const provider = input.credentialRef === null ? undefined : this.credentials.getCredentialProvider(principalId, input.credentialRef);
      if (provider === undefined) throw new HarnessError('INVALID_INPUT', 'the referenced model credential was not found', 400, false);
      if (provider !== current.provider) {
        throw new HarnessError('INVALID_INPUT', 'the referenced model credential belongs to a different provider', 400, false);
      }
    }
    return this.inTransaction(() => {
      const next = this.write(principalId, current, {
        ...current,
        credentialRef: current.authMode === 'native-subscription' ? null : input.credentialRef as AccountConnection['credentialRef'],
        status: current.authMode === 'native-subscription' ? 'auth_required' : 'active',
        grantRevision: current.grantRevision + 1,
        lastVerifiedAt: null,
        updatedAt: this.now()
      });
      this.recordAudit(principalId, 'runtime_account.reconnected', next, {});
      return next;
    });
  }

  /** Revokes for every later run at once by bumping the grant revision admission re-checks. */
  revoke(principalId: string, connectionId: string, expectedGrantRevision: number): AccountConnection {
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    if (current.status === 'revoked') return current;
    const next = this.write(principalId, current, {
      ...current,
      status: 'revoked',
      grantRevision: current.grantRevision + 1,
      updatedAt: this.now()
    });
    if (next.ownership.kind === 'organization') this.recordNarrowingAudit(principalId, 'runtime_account.organization_revoked', next, {});
    return next;
  }

  /** Deletes an owned connection together with every grant on it. */
  delete(principalId: string, connectionId: string, expectedGrantRevision: number): AccountConnection {
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    const deleted = this.inTransaction(() => {
      const result = this.database.prepare('DELETE FROM runtime_account_connections WHERE principal_id = ? AND connection_id = ? AND record_json = ?')
        .run(principalId, connectionId, JSON.stringify(current));
      if (Number(result.changes) !== 1) {
        throw new HarnessError('CONFLICT', 'runtime account connection changed concurrently', 409, true);
      }
      this.database.prepare('DELETE FROM runtime_account_grants WHERE connection_id = ?').run(current.connectionId);
      return current;
    });
    if (deleted.ownership.kind === 'organization') this.recordNarrowingAudit(principalId, 'runtime_account.organization_deleted', deleted, {});
    return deleted;
  }

  private assertRevision(current: AccountConnection, expected: number): void {
    if (current.grantRevision !== expected) {
      throw new HarnessError('CONFLICT', `runtime account connection is at grant revision ${current.grantRevision} but the change expected ${expected}`, 409, false);
    }
  }

  private write(principalId: string, current: AccountConnection, next: AccountConnection): AccountConnection {
    const record = AccountConnectionSchema.parse(next);
    const result = this.database.prepare(`UPDATE runtime_account_connections SET record_json = ?, updated_at = ?
      WHERE principal_id = ? AND connection_id = ? AND record_json = ?`)
      .run(JSON.stringify(record), record.updatedAt, principalId, current.connectionId, JSON.stringify(current));
    if (Number(result.changes) !== 1) {
      throw new HarnessError('CONFLICT', 'runtime account connection changed concurrently', 409, true);
    }
    return record;
  }

  /**
   * Narrowing audits that could not be written yet. A non-zero count is the operator's signal that
   * the audit trail is behind; `flushPendingAudits` retries them.
   */
  pendingAuditCount(): number {
    const row = this.database.prepare('SELECT count(*) AS count FROM runtime_account_pending_audits').get() as { count: number };
    return Number(row.count);
  }

  /** Retries pending narrowing audits in order and returns how many are still pending. */
  flushPendingAudits(): number {
    if (!this.audit) return this.pendingAuditCount();
    const rows = this.database.prepare('SELECT id, principal_id, action, subject_id, generation, details_json FROM runtime_account_pending_audits ORDER BY id')
      .all() as Array<{ id: number; principal_id: string; action: string; subject_id: string; generation: number; details_json: string }>;
    for (const row of rows) {
      try {
        this.inTransaction(() => {
          this.audit!.record(this.database, row.principal_id, row.action, row.subject_id, row.generation, JSON.parse(row.details_json) as Record<string, string | number>);
          this.database.prepare('DELETE FROM runtime_account_pending_audits WHERE id = ?').run(row.id);
        });
      } catch {
        break;
      }
    }
    return this.pendingAuditCount();
  }

  /**
   * Audits an access-narrowing change after it committed. A broken audit store must never keep
   * access alive, so this never throws: a failed write is logged with identifiers only and kept
   * as a pending audit record for `flushPendingAudits`.
   */
  private recordNarrowingAudit(principalId: string, action: string, connection: AccountConnection, details: Record<string, string | number>): void {
    if (!this.audit) return;
    try {
      this.inTransaction(() => {
        this.audit!.record(this.database, principalId, action, connection.connectionId, connection.grantRevision, details);
      });
      // The audit trail works again, so older pending records are retried behind this one.
      if (this.pendingAuditCount() > 0) this.flushPendingAudits();
      return;
    } catch {
      this.safeLog({ level: 'error', time: this.now(), msg: 'runtime account audit write failed; kept as pending', action, connectionId: connection.connectionId, grantRevision: connection.grantRevision });
    }
    try {
      this.database.prepare(`INSERT INTO runtime_account_pending_audits (principal_id, action, subject_id, generation, details_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(principalId, action, connection.connectionId, connection.grantRevision, JSON.stringify(details), this.now());
    } catch {
      this.safeLog({ level: 'error', time: this.now(), msg: 'runtime account pending audit could not be stored', action, connectionId: connection.connectionId, grantRevision: connection.grantRevision });
    }
  }

  private safeLog(entry: Record<string, string | number>): void {
    try { this.log(entry); } catch { /* logging never changes the outcome */ }
  }

  /**
   * Audits an access-widening change inside its transaction. A failed audit write fails the change
   * closed: the caller's transaction rolls back, and a redacted entry (identifiers only, never the
   * error text, which could quote a row) is logged.
   */
  private recordAudit(principalId: string, action: string, connection: AccountConnection, details: Record<string, string | number>): void {
    if (!this.audit) return;
    try {
      this.audit.record(this.database, principalId, action, connection.connectionId, connection.grantRevision, details);
    } catch {
      this.safeLog({ level: 'error', time: this.now(), msg: 'runtime account audit write failed', action, connectionId: connection.connectionId, grantRevision: connection.grantRevision });
      throw new HarnessError('UNAVAILABLE', 'the runtime account change could not be audited and was not applied', 503, true);
    }
  }

  private inTransaction<T>(write: () => T): T {
    // Joins a transaction the caller already opened instead of nesting one.
    if (this.database.isTransaction) return write();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

function parseRecord(principalId: string, json: string): AccountConnection | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const parsed = AccountConnectionSchema.safeParse(value);
  if (!parsed.success) return undefined;
  // A personal record must name the row's owner. An organization record is administered by the
  // row's principal and always uses the organization auth mode; a release that predates grants
  // skips it, so a rollback ignores it neutrally.
  const ownership = parsed.data.ownership;
  if (ownership.kind === 'personal' && ownership.principalId !== principalId) return undefined;
  if (ownership.kind === 'organization' && parsed.data.authMode !== 'organization') return undefined;
  return parsed.data;
}

function projectInScope(connection: AccountConnection, projectId: string): boolean {
  return connection.ownership.kind === 'organization'
    && (connection.ownership.projectId === undefined || connection.ownership.projectId === projectId);
}
