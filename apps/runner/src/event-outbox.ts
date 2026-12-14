import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalDashboardPath, ApprovalItemState, ApprovalKind, ApprovalSubjectType, McpEventName } from '@cloud-harness/contracts';
import { emitAgentTerminalNotification, emitAutomationTerminalNotification } from './notifications/notification-emitter.js';

/**
 * Transactional outbox for MCP Events. Emission runs on the same connection and inside the same
 * savepoint as the generation-guarded terminal transition, so a state change and its event commit
 * or roll back together. Payloads carry identifiers, statuses, codes and timestamps only — never
 * command text, output, prompts, or free-form reasons.
 */

const TERMINAL_TASK_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'BLOCKED']);
const MAX_CODE_LENGTH = 100;

let savepointSequence = 0;

/** Runs `action` inside a savepoint, nesting safely inside an open transaction or opening one. */
export function withEventSavepoint<T>(database: DatabaseSync, action: () => T): T {
  savepointSequence = (savepointSequence + 1) % 1_000_000;
  const name = `mcp_event_${savepointSequence}`;
  database.exec(`SAVEPOINT ${name}`);
  try {
    const result = action();
    database.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    // After an error that made SQLite roll back the whole transaction the savepoint is gone; the
    // original error is the one worth reporting, not a "no such savepoint" from the cleanup.
    if (database.isTransaction) {
      database.exec(`ROLLBACK TO ${name}`);
      database.exec(`RELEASE ${name}`);
    }
    throw error;
  }
}

export function isTerminalTaskStatus(status: string | null | undefined): boolean {
  return status !== null && status !== undefined && TERMINAL_TASK_STATUSES.has(status);
}

/** Deterministic, opaque event id: one source transition maps to exactly one id. */
export function eventIdForSource(sourceKey: string): string {
  return `evt_${createHash('sha256').update(sourceKey, 'utf8').digest('hex').slice(0, 32)}`;
}

export function newDeliveryId(): string {
  return `dlv_${randomBytes(16).toString('base64url')}`;
}

const iso = (value: number): string => new Date(value).toISOString();
const boundedCode = (value: string | null): string | null => (value === null ? null : value.slice(0, MAX_CODE_LENGTH));

function matchesArguments(argumentsJson: string, payload: Record<string, unknown>): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return Object.entries(parsed as Record<string, unknown>).every(([key, value]) => payload[key] === value);
}

/**
 * Records one logical event and fans it out to the owner's active, unexpired subscriptions whose
 * filter arguments match. Nothing is written when no subscription matches: events are not replayed
 * to later subscribers, so an outbox row without a recipient would only be retained garbage.
 * Returns true only when this call wrote the event and at least one delivery.
 */
export function recordEvent(
  database: DatabaseSync,
  ownerId: string,
  sourceKey: string,
  name: McpEventName,
  occurredAt: number,
  payload: Record<string, unknown>,
  now: number
): boolean {
  const subscriptions = database.prepare(`SELECT id, arguments_json FROM event_subscriptions
    WHERE owner_id = ? AND name = ? AND state = 'ACTIVE' AND expires_at > ?`)
    .all(ownerId, name, now) as { id: string; arguments_json: string }[];
  const recipients = subscriptions.filter((subscription) => matchesArguments(subscription.arguments_json, payload));
  if (recipients.length === 0) return false;
  const eventId = eventIdForSource(sourceKey);
  const inserted = database.prepare(`INSERT OR IGNORE INTO event_outbox (id, owner_id, source_key, name, occurred_at, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(eventId, ownerId, sourceKey, name, occurredAt, JSON.stringify(payload), now);
  if (Number(inserted.changes) !== 1) return false;
  const insertDelivery = database.prepare(`INSERT OR IGNORE INTO event_deliveries
    (id, event_id, subscription_id, status, attempts, next_attempt_at, created_at)
    VALUES (?, ?, ?, 'PENDING', 0, ?, ?)`);
  for (const recipient of recipients) insertDelivery.run(newDeliveryId(), eventId, recipient.id, now, now);
  return true;
}

type TaskEventRow = {
  id: string; workspace_id: string; owner_id: string; status: string;
  exit_code: number | null; error_code: string | null; finished_at: number | null;
};

/** Emits the task terminal event for a task that has just entered a terminal status. */
export function emitTaskTerminalEvent(database: DatabaseSync, taskId: string, now: number): void {
  const row = database.prepare(`SELECT id, workspace_id, owner_id, status, exit_code, error_code, finished_at
    FROM durable_tasks WHERE id = ?`).get(taskId) as TaskEventRow | undefined;
  if (!row || !isTerminalTaskStatus(row.status)) return;
  const occurredAt = row.finished_at ?? now;
  if (row.status === 'SUCCEEDED') {
    recordEvent(database, row.owner_id, `task:${row.id}:terminal`, 'cloudharness.task.completed', occurredAt, {
      workspaceId: row.workspace_id,
      taskId: row.id,
      status: 'SUCCEEDED',
      exitCode: row.exit_code,
      finishedAt: iso(occurredAt)
    }, now);
    return;
  }
  recordEvent(database, row.owner_id, `task:${row.id}:terminal`, 'cloudharness.task.failed', occurredAt, {
    workspaceId: row.workspace_id,
    taskId: row.id,
    status: row.status,
    exitCode: row.exit_code,
    errorCode: boundedCode(row.error_code),
    finishedAt: iso(occurredAt)
  }, now);
}

type AgentEventRow = {
  id: string; workspace_id: string; owner_id: string; parent_agent_id: string | null; status: string;
  outcome_unknown: number; terminal_at: number | null;
};

const FAILED_AGENT_STATUSES = new Set(['FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED']);

/** Emits the agent terminal event for an agent that has just reached a terminal record. */
export function emitAgentTerminalEvent(database: DatabaseSync, ownerId: string, workspaceId: string, agentId: string, now: number): void {
  const row = database.prepare(`SELECT id, workspace_id, owner_id, parent_agent_id, status, outcome_unknown, terminal_at
    FROM agents WHERE owner_id = ? AND workspace_id = ? AND id = ?`).get(ownerId, workspaceId, agentId) as AgentEventRow | undefined;
  if (!row) return;
  const occurredAt = row.terminal_at ?? now;
  // The inbox notification commits with the same savepoint; it is a no-op while notifications are off,
  // and its own failure is swallowed unless SQLite has already rolled back the enclosing transaction.
  emitAgentTerminalNotification(database, {
    ownerId: row.owner_id, agentId: row.id, parentAgentId: row.parent_agent_id, status: row.status, occurredAt
  }, now);
  const base = { workspaceId: row.workspace_id, agentId: row.id, parentAgentId: row.parent_agent_id };
  if (row.status === 'SUCCEEDED') {
    recordEvent(database, row.owner_id, `agent:${row.id}:terminal`, 'cloudharness.agent.settled', occurredAt, {
      ...base, status: 'SUCCEEDED', terminalAt: iso(occurredAt)
    }, now);
    return;
  }
  if (!FAILED_AGENT_STATUSES.has(row.status)) return;
  recordEvent(database, row.owner_id, `agent:${row.id}:terminal`, 'cloudharness.agent.failed', occurredAt, {
    ...base, status: row.status, outcomeUnknown: row.outcome_unknown === 1, terminalAt: iso(occurredAt)
  }, now);
}

type AutomationEventRow = {
  id: string; owner_id: string; rule_id: string; state: string; workspace_id: string | null;
  agent_id: string | null; error_code: string | null; terminal_at: number | null;
};

/** Emits the automation terminal event for a workflow that has just entered a terminal state. */
export function emitAutomationTerminalEvent(database: DatabaseSync, workflowId: string, now: number): void {
  const row = database.prepare(`SELECT id, owner_id, rule_id, state, workspace_id, agent_id, error_code, terminal_at
    FROM automation_workflows WHERE id = ?`).get(workflowId) as AutomationEventRow | undefined;
  if (!row) return;
  const occurredAt = row.terminal_at ?? now;
  emitAutomationTerminalNotification(database, row.id, now);
  const base = { workflowId: row.id, ruleId: row.rule_id, workspaceId: row.workspace_id, agentId: row.agent_id };
  if (row.state === 'COMPLETED') {
    recordEvent(database, row.owner_id, `automation:${row.id}:terminal`, 'cloudharness.automation.completed', occurredAt, {
      ...base, status: 'COMPLETED', terminalAt: iso(occurredAt)
    }, now);
    return;
  }
  if (row.state !== 'FAILED' && row.state !== 'CANCELLED' && row.state !== 'EXPIRED') return;
  recordEvent(database, row.owner_id, `automation:${row.id}:terminal`, 'cloudharness.automation.failed', occurredAt, {
    ...base, status: row.state, errorCode: boundedCode(row.error_code), terminalAt: iso(occurredAt)
  }, now);
}

/** What an approval event says about one item of the approval feed: ids, kind, state and its Dashboard page. */
export type ApprovalEventItem = {
  approvalId: string;
  kind: ApprovalKind;
  subject: { type: ApprovalSubjectType; id: string };
  workspaceId: string | null;
  dashboardUrl: ApprovalDashboardPath;
  state: ApprovalItemState;
};

const outboxReady = new WeakSet<DatabaseSync>();

/** Whether this database carries the MCP Events tables; a store opened without them has nothing to fan out to. */
function hasEventTables(database: DatabaseSync): boolean {
  if (outboxReady.has(database)) return true;
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_subscriptions'").get() !== undefined;
  if (present) outboxReady.add(database);
  return present;
}

/**
 * Emits `cloudharness.approval.requested` (state PENDING) or `cloudharness.approval.decided` for an item of
 * the approval feed. Run it inside the source's own transition, so the event commits with it. The payload is
 * the redacted item subset: no title, summary, digest, command, diff or token. `occurrence` separates
 * repeated requests of one stable id (a connection that breaks again); each transition maps to one event.
 */
export function emitApprovalEvent(database: DatabaseSync, ownerId: string, item: ApprovalEventItem, occurredAt: number, now: number, occurrence?: string): void {
  if (!hasEventTables(database)) return;
  const requested = item.state === 'PENDING';
  const sourceKey = `approval:${item.approvalId}:${requested ? 'requested' : 'decided'}${occurrence === undefined ? '' : `:${occurrence}`}`;
  recordEvent(database, ownerId, sourceKey, requested ? 'cloudharness.approval.requested' : 'cloudharness.approval.decided', occurredAt, {
    approvalId: item.approvalId,
    kind: item.kind,
    subject: { type: item.subject.type, id: item.subject.id },
    workspaceId: item.workspaceId,
    dashboardUrl: item.dashboardUrl,
    state: item.state,
    occurredAt: iso(occurredAt)
  }, now);
}
