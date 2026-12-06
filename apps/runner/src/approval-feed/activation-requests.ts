import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { emitApprovalEvent, type ApprovalEventItem } from '../event-outbox.js';

/**
 * Records that an MCP client asked the owner to enable something it was only allowed to save DISABLED: a
 * model profile, an automation rule or a task recipe. The marker is written in the same transaction as the
 * disabled save, so a refused change (OWNER_APPROVAL_REQUIRED) leaves none. The subject itself stays the
 * source of truth: the request is open while the subject still exists and is still disabled, and it is
 * resolved when the owner enables it on its settings page or it is deleted.
 */

export const ACTIVATION_SUBJECT_TYPES = ['model_profile', 'automation_rule', 'task_recipe'] as const;
export type ActivationSubjectType = (typeof ACTIVATION_SUBJECT_TYPES)[number];

export type ActivationRequestRecord = {
  requestId: string;
  principalId: string;
  subjectType: ActivationSubjectType;
  subjectId: string;
  subjectName: string;
  createdAt: number;
  resolvedAt: number | null;
};

type ActivationRow = {
  request_id: string; principal_id: string; subject_type: ActivationSubjectType; subject_id: string; subject_name: string;
  created_at: number; resolved_at: number | null;
};

const initialized = new WeakSet<DatabaseSync>();

export function initializeActivationRequestSchema(database: DatabaseSync): void {
  if (initialized.has(database)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS owner_activation_requests (
      request_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      subject_type TEXT NOT NULL CHECK(subject_type IN ('model_profile', 'automation_rule', 'task_recipe')),
      subject_id TEXT NOT NULL,
      subject_name TEXT NOT NULL,
      requested_via TEXT NOT NULL CHECK(requested_via IN ('mcp')),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS owner_activation_requests_principal ON owner_activation_requests(principal_id, resolved_at, created_at);
    CREATE INDEX IF NOT EXISTS owner_activation_requests_subject ON owner_activation_requests(principal_id, subject_type, subject_id);
  `);
  initialized.add(database);
}

export const ACTIVATION_DASHBOARD_PATHS = {
  model_profile: '/dashboard/models', automation_rule: '/dashboard/automations', task_recipe: '/dashboard/approvals'
} as const;

function activationEventItem(record: ActivationRequestRecord): ApprovalEventItem {
  return {
    approvalId: record.requestId, kind: 'activation', subject: { type: record.subjectType, id: record.subjectId }, workspaceId: null,
    dashboardUrl: ACTIVATION_DASHBOARD_PATHS[record.subjectType], state: record.resolvedAt === null ? 'PENDING' : 'RESOLVED'
  };
}

const recordOf = (row: ActivationRow): ActivationRequestRecord => ({
  requestId: row.request_id, principalId: row.principal_id, subjectType: row.subject_type, subjectId: row.subject_id,
  subjectName: row.subject_name, createdAt: row.created_at, resolvedAt: row.resolved_at
});

/**
 * Writes an open activation request for a subject an MCP client just saved DISABLED. Run inside the save's
 * transaction. An open request for the same subject is reused, so a replayed create records one request.
 */
export function recordActivationRequest(
  database: DatabaseSync,
  input: { principalId: string; subjectType: ActivationSubjectType; subjectId: string; subjectName: string },
  now: number
): ActivationRequestRecord {
  initializeActivationRequestSchema(database);
  const open = database.prepare(`SELECT * FROM owner_activation_requests WHERE principal_id = ? AND subject_type = ? AND subject_id = ?
    AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(input.principalId, input.subjectType, input.subjectId) as ActivationRow | undefined;
  if (open) return recordOf(open);
  const requestId = `oar_${randomBytes(16).toString('hex')}`;
  database.prepare(`INSERT INTO owner_activation_requests (request_id, principal_id, subject_type, subject_id, subject_name, requested_via, created_at)
    VALUES (?, ?, ?, ?, ?, 'mcp', ?)`).run(requestId, input.principalId, input.subjectType, input.subjectId, input.subjectName.slice(0, 120), now);
  const created = recordOf(database.prepare('SELECT * FROM owner_activation_requests WHERE request_id = ?').get(requestId) as ActivationRow);
  emitApprovalEvent(database, created.principalId, activationEventItem(created), now, now);
  return created;
}

/** Closes the open requests of a subject the owner enabled or deleted; returns the requests it closed. */
export function resolveActivationRequests(
  database: DatabaseSync,
  input: { principalId: string; subjectType: ActivationSubjectType; subjectId: string },
  now: number
): ActivationRequestRecord[] {
  initializeActivationRequestSchema(database);
  const open = database.prepare(`SELECT * FROM owner_activation_requests WHERE principal_id = ? AND subject_type = ? AND subject_id = ?
    AND resolved_at IS NULL`).all(input.principalId, input.subjectType, input.subjectId) as ActivationRow[];
  const closed: ActivationRequestRecord[] = [];
  for (const row of open) {
    const changed = database.prepare('UPDATE owner_activation_requests SET resolved_at = ? WHERE request_id = ? AND resolved_at IS NULL')
      .run(now, row.request_id);
    if (Number(changed.changes) !== 1) continue;
    const resolved = { ...recordOf(row), resolvedAt: now };
    emitApprovalEvent(database, resolved.principalId, activationEventItem(resolved), now, now);
    closed.push(resolved);
  }
  return closed;
}

/** Whether a requested subject still waits for the owner: `disabled`, or it was enabled or deleted. */
export type ActivationSubjectState = 'disabled' | 'enabled' | 'missing';

function hasTable(database: DatabaseSync, name: string): boolean {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * Reads the current state of a requested subject from its own table, so a subject enabled or deleted on a
 * path that did not close its request still resolves it. A subject of a kind this runner cannot read is
 * reported missing rather than left open forever.
 */
export function activationSubjectState(database: DatabaseSync, principalId: string, type: ActivationSubjectType, id: string): ActivationSubjectState {
  if (type === 'model_profile') {
    if (!hasTable(database, 'agent_model_profiles')) return 'missing';
    const row = database.prepare('SELECT status FROM agent_model_profiles WHERE principal_id = ? AND id = ?').get(principalId, id) as { status: string } | undefined;
    return !row ? 'missing' : row.status === 'DISABLED' ? 'disabled' : 'enabled';
  }
  if (type === 'automation_rule') {
    if (!hasTable(database, 'automation_rules')) return 'missing';
    const row = database.prepare('SELECT enabled FROM automation_rules WHERE owner_id = ? AND id = ?').get(principalId, id) as { enabled: number } | undefined;
    return !row ? 'missing' : row.enabled === 1 ? 'enabled' : 'disabled';
  }
  return 'missing';
}

export class ActivationRequestStore {
  constructor(private readonly database: DatabaseSync) {
    initializeActivationRequestSchema(database);
  }

  get(requestId: string): ActivationRequestRecord | undefined {
    const row = this.database.prepare('SELECT * FROM owner_activation_requests WHERE request_id = ?').get(requestId) as ActivationRow | undefined;
    return row ? recordOf(row) : undefined;
  }

  list(principalId: string, limit: number): ActivationRequestRecord[] {
    const rows = this.database.prepare(`SELECT * FROM owner_activation_requests WHERE principal_id = ?
      ORDER BY CASE WHEN resolved_at IS NULL THEN 0 ELSE 1 END, created_at DESC, request_id LIMIT ?`).all(principalId, limit) as ActivationRow[];
    return rows.map(recordOf);
  }

  /** Lazily closes a request whose subject was enabled or deleted outside an instrumented path. */
  resolve(requestId: string, now: number): boolean {
    const record = this.get(requestId);
    if (!record || record.resolvedAt !== null) return false;
    return resolveActivationRequests(this.database, record, now).some((closed) => closed.requestId === requestId);
  }

  /** Drops resolved requests older than the retention period. */
  purgeResolved(before: number): number {
    return Number(this.database.prepare('DELETE FROM owner_activation_requests WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(before).changes);
  }
}
