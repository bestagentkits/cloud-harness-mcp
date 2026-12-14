import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AGENT_MISSION_LIMITS,
  AgentDefinitionOfDoneSchema,
  AgentIdSchema,
  AgentVerificationSchema,
  HarnessError,
  type AgentDefinitionOfDone,
  type AgentIsolation,
  type AgentMissionBudget,
  type AgentMissionState,
  type AgentMissionSummary,
  type AgentVerification,
  type AgentVerificationCode,
  type AgentVerificationState,
  type AgentWorktree
} from '@cloud-harness/contracts';

/**
 * The shared budget pool of a mission (a root agent spawned with `agent_spawn.mission`), the worktree
 * of each isolated member, and the runner-side verifications of the mission. Additive tables with no
 * foreign keys, so an older release ignores them and a code-only rollback needs no data change.
 *
 * Reservation runs inside the agent spawn transaction (`AgentStateRepository.reserveSpawn`'s `admit`),
 * so two concurrent spawns can never both take the pool's last budget. Settlement is a guarded
 * RESERVED -> SETTLED update, so a cleanup retry and the reaper sweep can both run it safely.
 */
export function initializeAgentMissionSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_missions (
      root_agent_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('OPEN', 'CLOSED', 'CANCELLED')),
      max_cost_micros INTEGER NOT NULL CHECK(max_cost_micros >= 0),
      max_input_tokens INTEGER NOT NULL CHECK(max_input_tokens > 0),
      max_output_tokens INTEGER NOT NULL CHECK(max_output_tokens > 0),
      max_duration_seconds INTEGER NOT NULL CHECK(max_duration_seconds > 0),
      max_concurrent_children INTEGER NOT NULL CHECK(max_concurrent_children > 0),
      deadline_at INTEGER NOT NULL,
      definition_of_done_json TEXT,
      remediation_attempts INTEGER NOT NULL DEFAULT 0 CHECK(remediation_attempts >= 0),
      created_at INTEGER NOT NULL,
      closed_at INTEGER,
      worktrees_swept_at INTEGER,
      worktrees_removed INTEGER NOT NULL DEFAULT 0 CHECK(worktrees_removed >= 0)
    );
    CREATE INDEX IF NOT EXISTS agent_missions_open_deadline ON agent_missions(state, deadline_at);
    CREATE TABLE IF NOT EXISTS agent_mission_members (
      agent_id TEXT PRIMARY KEY,
      root_agent_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      is_root INTEGER NOT NULL CHECK(is_root IN (0, 1)),
      state TEXT NOT NULL CHECK(state IN ('RESERVED', 'SETTLED')),
      reserved_cost_micros INTEGER NOT NULL CHECK(reserved_cost_micros >= 0),
      reserved_input_tokens INTEGER NOT NULL CHECK(reserved_input_tokens >= 0),
      reserved_output_tokens INTEGER NOT NULL CHECK(reserved_output_tokens >= 0),
      settled_cost_micros INTEGER NOT NULL DEFAULT 0 CHECK(settled_cost_micros >= 0),
      settled_input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(settled_input_tokens >= 0),
      settled_output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(settled_output_tokens >= 0),
      isolation TEXT NOT NULL CHECK(isolation IN ('shared', 'worktree')),
      worktree_name TEXT,
      worktree_state TEXT CHECK(worktree_state IS NULL OR worktree_state IN ('PENDING', 'READY', 'FAILED')),
      worktree_base TEXT,
      created_at INTEGER NOT NULL,
      settled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS agent_mission_members_root ON agent_mission_members(root_agent_id, created_at, agent_id);
    CREATE INDEX IF NOT EXISTS agent_mission_members_reserved ON agent_mission_members(state, root_agent_id);
    CREATE TABLE IF NOT EXISTS agent_verifications (
      verification_id TEXT PRIMARY KEY,
      root_agent_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('RUNNING', 'PASSED', 'FAILED', 'CONFLICT', 'BLOCKED')),
      code TEXT,
      attempt INTEGER NOT NULL CHECK(attempt > 0),
      evidence_json TEXT NOT NULL,
      remediation_agent_id TEXT,
      stale INTEGER NOT NULL DEFAULT 0 CHECK(stale IN (0, 1)),
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      UNIQUE(root_agent_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS agent_verifications_root ON agent_verifications(root_agent_id, started_at DESC, verification_id DESC);
  `);
}

type MissionRow = {
  root_agent_id: string; owner_id: string; workspace_id: string; state: AgentMissionState;
  max_cost_micros: number; max_input_tokens: number; max_output_tokens: number; max_duration_seconds: number;
  max_concurrent_children: number; deadline_at: number; definition_of_done_json: string | null;
  remediation_attempts: number; created_at: number; closed_at: number | null;
  worktrees_swept_at: number | null; worktrees_removed: number;
};
type MemberRow = {
  agent_id: string; root_agent_id: string; owner_id: string; workspace_id: string; is_root: number; state: 'RESERVED' | 'SETTLED';
  reserved_cost_micros: number; reserved_input_tokens: number; reserved_output_tokens: number;
  settled_cost_micros: number; settled_input_tokens: number; settled_output_tokens: number;
  isolation: AgentIsolation; worktree_name: string | null; worktree_state: AgentWorktree['state'] | null; worktree_base: string | null;
  created_at: number; settled_at: number | null;
};
type VerificationRow = {
  verification_id: string; root_agent_id: string; owner_id: string; workspace_id: string; idempotency_key: string; payload_hash: string;
  state: AgentVerificationState; code: AgentVerificationCode | null; attempt: number; evidence_json: string;
  remediation_agent_id: string | null; stale: number; started_at: number; finished_at: number | null;
};

export type AgentMission = {
  rootAgentId: string;
  ownerId: string;
  workspaceId: string;
  state: AgentMissionState;
  budget: AgentMissionBudget;
  deadlineAt: number;
  definitionOfDone: AgentDefinitionOfDone | null;
  remediationAttempts: number;
  /** How many member worktrees the close sweep removed; a mission with any removed cannot be verified again. */
  worktreesRemoved: number;
};

export type AgentMissionMember = {
  agentId: string;
  rootAgentId: string;
  isRoot: boolean;
  state: 'RESERVED' | 'SETTLED';
  isolation: AgentIsolation;
  worktree: AgentWorktree | null;
  createdAt: number;
};

/** What a member asks of the pool: its whole caps, reserved until it settles. */
export type AgentMissionReservation = { costMicros: number; inputTokens: number; outputTokens: number };

/** The evidence a verification records beyond its state and code. */
export type AgentVerificationEvidence = Pick<AgentVerification, 'baseSha' | 'headSha' | 'reconciled' | 'conflicts' | 'recipes' | 'pathFindings'>;

const EMPTY_EVIDENCE: AgentVerificationEvidence = { baseSha: null, headSha: null, reconciled: [], conflicts: [], recipes: [], pathFindings: [] };

/** The worktree name and branch of a mission member: deterministic, so a restart recreates the same one. */
export function missionWorktreeName(rootAgentId: string, agentId: string): string {
  const part = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12);
  return `mission-${part(rootAgentId)}-${part(agentId)}`;
}

export class AgentMissionStore {
  constructor(private readonly database: DatabaseSync) {
    initializeAgentMissionSchema(database);
  }

  /**
   * Opens a mission for a root agent and reserves the root's own caps from it. Runs inside the spawn
   * transaction; throws to refuse the spawn.
   */
  openMission(input: {
    rootAgentId: string; ownerId: string; workspaceId: string; budget: AgentMissionBudget;
    definitionOfDone: AgentDefinitionOfDone | undefined; reservation: AgentMissionReservation; now: number;
  }): void {
    this.database.prepare(`INSERT INTO agent_missions
      (root_agent_id, owner_id, workspace_id, state, max_cost_micros, max_input_tokens, max_output_tokens,
       max_duration_seconds, max_concurrent_children, deadline_at, definition_of_done_json, created_at)
      VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.rootAgentId, input.ownerId, input.workspaceId, input.budget.maxCostMicros, input.budget.maxInputTokens,
        input.budget.maxOutputTokens, input.budget.maxDurationSeconds, input.budget.maxConcurrentChildren,
        input.now + input.budget.maxDurationSeconds * 1_000,
        input.definitionOfDone ? JSON.stringify(input.definitionOfDone) : null, input.now
      );
    this.reserveMember({
      rootAgentId: input.rootAgentId, agentId: input.rootAgentId, ownerId: input.ownerId, workspaceId: input.workspaceId,
      isRoot: true, isolation: 'shared', reservation: input.reservation, now: input.now
    });
  }

  /**
   * Reserves a member's caps from its mission's pool. Must run inside the spawn transaction, so the
   * remaining-budget, concurrency, and deadline checks and the insert are one atomic step.
   */
  reserveMember(input: {
    rootAgentId: string; agentId: string; ownerId: string; workspaceId: string; isRoot: boolean;
    isolation: AgentIsolation; reservation: AgentMissionReservation; now: number;
    /** The commit a worktree member's branch starts from; the checkout head when omitted. */
    worktreeBase?: string;
  }): void {
    const mission = this.missionRow(input.rootAgentId);
    if (!mission || mission.owner_id !== input.ownerId || mission.workspace_id !== input.workspaceId) {
      throw new HarnessError('NOT_FOUND', 'mission was not found in this workspace', 404, false);
    }
    if (mission.state !== 'OPEN') throw new HarnessError('CONFLICT', 'the mission is closed; no further agent may join it', 409, false);
    if (mission.deadline_at <= input.now) throw new HarnessError('LIMIT_EXCEEDED', 'the mission deadline has passed', 429, false);
    const totals = this.totals(input.rootAgentId);
    // The verifier reconciles at most this many members, so no mission may grow past it.
    if (totals.members >= AGENT_MISSION_LIMITS.maxReconciledMembers) {
      throw new HarnessError('LIMIT_EXCEEDED', `a mission holds at most ${AGENT_MISSION_LIMITS.maxReconciledMembers} agents`, 429, false);
    }
    if (!input.isRoot && totals.activeChildren >= mission.max_concurrent_children) {
      throw new HarnessError('LIMIT_EXCEEDED', 'the mission concurrent child limit is reached', 429, true);
    }
    const committed = {
      costMicros: totals.reserved.costMicros + totals.settled.costMicros,
      inputTokens: totals.reserved.inputTokens + totals.settled.inputTokens,
      outputTokens: totals.reserved.outputTokens + totals.settled.outputTokens
    };
    if (committed.costMicros + input.reservation.costMicros > mission.max_cost_micros
      || committed.inputTokens + input.reservation.inputTokens > mission.max_input_tokens
      || committed.outputTokens + input.reservation.outputTokens > mission.max_output_tokens) {
      throw new HarnessError('LIMIT_EXCEEDED', 'the agent budget exceeds what remains in the mission pool', 429, false);
    }
    this.database.prepare(`INSERT INTO agent_mission_members
      (agent_id, root_agent_id, owner_id, workspace_id, is_root, state, reserved_cost_micros, reserved_input_tokens,
       reserved_output_tokens, isolation, worktree_name, worktree_state, worktree_base, created_at)
      VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.agentId, input.rootAgentId, input.ownerId, input.workspaceId, input.isRoot ? 1 : 0,
        input.reservation.costMicros, input.reservation.inputTokens, input.reservation.outputTokens, input.isolation,
        input.isolation === 'worktree' ? missionWorktreeName(input.rootAgentId, input.agentId) : null,
        input.isolation === 'worktree' ? 'PENDING' : null,
        input.isolation === 'worktree' ? input.worktreeBase ?? null : null, input.now
      );
    // A verification that started before this member joined no longer covers the mission.
    if (!input.isRoot) {
      this.database.prepare('UPDATE agent_verifications SET stale=1 WHERE root_agent_id=? AND stale=0').run(input.rootAgentId);
    }
  }

  /**
   * Settles a finished member: releases its reservation and charges what it used, never more than it
   * reserved. Returns false when it was already settled, so repeated calls charge once.
   */
  settleMember(agentId: string, used: AgentMissionReservation, now: number): boolean {
    const result = this.database.prepare(`UPDATE agent_mission_members SET state='SETTLED',
        settled_cost_micros=MIN(reserved_cost_micros, ?), settled_input_tokens=MIN(reserved_input_tokens, ?),
        settled_output_tokens=MIN(reserved_output_tokens, ?), settled_at=?
      WHERE agent_id=? AND state='RESERVED'`)
      .run(Math.max(0, used.costMicros), Math.max(0, used.inputTokens), Math.max(0, used.outputTokens), now, agentId);
    return Number(result.changes) === 1;
  }

  /** Members still holding a reservation whose agent row is terminal or gone: the reaper settles them. */
  unsettledFinishedMembers(limit: number): { agentId: string; ownerId: string; workspaceId: string }[] {
    return (this.database.prepare(`SELECT m.agent_id, m.owner_id, m.workspace_id FROM agent_mission_members m
      LEFT JOIN agents a ON a.id=m.agent_id AND a.owner_id=m.owner_id AND a.workspace_id=m.workspace_id
      WHERE m.state='RESERVED' AND (a.id IS NULL OR a.status IN ('SUCCEEDED','FAILED','CANCELLED','TIMED_OUT','LIMIT_EXCEEDED','INTERRUPTED'))
      ORDER BY m.created_at LIMIT ?`).all(limit) as { agent_id: string; owner_id: string; workspace_id: string }[])
      .map((row) => ({ agentId: row.agent_id, ownerId: row.owner_id, workspaceId: row.workspace_id }));
  }

  member(agentId: string): AgentMissionMember | undefined {
    const row = this.database.prepare('SELECT * FROM agent_mission_members WHERE agent_id=?').get(agentId) as MemberRow | undefined;
    return row ? memberFromRow(row) : undefined;
  }

  members(rootAgentId: string): AgentMissionMember[] {
    return (this.database.prepare('SELECT * FROM agent_mission_members WHERE root_agent_id=? ORDER BY created_at, agent_id')
      .all(rootAgentId) as MemberRow[]).map(memberFromRow);
  }

  mission(rootAgentId: string): AgentMission | undefined {
    const row = this.missionRow(rootAgentId);
    if (!row) return undefined;
    return {
      rootAgentId: row.root_agent_id,
      ownerId: row.owner_id,
      workspaceId: row.workspace_id,
      state: row.state,
      budget: budgetOf(row),
      deadlineAt: row.deadline_at,
      definitionOfDone: row.definition_of_done_json === null ? null : AgentDefinitionOfDoneSchema.parse(JSON.parse(row.definition_of_done_json)),
      remediationAttempts: row.remediation_attempts,
      worktreesRemoved: row.worktrees_removed
    };
  }

  summary(rootAgentId: string): AgentMissionSummary | undefined {
    const mission = this.mission(rootAgentId);
    if (!mission) return undefined;
    const totals = this.totals(rootAgentId);
    const committed = (key: keyof AgentMissionReservation) => totals.reserved[key] + totals.settled[key];
    return {
      rootAgentId: AgentIdSchema.parse(rootAgentId),
      state: mission.state,
      budget: mission.budget,
      reserved: totals.reserved,
      settled: totals.settled,
      remaining: {
        costMicros: Math.max(0, mission.budget.maxCostMicros - committed('costMicros')),
        inputTokens: Math.max(0, mission.budget.maxInputTokens - committed('inputTokens')),
        outputTokens: Math.max(0, mission.budget.maxOutputTokens - committed('outputTokens'))
      },
      activeChildren: totals.activeChildren,
      members: totals.members,
      deadlineAt: new Date(mission.deadlineAt).toISOString(),
      definitionOfDone: mission.definitionOfDone
    };
  }

  /** Ends a mission: no member may join it afterwards. Only an OPEN mission changes. */
  closeMission(rootAgentId: string, state: 'CLOSED' | 'CANCELLED', now: number): boolean {
    const result = this.database.prepare(`UPDATE agent_missions SET state=?, closed_at=? WHERE root_agent_id=? AND state='OPEN'`)
      .run(state, now, rootAgentId);
    return Number(result.changes) === 1;
  }

  /** Open missions whose deadline has passed. */
  expiredMissions(now: number, limit = 100): AgentMission[] {
    return (this.database.prepare(`SELECT root_agent_id FROM agent_missions WHERE state='OPEN' AND deadline_at<=? ORDER BY deadline_at LIMIT ?`)
      .all(now, limit) as { root_agent_id: string }[])
      .map((row) => this.mission(row.root_agent_id))
      .filter((mission): mission is AgentMission => mission !== undefined);
  }

  setWorktree(agentId: string, state: AgentWorktree['state'], baseSha: string | null): void {
    this.database.prepare('UPDATE agent_mission_members SET worktree_state=?, worktree_base=? WHERE agent_id=? AND isolation=\'worktree\'')
      .run(state, baseSha, agentId);
  }

  /**
   * Starts a verification, or replays the one recorded under the same idempotency key. A different
   * payload under a used key is a CONFLICT, as everywhere else.
   */
  beginVerification(input: {
    verificationId: string; rootAgentId: string; ownerId: string; workspaceId: string; idempotencyKey: string;
    payloadHash: string; now: number;
  }): { replayed: boolean; verification: AgentVerification } {
    const existing = this.database.prepare('SELECT * FROM agent_verifications WHERE root_agent_id=? AND idempotency_key=?')
      .get(input.rootAgentId, input.idempotencyKey) as VerificationRow | undefined;
    if (existing) {
      if (existing.payload_hash !== input.payloadHash) {
        throw new HarnessError('CONFLICT', 'verification idempotency key was used with a different payload', 409, false);
      }
      return { replayed: true, verification: verificationFromRow(existing) };
    }
    const running = this.database.prepare(`SELECT verification_id FROM agent_verifications WHERE root_agent_id=? AND state='RUNNING'`)
      .get(input.rootAgentId) as { verification_id: string } | undefined;
    if (running) throw new HarnessError('CONFLICT', 'a verification of this mission is already running', 409, true);
    const attempt = (this.database.prepare('SELECT COUNT(*) AS count FROM agent_verifications WHERE root_agent_id=?')
      .get(input.rootAgentId) as { count: number }).count + 1;
    this.database.prepare(`INSERT INTO agent_verifications
      (verification_id, root_agent_id, owner_id, workspace_id, idempotency_key, payload_hash, state, attempt, evidence_json, started_at)
      VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?)`)
      .run(input.verificationId, input.rootAgentId, input.ownerId, input.workspaceId, input.idempotencyKey, input.payloadHash,
        attempt, JSON.stringify(EMPTY_EVIDENCE), input.now);
    return { replayed: false, verification: this.verification(input.verificationId) as AgentVerification };
  }

  finishVerification(input: {
    verificationId: string; state: Exclude<AgentVerificationState, 'RUNNING'>; code: AgentVerificationCode | null;
    evidence: AgentVerificationEvidence; now: number;
  }): AgentVerification {
    this.database.prepare(`UPDATE agent_verifications SET state=?, code=?, evidence_json=?, finished_at=?
      WHERE verification_id=? AND state='RUNNING'`)
      .run(input.state, input.code, JSON.stringify(input.evidence), input.now, input.verificationId);
    return this.verification(input.verificationId) as AgentVerification;
  }

  /**
   * Counts a remediation child against the mission's attempts and records it on the failed verification.
   * Must run inside the child's spawn transaction, so the attempt and the child commit together; throws
   * to refuse the spawn once the attempts are used up or the verification already has a remediation.
   */
  recordRemediation(verificationId: string, rootAgentId: string, agentId: string): void {
    const mission = this.missionRow(rootAgentId);
    if (!mission || mission.remediation_attempts >= AGENT_MISSION_LIMITS.maxRemediationAttempts) {
      throw new HarnessError('LIMIT_EXCEEDED', 'the mission has used its remediation attempts', 429, false);
    }
    const recorded = this.database.prepare(`UPDATE agent_verifications SET remediation_agent_id=?
      WHERE verification_id=? AND root_agent_id=? AND state='FAILED' AND remediation_agent_id IS NULL`).run(agentId, verificationId, rootAgentId);
    if (Number(recorded.changes) !== 1) throw new HarnessError('CONFLICT', 'the verification is not failed or already has a remediation agent', 409, false);
    this.database.prepare(`UPDATE agent_missions SET remediation_attempts=remediation_attempts+1
      WHERE root_agent_id=? AND remediation_attempts<?`).run(rootAgentId, AGENT_MISSION_LIMITS.maxRemediationAttempts);
  }

  /** Closed missions whose members have all settled and whose worktrees were not yet swept. */
  missionsToSweep(limit = 20): AgentMission[] {
    return (this.database.prepare(`SELECT root_agent_id FROM agent_missions m WHERE m.state<>'OPEN' AND m.worktrees_swept_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM agent_mission_members r WHERE r.root_agent_id=m.root_agent_id AND r.state='RESERVED')
      ORDER BY m.closed_at, m.root_agent_id LIMIT ?`).all(limit) as { root_agent_id: string }[])
      .map((row) => this.mission(row.root_agent_id))
      .filter((mission): mission is AgentMission => mission !== undefined);
  }

  /** Records that a closed mission's worktrees were swept, once; `removed` counts the ones taken away. */
  markWorktreesSwept(rootAgentId: string, removed: number, now: number): void {
    this.database.prepare(`UPDATE agent_missions SET worktrees_swept_at=?, worktrees_removed=?
      WHERE root_agent_id=? AND worktrees_swept_at IS NULL`).run(now, Math.max(0, removed), rootAgentId);
  }

  verification(verificationId: string): AgentVerification | undefined {
    const row = this.database.prepare('SELECT * FROM agent_verifications WHERE verification_id=?').get(verificationId) as VerificationRow | undefined;
    return row ? verificationFromRow(row) : undefined;
  }

  latestVerification(rootAgentId: string): AgentVerification | null {
    const row = this.database.prepare(`SELECT * FROM agent_verifications WHERE root_agent_id=?
      ORDER BY started_at DESC, attempt DESC LIMIT 1`).get(rootAgentId) as VerificationRow | undefined;
    return row ? verificationFromRow(row) : null;
  }

  /** A verification the previous runner left RUNNING never finished, so it is recorded as blocked. */
  failInterruptedVerifications(now: number): number {
    const result = this.database.prepare(`UPDATE agent_verifications SET state='BLOCKED', code='RUNNER_RESTART', finished_at=?
      WHERE state='RUNNING'`).run(now);
    return Number(result.changes);
  }

  private missionRow(rootAgentId: string): MissionRow | undefined {
    return this.database.prepare('SELECT * FROM agent_missions WHERE root_agent_id=?').get(rootAgentId) as MissionRow | undefined;
  }

  private totals(rootAgentId: string) {
    const row = this.database.prepare(`SELECT
        COALESCE(SUM(CASE WHEN state='RESERVED' THEN reserved_cost_micros ELSE 0 END), 0) AS reserved_cost,
        COALESCE(SUM(CASE WHEN state='RESERVED' THEN reserved_input_tokens ELSE 0 END), 0) AS reserved_input,
        COALESCE(SUM(CASE WHEN state='RESERVED' THEN reserved_output_tokens ELSE 0 END), 0) AS reserved_output,
        COALESCE(SUM(CASE WHEN state='SETTLED' THEN settled_cost_micros ELSE 0 END), 0) AS settled_cost,
        COALESCE(SUM(CASE WHEN state='SETTLED' THEN settled_input_tokens ELSE 0 END), 0) AS settled_input,
        COALESCE(SUM(CASE WHEN state='SETTLED' THEN settled_output_tokens ELSE 0 END), 0) AS settled_output,
        COALESCE(SUM(CASE WHEN state='RESERVED' AND is_root=0 THEN 1 ELSE 0 END), 0) AS active_children,
        COUNT(*) AS members
      FROM agent_mission_members WHERE root_agent_id=?`).get(rootAgentId) as Record<string, number>;
    return {
      reserved: { costMicros: Number(row.reserved_cost), inputTokens: Number(row.reserved_input), outputTokens: Number(row.reserved_output) },
      settled: { costMicros: Number(row.settled_cost), inputTokens: Number(row.settled_input), outputTokens: Number(row.settled_output) },
      activeChildren: Number(row.active_children),
      members: Number(row.members)
    };
  }
}

function budgetOf(row: MissionRow): AgentMissionBudget {
  return {
    maxCostMicros: row.max_cost_micros,
    maxInputTokens: row.max_input_tokens,
    maxOutputTokens: row.max_output_tokens,
    maxDurationSeconds: row.max_duration_seconds,
    maxConcurrentChildren: row.max_concurrent_children
  };
}

function memberFromRow(row: MemberRow): AgentMissionMember {
  return {
    agentId: row.agent_id,
    rootAgentId: row.root_agent_id,
    isRoot: row.is_root === 1,
    state: row.state,
    isolation: row.isolation,
    worktree: row.worktree_name === null ? null : {
      name: row.worktree_name,
      path: `.worktrees/${row.worktree_name}`,
      branch: row.worktree_name,
      baseSha: row.worktree_base,
      state: row.worktree_state ?? 'PENDING'
    },
    createdAt: row.created_at
  };
}

function verificationFromRow(row: VerificationRow): AgentVerification {
  const evidence = JSON.parse(row.evidence_json) as AgentVerificationEvidence;
  return AgentVerificationSchema.parse({
    verificationId: row.verification_id,
    rootAgentId: row.root_agent_id,
    state: row.state,
    code: row.code,
    attempt: row.attempt,
    ...evidence,
    remediationAgentId: row.remediation_agent_id,
    stale: row.stale === 1,
    startedAt: new Date(row.started_at).toISOString(),
    finishedAt: row.finished_at === null ? null : new Date(row.finished_at).toISOString()
  });
}
