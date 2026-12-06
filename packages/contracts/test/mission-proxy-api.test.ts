import { describe, expect, it } from 'vitest';
import {
  AGENT_MISSION_LIMITS,
  AGENT_PROXY_REPLAY_CLASS,
  AgentProxyOperationSchema,
  BROKERED_ONLY_PROXY_OPERATIONS,
  CODING_PROXY_OPERATIONS,
  MISSION_PROXY_OPERATIONS,
  MissionMemberViewSchema,
  MissionSpawnToolInputSchema,
  MissionSpawnToolResultSchema,
  MissionStatusToolInputSchema,
  isMissionProxyOperation
} from '../src/index.js';

const spawn = {
  prompt: 'fix the parser', proxyOperations: ['files_read'], ttlSeconds: 60, maxOutputBytes: 65_536,
  maxInputTokens: 1_000, maxOutputTokens: 500, maxCostMicros: 100_000
};
const AGENT = `agent_${'b'.repeat(24)}`;

describe('mission proxy contracts', () => {
  it('adds exactly two brokered-only operations, outside the coding tool set, and no verify, ship or remediate', () => {
    expect([...MISSION_PROXY_OPERATIONS]).toEqual(['mission_spawn', 'mission_status']);
    for (const operation of MISSION_PROXY_OPERATIONS) {
      expect(AgentProxyOperationSchema.safeParse(operation).success).toBe(true);
      expect(BROKERED_ONLY_PROXY_OPERATIONS).toContain(operation);
      expect(CODING_PROXY_OPERATIONS).not.toContain(operation);
    }
    for (const operation of ['agent_verify', 'agent_spawn', 'agent_cancel', 'ship', 'remediate']) {
      expect(AgentProxyOperationSchema.safeParse(operation).success, operation).toBe(false);
      expect(isMissionProxyOperation(operation), operation).toBe(false);
    }
    // A lost spawn outcome is never retried blindly; a status read may be.
    expect(AGENT_PROXY_REPLAY_CLASS.mission_spawn).toBe('destructive');
    expect(AGENT_PROXY_REPLAY_CLASS.mission_status).toBe('read-safe');
  });

  it('lets an agent ask only for a narrowing of a child, never its parent, profile, runtime, mission, ship or remediation', () => {
    expect(MissionSpawnToolInputSchema.parse({ ...spawn, isolation: 'worktree', preset: 'research' })).toMatchObject({ preset: 'research' });
    for (const field of ['parentAgentId', 'profileId', 'runtime', 'mission', 'ship', 'remediate', 'continueFrom', 'idempotencyKey', 'workspaceId']) {
      expect(MissionSpawnToolInputSchema.safeParse({ ...spawn, [field]: 'x' }).success, field).toBe(false);
    }
    expect(MissionSpawnToolInputSchema.safeParse({ ...spawn, proxyOperations: ['files_read', 'files_read'] }).success).toBe(false);
    expect(MissionSpawnToolInputSchema.safeParse({ ...spawn, proxyOperations: ['agent_verify'] }).success).toBe(false);
    expect(MissionStatusToolInputSchema.safeParse({}).success).toBe(true);
    expect(MissionStatusToolInputSchema.safeParse({ agentId: AGENT, workspaceId: 'ws' }).success).toBe(false);
  });

  it('bounds the spawn depth and keeps the member view free of lease, profile and log fields', () => {
    const result = { agentId: AGENT, parentAgentId: AGENT, rootAgentId: AGENT, status: 'SPAWNING', generation: 1, replayed: false };
    expect(MissionSpawnToolResultSchema.safeParse({ ...result, depth: AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth }).success).toBe(true);
    expect(MissionSpawnToolResultSchema.safeParse({ ...result, depth: AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth + 1 }).success).toBe(false);
    expect(MissionSpawnToolResultSchema.safeParse({ ...result, depth: 0 }).success).toBe(false);
    const view = {
      agentId: AGENT, parentAgentId: null, isRoot: true, status: 'RUNNING', generation: 1, isolation: 'shared', worktree: null,
      proxyOperations: ['files_read'], budget: { ttlSeconds: 60, maxOutputBytes: 65_536, maxInputTokens: 1_000, maxOutputTokens: 500, maxCostMicros: 100_000 },
      terminalReasonCode: null, outcomeUnknown: false, createdAt: '2026-12-06T00:00:00.000Z', terminalAt: null
    };
    expect(MissionMemberViewSchema.safeParse(view).success).toBe(true);
    for (const field of ['profileId', 'leaseId', 'terminalReason', 'logs', 'spend']) {
      expect(MissionMemberViewSchema.safeParse({ ...view, [field]: 'x' }).success, field).toBe(false);
    }
  });
});
