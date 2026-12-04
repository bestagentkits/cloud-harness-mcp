import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AgentResultDataSchema, RunnerAgentsConfigSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCheckpointStore } from '../src/agent-checkpoints.js';
import { agentAttemptIdFor } from '../src/agent-event-store.js';
import type { AgentGatewayControl, AgentLeaseGrant } from '../src/agent-gateway-control.js';
import type { AgentLauncher, AgentRuntimeProcess } from '../src/agent-launcher.js';
import { AgentManager, type AgentToolExecutor } from '../src/agent-manager.js';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { ArtifactStore } from '../src/artifact-store.js';
import { ModelSpendLedger } from '../src/model-spend-ledger.js';
import { SecretSnapshotRedactor } from '../src/output-redactor.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

const BASE_HEAD = '1'.repeat(40);
const OTHER_HEAD = '2'.repeat(40);

const baseConfig = {
  image: 'cloud-harness-agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
    maxProxyOperations: ['files_read', 'files_write']
  }],
  limits: { minTtlSeconds: 30, maxTtlSeconds: 3_600, retentionSeconds: 1 }
};

const directories: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close(); } catch { /* ignore */ }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

class FakeGateway implements AgentGatewayControl {
  async issue(input: Omit<AgentLeaseGrant, 'lease' | 'gatewayBootId'>): Promise<AgentLeaseGrant> {
    return { ...input, lease: `bearer_${'x'.repeat(48)}`, gatewayBootId: 'boot-chk' };
  }
  async revokeAndDrain(): Promise<void> {}
  async cancelAndDrain(): Promise<void> {}
}

class FakeLauncher implements AgentLauncher {
  readonly outputs: PassThrough[] = [];
  async reconcile(): Promise<void> {}
  async launch(): Promise<AgentRuntimeProcess> {
    const output = new PassThrough();
    this.outputs.push(output);
    const process = { stdin: new PassThrough(), stdout: output, stderr: new PassThrough() } as unknown as ChildProcessWithoutNullStreams;
    return { process, exited: Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>().promise };
  }
  async cleanup(): Promise<void> {}
  async inspect(): Promise<{ container: boolean; network: boolean }> {
    return { container: false, network: false };
  }
}

function setup(options: { missionsEnabled?: boolean; sessionRetentionMs?: number; artifactMaxRetentionMs?: number } = {}) {
  const config = RunnerAgentsConfigSchema.parse({
    ...baseConfig,
    autonomyEnabled: true,
    missionsEnabled: options.missionsEnabled ?? true,
    limits: {
      ...baseConfig.limits,
      ...(options.sessionRetentionMs !== undefined ? { sessionRetentionMs: options.sessionRetentionMs } : {})
    }
  });
  const directory = mkdtempSync(join(tmpdir(), 'agent-checkpoints-'));
  directories.push(directory);
  const store = new StateStore(join(directory, 'state.db'));
  stores.push(store);
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner-a' });
  const foreignOwnerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner-b' });
  const now = Date.now();
  const record: WorkspaceRecord = {
    id: `ws_${'c'.repeat(24)}`, ownerId, idempotencyKey: 'ws-chk-key',
    repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
    containerName: 'executor', workspacePath: '/tmp/workspace', environmentId: null, status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
    gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
  };
  const targetWorkspace: WorkspaceRecord = {
    ...record,
    id: `ws_${'d'.repeat(24)}`,
    idempotencyKey: 'ws-target-key',
    containerName: 'executor-target'
  };
  store.create(record);
  store.create(targetWorkspace);
  const artifactsRoot = join(directory, 'artifacts');
  const artifacts = new ArtifactStore(store.database, {
    root: artifactsRoot,
    maxArtifactBytes: 1_048_576,
    maxPrincipalBytes: 10_485_760,
    defaultRetentionMs: 604_800_000,
    maxRetentionMs: options.artifactMaxRetentionMs ?? 2_592_000_000
  });
  const repository = new AgentStateRepository(store.database, config.limits);
  const spendLedger = new ModelSpendLedger(store.database, { log: vi.fn() });
  const checkpoints = new AgentCheckpointStore(store.database, artifacts, repository, spendLedger, {
    missionsEnabled: config.missionsEnabled,
    sessionRetentionMs: config.limits.sessionRetentionMs
  });
  const launcher = new FakeLauncher();
  const toolExecutor = vi.fn<AgentToolExecutor>(async () => ({ ok: true as const, message: 'ok', data: { content: 'ok' }, truncated: false }));
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway: new FakeGateway(), toolExecutor, spendLedger, checkpoints
  });
  return { store, record, targetWorkspace, ownerId, foreignOwnerId, artifacts, artifactsRoot, repository, spendLedger, checkpoints, launcher, manager, toolExecutor };
}

async function spawnRunning(context: ReturnType<typeof setup>, key = 'spawn-chk'): Promise<string> {
  const response = await context.manager.dispatch(context.ownerId, context.record, 'agent_spawn', {
    workspaceId: context.record.id, prompt: 'work', idempotencyKey: key, profileId: 'default',
    proxyOperations: ['files_read', 'files_write'], ttlSeconds: 30, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 500
  });
  const agentId = (response.data as { agentId: string }).agentId;
  await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, context.record.id, agentId)?.status).toBe('RUNNING'));
  return agentId;
}

describe('AgentCheckpointStore (#682 Track A)', () => {
  it('refuses seal/load with NOT_SUPPORTED and omits latestCheckpoint when AGENT_MISSIONS_ENABLED is off', async () => {
    const context = setup({ missionsEnabled: false });
    const agentId = await spawnRunning(context);
    expect(() => context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId,
      baseHeadOid: BASE_HEAD,
      statusSummary: '',
      unifiedPatch: '',
      hasChanges: false
    })).toThrow(expect.objectContaining({ code: 'NOT_SUPPORTED', status: 400 }));

    const res = AgentResultDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_result', {
      workspaceId: context.record.id, agentId
    })).data);
    expect('latestCheckpoint' in res).toBe(false);
  });

  it('seals redacted SHA-256 content-addressed dirty work in ArtifactStore, clamps retention, and exposes latestCheckpoint on agent_result', async () => {
    // Pass a >30-day AGENT_SESSION_RETENTION_MS to prove retention clamps cleanly to ArtifactStore.maxRetentionMs.
    const context = setup({ missionsEnabled: true, sessionRetentionMs: 60 * 86_400_000, artifactMaxRetentionMs: 30 * 86_400_000 });
    const agentId = await spawnRunning(context);
    const now = Date.now();
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'lifecycle', phase: 'started' }), now);

    const redactor = new SecretSnapshotRedactor({ GITHUB_PAT: 'ghp_super_secret_runtime_token_value' });
    const summary = context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId,
      baseHeadOid: BASE_HEAD,
      branch: 'feat/demo',
      statusSummary: 'M app.ts token=ghp_inline_secret_123456',
      unifiedPatch: '+const pat = "ghp_super_secret_runtime_token_value";\n+const auth = "Bearer eyJhbGciOiJIUzI1NiJ9abcdef";\n',
      hasChanges: true,
      redactor,
      now
    });

    expect(summary).toMatchObject({
      workspaceGeneration: 1,
      baseHeadOid: BASE_HEAD,
      branch: 'feat/demo',
      hasChanges: true,
      truncated: false,
      outcomeUnknown: false,
      lineageCommittedMicros: 500,
      identity: {
        missionId: null,
        lineageRootId: agentId,
        runId: agentId,
        attemptId: agentAttemptIdFor(agentId, 1),
        agentId,
        generation: 1,
        workspaceId: context.record.id
      }
    });
    expect(Number(summary.eventCursor)).toBeGreaterThan(0);
    // Clamped to 30 days (not 60 days).
    expect(Date.parse(summary.expiresAt) - Date.parse(summary.sealedAt)).toBe(30 * 86_400_000);

    // Loaded artifact payload contains ZERO secret values and passes SHA-256 verification.
    const verified = context.checkpoints.loadVerified(context.ownerId, summary.checkpointId, now + 1);
    const serialized = JSON.stringify(verified.manifest);
    expect(serialized).not.toContain('ghp_super_secret_runtime_token_value');
    expect(serialized).not.toContain('ghp_inline_secret_123456');
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9abcdef');
    expect(verified.manifest.dirtyWork.unifiedPatch).toContain('[REDACTED_SECRET: GITHUB_PAT]');
    expect(verified.manifest.dirtyWork.unifiedPatch).toContain('Bearer [REDACTED]');

    // Exposed on agent_result when AGENT_MISSIONS_ENABLED is on.
    const res = AgentResultDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_result', {
      workspaceId: context.record.id, agentId
    })).data);
    expect(res.latestCheckpoint).toEqual(summary);
  });

  it('enforces principal isolation, tamper detection, seal generation fence, and all fail-closed restore preconditions', async () => {
    const context = setup({ missionsEnabled: true });
    const agentId = await spawnRunning(context, 'spawn-fence');
    const now = Date.now();

    // Stale workspace generation refused on seal.
    expect(() => context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 99,
      agentId,
      baseHeadOid: BASE_HEAD,
      statusSummary: 'M a.ts',
      unifiedPatch: '+a\n',
      hasChanges: true,
      now
    })).toThrow(expect.objectContaining({ code: 'STALE_GENERATION', status: 409 }));

    const clean = context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId,
      baseHeadOid: BASE_HEAD,
      statusSummary: 'M a.ts',
      unifiedPatch: '+a\n',
      hasChanges: true,
      now
    });

    // Foreign principal cannot read or verify restore.
    expect(() => context.checkpoints.loadVerified(context.foreignOwnerId, clean.checkpointId, now + 1))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND', status: 404 }));

    // Happy-path restore into a fresh active target workspace with matching baseHeadOid and clean tree.
    const okRestore = context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: context.targetWorkspace,
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    });
    expect(okRestore.manifest.dirtyWork.unifiedPatch).toBe('+a\n');

    // Fail closed on STALE_GENERATION, non-ACTIVE target, dirty target tree, and STALE_HEAD.
    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: context.targetWorkspace,
      expectedWorkspaceGeneration: 2,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'STALE_GENERATION', status: 409 }));

    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: { ...context.targetWorkspace, status: 'EXPIRED' },
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'CONFLICT', status: 409 }));

    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: context.targetWorkspace,
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: false,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'CONFLICT', status: 409 }));

    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: context.targetWorkspace,
      expectedWorkspaceGeneration: 1,
      targetHeadOid: OTHER_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'STALE_HEAD', status: 409 }));

    // Truncated patch refuses automatic restore.
    const truncated = context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId,
      baseHeadOid: BASE_HEAD,
      statusSummary: 'M huge.ts',
      unifiedPatch: '+partial\n',
      hasChanges: true,
      truncated: true,
      now: now + 2
    });
    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: truncated.checkpointId,
      targetWorkspace: context.targetWorkspace,
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 3
    })).toThrow(expect.objectContaining({ code: 'CONFLICT', status: 409 }));

    // Unknown mutation effect marks outcomeUnknown=true and blocks restore until manual reconciliation.
    context.toolExecutor.mockRejectedValueOnce(new Error('executor lost'));
    context.launcher.outputs[0]!.write(`${JSON.stringify({ type: 'tool_request', requestId: 'toolu_unknown', toolCallId: 'toolu_unknown', operation: 'files_write', input: { path: 'a.txt', content: 'x' } })}\n`);
    await vi.waitFor(() => {
      const row = context.store.database.prepare('SELECT state FROM agent_effects WHERE request_id=?').get('toolu_unknown') as { state: string } | undefined;
      expect(row?.state).toBe('UNKNOWN');
    });
    const unknownEffectCheckpoint = context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId,
      baseHeadOid: BASE_HEAD,
      statusSummary: 'M a.txt',
      unifiedPatch: '+x\n',
      hasChanges: true,
      now: now + 4
    });
    expect(unknownEffectCheckpoint.outcomeUnknown).toBe(true);
    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: unknownEffectCheckpoint.checkpointId,
      targetWorkspace: context.targetWorkspace,
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 5
    })).toThrow(expect.objectContaining({ code: 'CONFLICT', status: 409 }));

    // Tampering with the artifact bytes on disk fails SHA-256 verification cleanly.
    const artRow = context.store.database.prepare('SELECT relative_path FROM artifacts WHERE id=?').get(clean.artifactId) as { relative_path: string };
    writeFileSync(join(context.artifactsRoot, artRow.relative_path), 'tampered-bytes', 'utf8');
    expect(() => context.checkpoints.loadVerified(context.ownerId, clean.checkpointId, now + 5))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND', status: 404 }));

    // Reaping removes expired checkpoint metadata rows.
    expect(context.checkpoints.reapExpired(now + 100 * 86_400_000)).toBe(3);
    expect(context.checkpoints.latestForLineage(context.ownerId, agentId, now + 5)).toBeNull();
  });
});
