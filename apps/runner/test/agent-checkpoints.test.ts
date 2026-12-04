import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  const foreignWorkspace: WorkspaceRecord = {
    ...record,
    id: `ws_${'e'.repeat(24)}`,
    ownerId: foreignOwnerId,
    idempotencyKey: 'ws-foreign-key',
    containerName: 'executor-foreign'
  };
  store.create(record);
  store.create(targetWorkspace);
  store.create(foreignWorkspace);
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
  return {
    store, record, targetWorkspace, foreignWorkspace, ownerId, foreignOwnerId,
    artifacts, artifactsRoot, repository, spendLedger, checkpoints, launcher, manager, toolExecutor
  };
}

async function spawnRunning(context: ReturnType<typeof setup>, key = 'spawn-chk', parentAgentId?: string): Promise<string> {
  const response = await context.manager.dispatch(context.ownerId, context.record, 'agent_spawn', {
    workspaceId: context.record.id, prompt: 'work', idempotencyKey: key, profileId: 'default',
    proxyOperations: ['files_read', 'files_write'], ttlSeconds: 30, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 500,
    ...(parentAgentId ? { parentAgentId } : {})
  });
  const agentId = (response.data as { agentId: string }).agentId;
  await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, context.record.id, agentId)?.status).toBe('RUNNING'));
  return agentId;
}

describe('AgentCheckpointStore (#682 Track A)', () => {
  it('refuses seal/load with NOT_SUPPORTED, returns null lookups, and omits latestCheckpoint when AGENT_MISSIONS_ENABLED is off', async () => {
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

    expect(() => context.checkpoints.loadVerified(context.ownerId, `chk_${'a'.repeat(24)}`))
      .toThrow(expect.objectContaining({ code: 'NOT_SUPPORTED', status: 400 }));
    expect(context.checkpoints.latestForAgent(context.ownerId, context.record.id, agentId)).toBeNull();
    expect(context.checkpoints.latestForLineage(context.ownerId, agentId)).toBeNull();

    const res = AgentResultDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_result', {
      workspaceId: context.record.id, agentId
    })).data);
    expect('latestCheckpoint' in res).toBe(false);
  });

  it('seals redacted SHA-256 dirty work in ArtifactStore, clamps retention, tracks child lineages, and exposes latestCheckpoint on agent_result', async () => {
    // Pass a >30-day AGENT_SESSION_RETENTION_MS to prove retention clamps cleanly to ArtifactStore.maxRetentionMs.
    const context = setup({ missionsEnabled: true, sessionRetentionMs: 60 * 86_400_000, artifactMaxRetentionMs: 30 * 86_400_000 });
    const rootId = await spawnRunning(context, 'spawn-root-chk');
    const now = Date.now();

    // Before sealing, agent_result with AGENT_MISSIONS_ENABLED=true explicitly reports latestCheckpoint: null.
    const beforeSeal = AgentResultDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_result', {
      workspaceId: context.record.id, agentId: rootId
    })).data);
    expect(beforeSeal.latestCheckpoint).toBeNull();

    context.repository.appendLog(context.ownerId, context.record.id, rootId, 1, 'event', JSON.stringify({ kind: 'lifecycle', phase: 'started' }), now);

    const redactor = new SecretSnapshotRedactor({ RUNTIME_SNAP: 'snap_exact_secret_value_123456' });
    const diffWithSecrets = [
      '+const snap = "snap_exact_secret_value_123456";',
      '+const auth = "Bearer eyJhbGciOiJIUzI1NiJ9abcdef";',
      '+const api_key = "sk-live-quotedjs123456";',
      '+API_KEY="ghp_quotedenv123456789"',
      "+password: 'supersecret_single_quoted'",
      '+GITHUB_TOKEN=ghp_unquotedprefixed1234',
      '+OPENAI_API_KEY="sk-prefixed-openai-12345"',
      '+"github_token": "ghp_json_prefixed_123456"',
      '+-----BEGIN PRIVATE KEY-----\n+MIIEvgIBADANBgkqhkiG9w0BAQEFAASC\n+-----END PRIVATE KEY-----'
    ].join('\n');

    const summary = context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId: rootId,
      baseHeadOid: BASE_HEAD,
      branch: 'feat/demo',
      statusSummary: 'M app.ts GITHUB_TOKEN=ghp_status_inline_123456',
      unifiedPatch: diffWithSecrets,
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
        lineageRootId: rootId,
        runId: rootId,
        attemptId: agentAttemptIdFor(rootId, 1),
        agentId: rootId,
        generation: 1,
        workspaceId: context.record.id
      }
    });
    expect(Number(summary.eventCursor)).toBeGreaterThan(0);
    // Clamped to 30 days (not 60 days).
    expect(Date.parse(summary.expiresAt) - Date.parse(summary.sealedAt)).toBe(30 * 86_400_000);

    // Every single secret format was redacted before hashing & persistence.
    const verified = context.checkpoints.loadVerified(context.ownerId, summary.checkpointId, now + 1);
    const serialized = JSON.stringify(verified.manifest);
    for (const leaked of [
      'snap_exact_secret_value_123456',
      'eyJhbGciOiJIUzI1NiJ9abcdef',
      'sk-live-quotedjs123456',
      'ghp_quotedenv123456789',
      'supersecret_single_quoted',
      'ghp_unquotedprefixed1234',
      'sk-prefixed-openai-12345',
      'ghp_json_prefixed_123456',
      'MIIEvgIBADANBgkqhkiG9w0BAQEFAASC',
      'ghp_status_inline_123456'
    ]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(verified.manifest.dirtyWork.unifiedPatch).toContain('[REDACTED_SECRET: RUNTIME_SNAP]');
    expect(verified.manifest.dirtyWork.unifiedPatch).toContain('[REDACTED PRIVATE KEY]');
    expect(verified.manifest.dirtyWork.unifiedPatch).toContain('Bearer [REDACTED]');

    // Exposed on agent_result when AGENT_MISSIONS_ENABLED is on.
    const res = AgentResultDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_result', {
      workspaceId: context.record.id, agentId: rootId
    })).data);
    expect(res.latestCheckpoint).toEqual(summary);

    // Delegated child agent seals under the SAME lineageRootId; latestForLineage returns the child's newer checkpoint.
    const childId = await spawnRunning(context, 'spawn-child-chk', rootId);
    const childSummary = context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId: childId,
      baseHeadOid: BASE_HEAD,
      statusSummary: 'M child.ts',
      unifiedPatch: '+child\n',
      hasChanges: true,
      now: now + 5
    });
    expect(childSummary.identity.lineageRootId).toBe(rootId);
    expect(childSummary.lineageCommittedMicros).toBe(1_000);
    expect(context.checkpoints.latestForLineage(context.ownerId, rootId, now + 6)).toEqual(childSummary);

    // Deleting the child's backing artifact causes latestForAgent(child) to return null and
    // latestForLineage(root) to fall back to the surviving root checkpoint (never a dangling artifactId).
    const childArtifactMeta = context.artifacts.metadata(context.ownerId, childSummary.artifactId, now + 6);
    context.artifacts.delete(context.ownerId, childSummary.artifactId, childArtifactMeta.generation);
    expect(context.checkpoints.latestForAgent(context.ownerId, context.record.id, childId, now + 7)).toBeNull();
    expect(context.checkpoints.latestForLineage(context.ownerId, rootId, now + 7)).toEqual(summary);
  });

  it('rolls back artifact creation atomically if checkpoint metadata insert fails (no orphan blob)', async () => {
    const context = setup({ missionsEnabled: true });
    const agentId = await spawnRunning(context, 'spawn-atomic');
    // Force an INSERT failure on agent_checkpoints via a trigger inside the single SQLite transaction.
    context.store.database.exec(`
      CREATE TRIGGER fail_checkpoint_insert BEFORE INSERT ON agent_checkpoints
      BEGIN SELECT RAISE(ABORT, 'forced checkpoint insert failure'); END;
    `);
    expect(() => context.checkpoints.seal({
      principalId: context.ownerId,
      workspace: context.record,
      expectedWorkspaceGeneration: 1,
      agentId,
      baseHeadOid: BASE_HEAD,
      statusSummary: 'M atomic.ts',
      unifiedPatch: '+atomic\n',
      hasChanges: true
    })).toThrow(/forced checkpoint insert failure/);

    // Zero rows in artifacts or agent_checkpoints, and zero orphan files left on disk.
    const artCount = context.store.database.prepare('SELECT COUNT(*) AS count FROM artifacts').get() as { count: number };
    const chkCount = context.store.database.prepare('SELECT COUNT(*) AS count FROM agent_checkpoints').get() as { count: number };
    expect(artCount.count).toBe(0);
    expect(chkCount.count).toBe(0);
    const filesOnDisk = readdirSync(context.artifactsRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile());
    expect(filesOnDisk).toEqual([]);
  });

  it('enforces principal isolation, full row-vs-manifest tamper detection, expired target fencing, and all fail-closed restore preconditions', async () => {
    const context = setup({ missionsEnabled: true });
    const agentId = await spawnRunning(context, 'spawn-fence');
    const now = Date.now();

    // Invalid timestamp rejected on seal and loadVerified.
    expect(() => context.checkpoints.loadVerified(context.ownerId, `chk_${'a'.repeat(24)}`, -1))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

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

    // Cross-principal isolation across loadVerified, latestForAgent, latestForLineage, and targetWorkspace ownership.
    expect(() => context.checkpoints.loadVerified(context.foreignOwnerId, clean.checkpointId, now + 1))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND', status: 404 }));
    expect(context.checkpoints.latestForAgent(context.foreignOwnerId, context.record.id, agentId, now + 1)).toBeNull();
    expect(context.checkpoints.latestForLineage(context.foreignOwnerId, agentId, now + 1)).toBeNull();
    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: context.foreignWorkspace,
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'NOT_FOUND', status: 404 }));

    // Expired checkpoint fails with NOT_FOUND.
    expect(() => context.checkpoints.loadVerified(context.ownerId, clean.checkpointId, now + 100 * 86_400_000))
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

    // Unreaped expired target workspace (status still ACTIVE but expiresAt/hardExpiresAt <= now) fails closed with EXPIRED (410).
    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: { ...context.targetWorkspace, expiresAt: now },
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'EXPIRED', status: 410 }));

    expect(() => context.checkpoints.verifyRestorePreconditions(context.ownerId, {
      checkpointId: clean.checkpointId,
      targetWorkspace: { ...context.targetWorkspace, hardExpiresAt: now },
      expectedWorkspaceGeneration: 1,
      targetHeadOid: BASE_HEAD,
      targetWorkingTreeClean: true,
      now: now + 1
    })).toThrow(expect.objectContaining({ code: 'EXPIRED', status: 410 }));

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

    // Row-vs-manifest divergence on any indexed column fails closed with CONFLICT.
    for (const [column, tamperedValue, originalValue] of [
      ['outcome_unknown', 1, 0],
      ['truncated', 1, 0],
      ['has_changes', 0, 1],
      ['event_cursor', '99999', clean.eventCursor],
      ['lineage_committed_micros', 999_999, clean.lineageCommittedMicros]
    ] as const) {
      context.store.database.prepare(`UPDATE agent_checkpoints SET ${column}=? WHERE checkpoint_id=?`).run(tamperedValue, clean.checkpointId);
      expect(() => context.checkpoints.loadVerified(context.ownerId, clean.checkpointId, now + 1))
        .toThrow(expect.objectContaining({ code: 'CONFLICT', status: 409 }));
      context.store.database.prepare(`UPDATE agent_checkpoints SET ${column}=? WHERE checkpoint_id=?`).run(originalValue, clean.checkpointId);
    }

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
