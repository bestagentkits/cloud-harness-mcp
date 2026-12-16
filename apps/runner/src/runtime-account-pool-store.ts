import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AccountPoolSchema,
  HarnessError,
  type AccountBillingClass,
  type AccountPool,
  type AccountPoolId,
  type AccountPoolSelection
} from '@cloud-harness/contracts';
import type { RuntimeAccountConnectionStore } from './runtime-account-connection-store.js';

/**
 * Account pools (ADR 0016 section 3). A pool is owner-scoped metadata: an allowlist of the owner's
 * own connections, an ordered preference, an optional strict pin, compatibility constraints and a
 * generation every change bumps. It holds no secret and selects nothing by itself; admission (a
 * later phase) reads it and re-checks every connection. Model profiles are not bound to pools yet.
 */
export function initializeRuntimeAccountPoolSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_account_pools (
      pool_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      record_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runtime_account_pools_principal_idx ON runtime_account_pools(principal_id);
  `);
}

export interface RuntimeAccountPoolInput {
  displayLabel: string;
  allowlist: string[];
  preference: string[];
  strictPin: string | null;
  selection: AccountPoolSelection;
  constraints: AccountPool['constraints'];
  billingClass: AccountBillingClass;
  budgetRef: string | null;
}

function notFound(): HarnessError {
  // A missing pool and another owner's pool read the same.
  return new HarnessError('NOT_FOUND', 'runtime account pool was not found', 404, false);
}

function newPoolId(): AccountPoolId {
  return `pool_${randomBytes(18).toString('base64url')}` as AccountPoolId;
}

export class RuntimeAccountPoolStore {
  constructor(
    private readonly database: DatabaseSync,
    private readonly connections: Pick<RuntimeAccountConnectionStore, 'find'>,
    private readonly now: () => number = Date.now
  ) {
    initializeRuntimeAccountPoolSchema(database);
  }

  create(principalId: string, input: RuntimeAccountPoolInput): AccountPool {
    const stamp = this.now();
    const pool = this.validate(principalId, { ...input, poolId: newPoolId(), generation: 1, createdAt: stamp, updatedAt: stamp });
    this.database.prepare('INSERT INTO runtime_account_pools (pool_id, principal_id, record_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(pool.poolId, principalId, JSON.stringify(pool), stamp);
    return pool;
  }

  find(principalId: string, poolId: string): AccountPool | undefined {
    const row = this.database.prepare('SELECT record_json FROM runtime_account_pools WHERE principal_id = ? AND pool_id = ?')
      .get(principalId, poolId) as { record_json: string } | undefined;
    return row ? parsePool(principalId, row.record_json) : undefined;
  }

  get(principalId: string, poolId: string): AccountPool {
    const pool = this.find(principalId, poolId);
    if (!pool) throw notFound();
    return pool;
  }

  /** The owner's pools this release understands; a row it cannot parse is skipped, never rewritten. */
  list(principalId: string): AccountPool[] {
    const rows = this.database.prepare('SELECT record_json FROM runtime_account_pools WHERE principal_id = ? ORDER BY pool_id')
      .all(principalId) as { record_json: string }[];
    return rows.flatMap((row) => {
      const pool = parsePool(principalId, row.record_json);
      return pool ? [pool] : [];
    });
  }

  /** Replaces a pool's settings at the expected generation and bumps it, so admission re-checks. */
  update(principalId: string, poolId: string, expectedGeneration: number, input: RuntimeAccountPoolInput): AccountPool {
    const current = this.atGeneration(principalId, poolId, expectedGeneration);
    const next = this.validate(principalId, {
      ...input, poolId: current.poolId, generation: current.generation + 1, createdAt: current.createdAt, updatedAt: this.now()
    });
    const result = this.database.prepare(`UPDATE runtime_account_pools SET record_json = ?, updated_at = ?
      WHERE principal_id = ? AND pool_id = ? AND record_json = ?`)
      .run(JSON.stringify(next), next.updatedAt, principalId, current.poolId, JSON.stringify(current));
    if (Number(result.changes) !== 1) throw new HarnessError('CONFLICT', 'runtime account pool changed concurrently', 409, true);
    return next;
  }

  delete(principalId: string, poolId: string, expectedGeneration: number): AccountPool {
    const current = this.atGeneration(principalId, poolId, expectedGeneration);
    const result = this.database.prepare('DELETE FROM runtime_account_pools WHERE principal_id = ? AND pool_id = ? AND record_json = ?')
      .run(principalId, current.poolId, JSON.stringify(current));
    if (Number(result.changes) !== 1) throw new HarnessError('CONFLICT', 'runtime account pool changed concurrently', 409, true);
    return current;
  }

  private atGeneration(principalId: string, poolId: string, expected: number): AccountPool {
    const current = this.get(principalId, poolId);
    if (current.generation !== expected) {
      throw new HarnessError('CONFLICT', `runtime account pool is at generation ${current.generation} but the change expected ${expected}`, 409, false);
    }
    return current;
  }

  /**
   * Only the owner's own connections may be pooled. Another principal's connection, including one
   * the owner merely holds a grant on, reads as unknown, so the refusal reveals nothing about it.
   * Pools never gather personal subscriptions of several members (ADR 0016 section 2).
   */
  private validate(principalId: string, candidate: Record<string, unknown> & RuntimeAccountPoolInput): AccountPool {
    const parsed = AccountPoolSchema.safeParse({ ...candidate, ownership: { kind: 'personal', principalId } });
    if (!parsed.success) {
      throw new HarnessError('INVALID_INPUT', `invalid runtime account pool: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`, 400, false);
    }
    for (const connectionId of parsed.data.allowlist) {
      if (!this.connections.find(principalId, connectionId)) {
        throw new HarnessError('INVALID_INPUT', 'a pool may list only the owner\'s own runtime account connections', 400, false);
      }
    }
    return parsed.data;
  }
}

function parsePool(principalId: string, json: string): AccountPool | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  const parsed = AccountPoolSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const ownership = parsed.data.ownership;
  return ownership.kind === 'personal' && ownership.principalId === principalId ? parsed.data : undefined;
}
