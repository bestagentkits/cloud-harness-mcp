import { describe, expect, it } from 'vitest';
import {
  AGENT_CHECKPOINT_CONTRACT_VERSION,
  AgentCheckpointIdSchema,
  AgentCheckpointManifestSchema,
  AgentCheckpointSummarySchema,
  AgentResultDataSchema,
  RunnerAgentsConfigSchema
} from '../src/index.js';

const workspaceId = `ws_${'a'.repeat(24)}`;
const agentId = `agent_${'b'.repeat(24)}`;
const lineageRootId = `agent_${'c'.repeat(24)}`;
const attemptId = `att_${'1'.repeat(24)}`;
const checkpointId = `chk_${'d'.repeat(24)}`;
const artifactId = `art_${'e'.repeat(32)}`;
const baseHeadOid = 'a'.repeat(40);
const sha = 'f'.repeat(64);

const identity = {
  missionId: null,
  lineageRootId,
  runId: lineageRootId,
  attemptId,
  agentId,
  generation: 1,
  workspaceId
};

describe('agent-checkpoints-api contracts (#682)', () => {
  it('validates strict AgentCheckpointManifest and AgentCheckpointSummary consuming #416 identity', () => {
    const manifest = {
      contractVersion: AGENT_CHECKPOINT_CONTRACT_VERSION,
      checkpointId,
      identity,
      workspaceGeneration: 1,
      repositoryId: null,
      repositoryAlias: null,
      baseHeadOid,
      branch: 'feat/test',
      effects: { intent: 0, dispatched: 0, applied: 2, rejected: 0, unknown: 0 },
      outcomeUnknown: false,
      eventCursor: '128',
      lineageCommittedMicros: 450,
      dirtyWork: {
        hasChanges: true,
        statusSummary: 'M src/index.ts',
        unifiedPatch: 'diff --git a/src/index.ts b/src/index.ts\n',
        patchSha256: sha,
        truncated: false
      },
      sealedAt: '2026-12-04T12:00:00.000Z',
      expiresAt: '2026-12-11T12:00:00.000Z'
    };
    expect(AgentCheckpointManifestSchema.parse(manifest)).toEqual(manifest);
    expect(() => AgentCheckpointManifestSchema.parse({ ...manifest, contractVersion: 2 })).toThrow();
    expect(() => AgentCheckpointManifestSchema.parse({ ...manifest, baseHeadOid: 'not-a-sha' })).toThrow();
    expect(() => AgentCheckpointManifestSchema.parse({ ...manifest, credentials: 'forbidden' })).toThrow();
    expect(() => AgentCheckpointIdSchema.parse('bad_id')).toThrow();

    const summary = {
      checkpointId,
      artifactId,
      artifactSha256: sha,
      identity,
      workspaceGeneration: 1,
      baseHeadOid,
      branch: 'feat/test',
      hasChanges: true,
      truncated: false,
      outcomeUnknown: false,
      eventCursor: '128',
      lineageCommittedMicros: 450,
      sealedAt: '2026-12-04T12:00:00.000Z',
      expiresAt: '2026-12-11T12:00:00.000Z'
    };
    expect(AgentCheckpointSummarySchema.parse(summary)).toEqual(summary);
    expect(() => AgentCheckpointSummarySchema.parse({ ...summary, ownerId: 'must-not-leak' })).toThrow();

    // AgentResultDataSchema accepts optional latestCheckpoint (omitted when missionsEnabled=false, summary or null when on).
    const baseResult = {
      agentId, workspaceId, generation: 1, status: 'SUCCEEDED', ready: true, outcome: 'UNVERIFIED', nextAction: 'NONE',
      terminalReason: null, terminalReasonCode: null, outcomeUnknown: false,
      startedAt: '2026-12-04T12:00:00.000Z', terminalAt: '2026-12-04T12:01:00.000Z', durationMs: 60_000,
      budget: { ttlSeconds: 1_800, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
      usage: { inputTokens: 10, outputTokens: 5, costMicros: 20, outputBytes: 100, eventCount: 2, toolTimeMs: 5, wallTimeMs: 50 },
      lease: null, lineageSpend: null,
      evidence: { effects: { intent: 0, dispatched: 0, applied: 1, rejected: 0, unknown: 0 }, reads: 0 }
    };
    expect(() => AgentResultDataSchema.parse(baseResult)).not.toThrow();
    expect(() => AgentResultDataSchema.parse({ ...baseResult, latestCheckpoint: summary })).not.toThrow();
    expect(() => AgentResultDataSchema.parse({ ...baseResult, latestCheckpoint: null })).not.toThrow();
  });

  it('defaults missionsEnabled to false in RunnerAgentsConfigSchema', () => {
    const config = RunnerAgentsConfigSchema.parse({
      image: 'cloud-harness-agent:test',
      gatewayUrl: 'http://model-gateway:3210',
      profiles: [{
        id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
        inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
        maxProxyOperations: ['files_read']
      }]
    });
    expect(config.missionsEnabled).toBe(false);
  });
});
