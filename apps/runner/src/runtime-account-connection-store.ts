import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AccountConnectionSchema,
  HarnessError,
  type AccountAuthMode,
  type AccountConnection,
  type AccountConnectionId,
  type AccountConnectionStatus,
  type AccountRuntimeKind,
  type ModelProviderKind
} from '@cloud-harness/contracts';

/**
 * Runtime account connections (ADR 0016 section 1). A row holds only the connection's
 * metadata; it has no secret column. An API-key connection references a credential in the
 * existing encrypted model credential store, so this table adds no ciphertext and nothing
 * here needs rekeying.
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
  `);
}

export interface RuntimeAccountConnectInput {
  provider: ModelProviderKind;
  runtimeKinds: AccountRuntimeKind[];
  authMode: AccountAuthMode;
  credentialRef: string | null;
  displayLabel: string;
}

/** What the store needs from the model credential store to accept a reference. */
export interface ModelCredentialLookup {
  getCredentialProvider(principalId: string, credentialId: string): ModelProviderKind | undefined;
}

function notFound(): HarnessError {
  // A missing row and another owner's row read the same, so the error reveals nothing.
  return new HarnessError('NOT_FOUND', 'runtime account connection was not found', 404, false);
}

function newConnectionId(): AccountConnectionId {
  return `acct_${randomBytes(18).toString('base64url')}` as AccountConnectionId;
}

export class RuntimeAccountConnectionStore {
  constructor(
    private readonly database: DatabaseSync,
    private readonly credentials: ModelCredentialLookup,
    private readonly now: () => number = Date.now
  ) {
    initializeRuntimeAccountConnectionSchema(database);
  }

  /**
   * Creates a personal connection. Organization ownership and the organization auth mode
   * need member grants, which do not exist yet, so both are refused rather than half-built.
   * A native subscription starts `auth_required`: only a provider result can make it active.
   */
  connect(principalId: string, input: RuntimeAccountConnectInput): AccountConnection {
    if (input.authMode === 'organization') {
      throw new HarnessError('NOT_SUPPORTED', 'organization runtime credentials are not supported yet', 400, false);
    }
    if (input.authMode === 'api-key') {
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
      ownership: { kind: 'personal', principalId },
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
    this.database.prepare(`INSERT INTO runtime_account_connections (connection_id, principal_id, record_json, updated_at)
      VALUES (?, ?, ?, ?)`).run(parsed.data.connectionId, principalId, JSON.stringify(parsed.data), stamp);
    return parsed.data;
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

  /** Revokes for every later run at once by bumping the grant revision admission re-checks. */
  revoke(principalId: string, connectionId: string, expectedGrantRevision: number): AccountConnection {
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    if (current.status === 'revoked') return current;
    return this.write(principalId, current, {
      ...current,
      status: 'revoked',
      grantRevision: current.grantRevision + 1,
      updatedAt: this.now()
    });
  }

  delete(principalId: string, connectionId: string, expectedGrantRevision: number): AccountConnection {
    const current = this.getAtRevision(principalId, connectionId, expectedGrantRevision);
    const result = this.database.prepare('DELETE FROM runtime_account_connections WHERE principal_id = ? AND connection_id = ? AND record_json = ?')
      .run(principalId, connectionId, JSON.stringify(current));
    if (Number(result.changes) !== 1) {
      throw new HarnessError('CONFLICT', 'runtime account connection changed concurrently', 409, true);
    }
    return current;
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
  // The ownership inside the record must agree with the row's owner column.
  const ownership = parsed.data.ownership;
  if (ownership.kind !== 'personal' || ownership.principalId !== principalId) return undefined;
  return parsed.data;
}
