import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AGENT_MISSION_LIMITS, AgentDefinitionOfDoneSchema, AgentMissionSpawnSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentMissionStore, missionWorktreeName } from '../src/agent-missions.js';

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function store(): AgentMissionStore {
  const directory = mkdtempSync(join(tmpdir(), 'agent-missions-'));
  directories.push(directory);
  const database = new DatabaseSync(join(directory, 'state.db'));
  databases.push(database);
  // The store's member sweep joins the agents table, which the state store owns in production.
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, workspace_id TEXT, status TEXT)');
  return new AgentMissionStore(database);
}

const ROOT = `agent_${'r'.repeat(24)}`;
const child = (index: number) => `agent_${String(index).padStart(24, 'c')}`;
const budget = { maxCostMicros: 3_000, maxInputTokens: 300, maxOutputTokens: 30, maxDurationSeconds: 600, maxConcurrentChildren: 2 };
const caps = { costMicros: 1_000, inputTokens: 100, outputTokens: 10 };
const NOW = 1_000_000;

function openMission(missions: AgentMissionStore, overrides: Partial<typeof budget> = {}) {
  missions.openMission({
    rootAgentId: ROOT, ownerId: 'owner', workspaceId: 'ws', budget: { ...budget, ...overrides },
    definitionOfDone: { recipes: ['test'] }, reservation: caps, now: NOW
  });
}

const join_ = (missions: AgentMissionStore, agentId: string, isolation: 'shared' | 'worktree' = 'worktree', now = NOW + 1) =>
  missions.reserveMember({ rootAgentId: ROOT, agentId, ownerId: 'owner', workspaceId: 'ws', isRoot: false, isolation, reservation: caps, now });

describe('mission contracts', () => {
  it('bounds the pool and refuses duplicate Definition of Done recipes', () => {
    expect(AgentMissionSpawnSchema.safeParse({ budget }).success).toBe(true);
    expect(AgentMissionSpawnSchema.safeParse({ budget: { ...budget, maxConcurrentChildren: 33 } }).success).toBe(false);
    expect(AgentMissionSpawnSchema.safeParse({ budget, extra: true }).success).toBe(false);
    expect(AgentDefinitionOfDoneSchema.safeParse({ recipes: ['test', 'test'] }).success).toBe(false);
    expect(AgentDefinitionOfDoneSchema.safeParse({ recipes: [] }).success).toBe(false);
    expect(AgentDefinitionOfDoneSchema.safeParse({ recipes: ['test'], timeoutMs: 300_001 }).success).toBe(false);
  });
});

describe('AgentMissionStore', () => {
  it('reserves each member from one shared pool and refuses what would overdraw it', () => {
    const missions = store();
    openMission(missions);
    join_(missions, child(1));
    join_(missions, child(2));
    expect(missions.summary(ROOT)).toMatchObject({
      reserved: { costMicros: 3_000, inputTokens: 300, outputTokens: 30 },
      remaining: { costMicros: 0, inputTokens: 0, outputTokens: 0 },
      activeChildren: 2, members: 3
    });
    // Settling one child frees only what it did not use.
    expect(missions.settleMember(child(1), { costMicros: 400, inputTokens: 40, outputTokens: 4 }, NOW + 2)).toBe(true);
    expect(missions.summary(ROOT)?.remaining).toEqual({ costMicros: 600, inputTokens: 60, outputTokens: 6 });
    expect(() => join_(missions, child(3))).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
    expect(missions.member(child(3))).toBeUndefined();
  });

  it('enforces the concurrent child limit and frees a slot when a child settles', () => {
    const missions = store();
    openMission(missions, { maxCostMicros: 10_000, maxInputTokens: 1_000, maxOutputTokens: 100 });
    join_(missions, child(1));
    join_(missions, child(2));
    expect(() => join_(missions, child(3))).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED', message: expect.stringMatching(/concurrent/u) }));
    missions.settleMember(child(1), caps, NOW + 2);
    join_(missions, child(3));
    expect(missions.summary(ROOT)?.activeChildren).toBe(2);
  });

  it('settles once and never charges more than the reservation', () => {
    const missions = store();
    openMission(missions);
    join_(missions, child(1));
    expect(missions.settleMember(child(1), { costMicros: 99_999, inputTokens: 99_999, outputTokens: 99_999 }, NOW + 2)).toBe(true);
    expect(missions.settleMember(child(1), { costMicros: 1, inputTokens: 1, outputTokens: 1 }, NOW + 3)).toBe(false);
    expect(missions.summary(ROOT)?.settled).toEqual(caps);
  });

  it('refuses members of a closed, expired, or foreign mission', () => {
    const missions = store();
    openMission(missions);
    expect(() => missions.reserveMember({
      rootAgentId: ROOT, agentId: child(1), ownerId: 'someone-else', workspaceId: 'ws', isRoot: false, isolation: 'shared', reservation: caps, now: NOW + 1
    })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => join_(missions, child(1), 'shared', NOW + 600_000)).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
    expect(missions.expiredMissions(NOW + 600_000).map((mission) => mission.rootAgentId)).toEqual([ROOT]);
    expect(missions.closeMission(ROOT, 'CANCELLED', NOW + 2)).toBe(true);
    expect(missions.closeMission(ROOT, 'CLOSED', NOW + 3)).toBe(false);
    expect(() => join_(missions, child(1))).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
  });

  it('names worktrees deterministically within the contract grammar', () => {
    const missions = store();
    openMission(missions);
    join_(missions, child(1));
    const member = missions.member(child(1));
    expect(member?.worktree).toMatchObject({ name: missionWorktreeName(ROOT, child(1)), state: 'PENDING', baseSha: null });
    expect(member?.worktree?.name).toMatch(/^mission-[a-z0-9]{8,40}-[a-z0-9]{8,40}$/u);
    missions.setWorktree(child(1), 'READY', 'a'.repeat(40));
    expect(missions.member(child(1))?.worktree).toMatchObject({ state: 'READY', baseSha: 'a'.repeat(40) });
    join_(missions, child(2), 'shared');
    expect(missions.member(child(2))?.worktree).toBeNull();
  });

  it('replays a verification by key, refuses a changed payload, and marks it stale when a member joins later', () => {
    const missions = store();
    openMission(missions, { maxConcurrentChildren: 4, maxCostMicros: 10_000, maxInputTokens: 1_000, maxOutputTokens: 100 });
    const begin = (key: string, payloadHash = 'p', verificationId = `ver_${'a'.repeat(32)}`) => missions.beginVerification({
      verificationId, rootAgentId: ROOT, ownerId: 'owner', workspaceId: 'ws', idempotencyKey: key, payloadHash, now: NOW + 5
    });
    const first = begin('k1');
    expect(first).toMatchObject({ replayed: false, verification: { state: 'RUNNING', attempt: 1, stale: false } });
    expect(begin('k1')).toMatchObject({ replayed: true, verification: { verificationId: first.verification.verificationId } });
    expect(() => begin('k1', 'other')).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => begin('k2', 'p', `ver_${'b'.repeat(32)}`)).toThrowError(expect.objectContaining({ code: 'CONFLICT', message: expect.stringMatching(/already running/u) }));
    const evidence = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), reconciled: [], conflicts: [], recipes: [], pathFindings: [] };
    expect(missions.finishVerification({ verificationId: first.verification.verificationId, state: 'PASSED', code: null, evidence, now: NOW + 6 }))
      .toMatchObject({ state: 'PASSED', stale: false, headSha: 'b'.repeat(40) });
    // A finished verification cannot be rewritten.
    expect(missions.finishVerification({ verificationId: first.verification.verificationId, state: 'FAILED', code: 'RECIPE_FAILED', evidence, now: NOW + 7 }))
      .toMatchObject({ state: 'PASSED' });
    join_(missions, child(1));
    expect(missions.latestVerification(ROOT)).toMatchObject({ state: 'PASSED', stale: true });
  });

  it('records a verification left running by a previous runner as blocked', () => {
    const missions = store();
    openMission(missions);
    missions.beginVerification({ verificationId: `ver_${'c'.repeat(32)}`, rootAgentId: ROOT, ownerId: 'owner', workspaceId: 'ws', idempotencyKey: 'k', payloadHash: 'p', now: NOW });
    expect(missions.failInterruptedVerifications(NOW + 1)).toBe(1);
    expect(missions.latestVerification(ROOT)).toMatchObject({ state: 'BLOCKED', code: 'RUNNER_RESTART' });
  });

  it('counts each remediation once, only on a failed verification, and never past the attempt limit', () => {
    const missions = store();
    openMission(missions);
    const evidence = { baseSha: null, headSha: null, reconciled: [], conflicts: [], recipes: [], pathFindings: [] };
    const failedVerification = (char: string, state: 'FAILED' | 'PASSED' = 'FAILED') => {
      const verificationId = `ver_${char.repeat(32)}`;
      missions.beginVerification({ verificationId, rootAgentId: ROOT, ownerId: 'owner', workspaceId: 'ws', idempotencyKey: `k-${char}`, payloadHash: 'p', now: NOW });
      missions.finishVerification({ verificationId, state, code: state === 'FAILED' ? 'RECIPE_FAILED' : null, evidence, now: NOW + 1 });
      return verificationId;
    };
    const passed = failedVerification('a', 'PASSED');
    expect(() => missions.recordRemediation(passed, ROOT, child(8))).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
    const first = failedVerification('d');
    missions.recordRemediation(first, ROOT, child(9));
    expect(missions.verification(first)?.remediationAgentId).toBe(child(9));
    expect(() => missions.recordRemediation(first, ROOT, child(10))).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
    const second = failedVerification('e');
    missions.recordRemediation(second, ROOT, child(11));
    expect(missions.mission(ROOT)?.remediationAttempts).toBe(AGENT_MISSION_LIMITS.maxRemediationAttempts);
    const third = failedVerification('f');
    expect(() => missions.recordRemediation(third, ROOT, child(12))).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
    expect(missions.verification(third)?.remediationAgentId).toBeNull();
  });

  it('caps a mission at the number of members the verifier reconciles', () => {
    const missions = store();
    openMission(missions, { maxConcurrentChildren: 32, maxCostMicros: 10_000_000, maxInputTokens: 1_000_000, maxOutputTokens: 100_000 });
    for (let index = 1; index < AGENT_MISSION_LIMITS.maxReconciledMembers; index += 1) {
      join_(missions, child(index), 'shared');
      missions.settleMember(child(index), { costMicros: 0, inputTokens: 0, outputTokens: 0 }, NOW + 2);
    }
    expect(missions.summary(ROOT)?.members).toBe(AGENT_MISSION_LIMITS.maxReconciledMembers);
    expect(() => join_(missions, child(99), 'shared')).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED', message: expect.stringMatching(/at most/u) }));
  });

  it('records the start commit of a worktree member reserved with one', () => {
    const missions = store();
    openMission(missions);
    missions.reserveMember({ rootAgentId: ROOT, agentId: child(1), ownerId: 'owner', workspaceId: 'ws', isRoot: false, isolation: 'worktree', reservation: caps, now: NOW + 1, worktreeBase: 'f'.repeat(40) });
    expect(missions.member(child(1))?.worktree).toMatchObject({ state: 'PENDING', baseSha: 'f'.repeat(40) });
  });

  it('offers a closed mission for its worktree sweep once every member settled, and only once', () => {
    const missions = store();
    openMission(missions);
    join_(missions, child(1));
    expect(missions.missionsToSweep()).toEqual([]);
    missions.closeMission(ROOT, 'CLOSED', NOW + 2);
    // A member still holding its reservation may still be using its worktree.
    expect(missions.missionsToSweep()).toEqual([]);
    for (const agentId of [ROOT, child(1)]) missions.settleMember(agentId, { costMicros: 0, inputTokens: 0, outputTokens: 0 }, NOW + 3);
    expect(missions.missionsToSweep().map((mission) => mission.rootAgentId)).toEqual([ROOT]);
    missions.markWorktreesSwept(ROOT, 1, NOW + 4);
    expect(missions.missionsToSweep()).toEqual([]);
    expect(missions.mission(ROOT)?.worktreesRemoved).toBe(1);
  });
});
