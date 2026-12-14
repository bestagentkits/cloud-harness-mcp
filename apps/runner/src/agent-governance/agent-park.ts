import type { DatabaseSync } from 'node:sqlite';

/**
 * Agents parked on an owner approval. A preset agent whose tool call the gate held for approval stops: its
 * model lease is revoked, its container removed and its session sealed, while its workspace stays. The
 * agent row itself ends CANCELLED (the lifecycle never stores a waiting status); this record is what its
 * status is projected from (WAITING_FOR_HUMAN, then CONTINUED or FAILED) and what the resume reads.
 *
 * PARKED: waiting for the decision. RESUMING: approved, its continuation is being spawned (the spawn is
 * idempotent by approval, so a restart retries it safely). CONTINUED: the continuation took over.
 * FAILED: denied, expired or stale. CANCELLED: the owner cancelled the parked agent.
 */
export type AgentParkState = 'PARKED' | 'RESUMING' | 'CONTINUED' | 'FAILED' | 'CANCELLED';
export type AgentParkErrorCode = 'APPROVAL_DENIED' | 'APPROVAL_EXPIRED' | 'APPROVAL_STALE';

export type AgentParkRecord = {
  agentId: string;
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  rootAgentId: string;
  approvalId: string;
  state: AgentParkState;
  continuedBy: string | null;
  errorCode: AgentParkErrorCode | null;
  /** The agent's time budget left when it parked; its continuation gets no more. */
  remainingTtlMs: number;
  /** The approval's deadline: the workspace is kept alive for a parked agent until then. */
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
};

type ParkRow = {
  agent_id: string; owner_id: string; workspace_id: string; workspace_generation: number; root_agent_id: string; approval_id: string;
  state: AgentParkState; continued_by: string | null; error_code: AgentParkErrorCode | null; remaining_ttl_ms: number; expires_at: number;
  created_at: number; updated_at: number;
};

const recordOf = (row: ParkRow): AgentParkRecord => ({
  agentId: row.agent_id, ownerId: row.owner_id, workspaceId: row.workspace_id, workspaceGeneration: row.workspace_generation,
  rootAgentId: row.root_agent_id, approvalId: row.approval_id, state: row.state, continuedBy: row.continued_by, errorCode: row.error_code,
  remainingTtlMs: row.remaining_ttl_ms, expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at
});

export function initializeAgentParkSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_parks (
      agent_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      workspace_generation INTEGER NOT NULL,
      root_agent_id TEXT NOT NULL,
      approval_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('PARKED', 'RESUMING', 'CONTINUED', 'FAILED', 'CANCELLED')),
      continued_by TEXT,
      error_code TEXT CHECK(error_code IS NULL OR error_code IN ('APPROVAL_DENIED', 'APPROVAL_EXPIRED', 'APPROVAL_STALE')),
      remaining_ttl_ms INTEGER NOT NULL CHECK(remaining_ttl_ms >= 0),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_parks_workspace ON agent_parks(owner_id, workspace_id, state);
    CREATE INDEX IF NOT EXISTS agent_parks_open ON agent_parks(state, updated_at) WHERE state IN ('PARKED', 'RESUMING');
  `);
}

/** Park records with compare-and-set transitions: each names the states it leaves, so a duplicate decision changes nothing. */
export class AgentParkStore {
  constructor(private readonly database: DatabaseSync) {
    initializeAgentParkSchema(database);
  }

  park(input: Omit<AgentParkRecord, 'state' | 'continuedBy' | 'errorCode' | 'createdAt' | 'updatedAt'>, now: number): AgentParkRecord {
    this.database.prepare(`INSERT INTO agent_parks (agent_id, owner_id, workspace_id, workspace_generation, root_agent_id, approval_id, state,
      remaining_ttl_ms, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'PARKED', ?, ?, ?, ?)`).run(
      input.agentId, input.ownerId, input.workspaceId, input.workspaceGeneration, input.rootAgentId, input.approvalId,
      Math.max(0, Math.floor(input.remainingTtlMs)), input.expiresAt, now, now
    );
    return this.get(input.agentId)!;
  }

  get(agentId: string): AgentParkRecord | undefined {
    const row = this.database.prepare('SELECT * FROM agent_parks WHERE agent_id = ?').get(agentId) as ParkRow | undefined;
    return row ? recordOf(row) : undefined;
  }

  byApproval(approvalId: string): AgentParkRecord | undefined {
    const row = this.database.prepare('SELECT * FROM agent_parks WHERE approval_id = ?').get(approvalId) as ParkRow | undefined;
    return row ? recordOf(row) : undefined;
  }

  /** Parks still waiting for a decision or a continuation, oldest first. */
  open(limit: number): AgentParkRecord[] {
    const rows = this.database.prepare(`SELECT * FROM agent_parks WHERE state IN ('PARKED', 'RESUMING') ORDER BY updated_at, agent_id LIMIT ?`)
      .all(limit) as ParkRow[];
    return rows.map(recordOf);
  }

  /** Parks of one workspace still waiting for a decision or a continuation. */
  openInWorkspace(ownerId: string, workspaceId: string): AgentParkRecord[] {
    const rows = this.database.prepare(`SELECT * FROM agent_parks WHERE owner_id = ? AND workspace_id = ? AND state IN ('PARKED', 'RESUMING')
      ORDER BY created_at, agent_id`).all(ownerId, workspaceId) as ParkRow[];
    return rows.map(recordOf);
  }

  /** Whether a parked agent of the workspace still waits on an approval that has not passed its deadline. */
  hasOpen(ownerId: string, workspaceId: string, now: number): boolean {
    return this.database.prepare(`SELECT 1 FROM agent_parks WHERE owner_id = ? AND workspace_id = ? AND state IN ('PARKED', 'RESUMING')
      AND expires_at > ? LIMIT 1`).get(ownerId, workspaceId, now) !== undefined;
  }

  /** PARKED to RESUMING: the approve claims the continuation once. */
  claimResume(agentId: string, now: number): boolean {
    return this.transition(agentId, ['PARKED'], 'RESUMING', now);
  }

  /** RESUMING to CONTINUED with the continuation's id. */
  continued(agentId: string, continuedBy: string, now: number): boolean {
    const result = this.database.prepare(`UPDATE agent_parks SET state = 'CONTINUED', continued_by = ?, updated_at = ?
      WHERE agent_id = ? AND state = 'RESUMING'`).run(continuedBy, now, agentId);
    return Number(result.changes) === 1;
  }

  fail(agentId: string, code: AgentParkErrorCode, now: number): boolean {
    const result = this.database.prepare(`UPDATE agent_parks SET state = 'FAILED', error_code = ?, updated_at = ?
      WHERE agent_id = ? AND state IN ('PARKED', 'RESUMING')`).run(code, now, agentId);
    return Number(result.changes) === 1;
  }

  cancel(agentId: string, now: number): boolean {
    return this.transition(agentId, ['PARKED', 'RESUMING'], 'CANCELLED', now);
  }

  /** Removes the settled park records of a closed workspace; its agents are compacted with it. */
  deleteSettledInWorkspace(ownerId: string, workspaceId: string): number {
    return Number(this.database.prepare(`DELETE FROM agent_parks WHERE owner_id = ? AND workspace_id = ? AND state IN ('CONTINUED', 'FAILED', 'CANCELLED')`)
      .run(ownerId, workspaceId).changes);
  }

  private transition(agentId: string, from: readonly AgentParkState[], to: AgentParkState, now: number): boolean {
    const result = this.database.prepare(`UPDATE agent_parks SET state = ?, updated_at = ? WHERE agent_id = ? AND state IN (${from.map(() => '?').join(', ')})`)
      .run(to, now, agentId, ...from);
    return Number(result.changes) === 1;
  }
}
