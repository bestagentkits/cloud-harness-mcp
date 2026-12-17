import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AgentListDataSchema, AgentResultDataSchema, AgentStatusDataSchema, RunnerAgentsConfigSchema, TOOL_SCHEMA_BY_NAME } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentManager, agentVerdict, classifyTerminalReason, type AgentToolExecutor } from '../src/agent-manager.js';
import type { AgentGatewayControl, AgentLeaseGrant, AgentLeaseRevocation } from '../src/agent-gateway-control.js';
import type { AgentLauncher, AgentRuntimeProcess } from '../src/agent-launcher.js';
import { AgentStateRepository, type AgentEffectState } from '../src/agent-state-repository.js';
import { ModelSpendLedger } from '../src/model-spend-ledger.js';
import { agentSessionId } from '../src/agent-session-identity.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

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
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 };

const directories: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close(); } catch { /* ignore */ }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

class FakeGateway implements AgentGatewayControl {
  settledCostByLease = new Map<string, number>();
  async issue(input: Omit<AgentLeaseGrant, 'lease' | 'gatewayBootId'>): Promise<AgentLeaseGrant> {
    return { ...input, lease: `bearer_${'x'.repeat(48)}`, gatewayBootId: 'boot-test' };
  }
  async revokeAndDrain(leaseId: string): Promise<AgentLeaseRevocation | undefined> {
    const costMicros = this.settledCostByLease.get(leaseId);
    if (costMicros === undefined) return undefined;
    return {
      revoked: true,
      gatewayBootId: 'boot-test',
      settlement: {
        leaseId, reason: 'revoked', settledAt: Date.now(), initialInputTokens: 10_000, initialOutputTokens: 2_000,
        initialCostMicros: 1_000_000, costMicros, overrunCostMicros: 0, promptTokens: 10, cacheReadTokens: 0,
        cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, requests: 1, requestsWithoutUsage: 0
      }
    };
  }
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

function setup(options: boolean | { autonomyEnabled?: boolean; sessionPersistenceEnabled?: boolean; maxCostMicrosPerLineage?: number } = true) {
  const opts = typeof options === 'boolean' ? { autonomyEnabled: options } : options;
  const config = RunnerAgentsConfigSchema.parse({
    ...baseConfig,
    autonomyEnabled: opts.autonomyEnabled ?? true,
    sessionPersistenceEnabled: opts.sessionPersistenceEnabled ?? false,
    limits: {
      ...baseConfig.limits,
      ...(opts.maxCostMicrosPerLineage !== undefined ? { maxCostMicrosPerLineage: opts.maxCostMicrosPerLineage } : {})
    }
  });
  const directory = mkdtempSync(join(tmpdir(), 'agent-result-'));
  directories.push(directory);
  const store = new StateStore(join(directory, 'state.db'));
  stores.push(store);
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
  const now = Date.now();
  const record: WorkspaceRecord = {
    id: `ws_${'w'.repeat(24)}`, ownerId, idempotencyKey: 'workspace-key',
    repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
    containerName: 'executor', workspacePath: '/tmp/workspace', environmentId: null, status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
    gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
  };
  store.create(record);
  const repository = new AgentStateRepository(store.database, config.limits);
  const launcher = new FakeLauncher();
  const gateway = new FakeGateway();
  const toolExecutor = vi.fn<AgentToolExecutor>(async () => ({ ok: true as const, message: 'ok', data: { content: 'ok' }, truncated: false }));
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway, toolExecutor,
    spendLedger: new ModelSpendLedger(store.database, { log: vi.fn() })
  });
  return { store, record, repository, launcher, gateway, manager, toolExecutor };
}

type Context = ReturnType<typeof setup>;

async function spawnRunning(
  context: Context,
  idempotencyKey = 'spawn-key',
  overrides: { maxCostMicros?: number; parentAgentId?: string; continueFrom?: string } = {}
): Promise<string> {
  const { manager, record, repository } = context;
  const response = await manager.dispatch(record.ownerId, record, 'agent_spawn', {
    workspaceId: record.id, prompt: 'inspect the repository', idempotencyKey, profileId: 'default',
    proxyOperations: ['files_read', 'files_write'], ttlSeconds: 30, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: overrides.maxCostMicros ?? 1_000_000,
    ...(overrides.parentAgentId ? { parentAgentId: overrides.parentAgentId } : {}),
    ...(overrides.continueFrom ? { continueFrom: overrides.continueFrom } : {})
  });
  const agentId = (response.data as { agentId: string }).agentId;
  await vi.waitFor(() => expect(repository.findAgent(record.ownerId, record.id, agentId)?.status).toBe('RUNNING'));
  return agentId;
}

async function finish(context: Context, index: number, agentId: string, state: string, error?: string): Promise<void> {
  context.launcher.outputs[index]!.write(`${JSON.stringify({ type: 'terminal', state, usage, ...(error !== undefined ? { error } : {}) })}\n`);
  await vi.waitFor(() => expect(context.repository.findAgent(context.record.ownerId, context.record.id, agentId)?.status).toBe(state));
}

/** Has the runtime ask the runner for one proxied call, and waits until its ledger entry settles. */
async function callTool(context: Context, index: number, requestId: string, operation: 'files_read' | 'files_write', settled = true): Promise<void> {
  const input = operation === 'files_read' ? { path: 'README.md' } : { path: 'out.txt', content: 'x' };
  context.launcher.outputs[index]!.write(`${JSON.stringify({ type: 'tool_request', requestId, toolCallId: requestId, operation, input })}\n`);
  await vi.waitFor(() => {
    const row = context.store.database.prepare('SELECT state FROM agent_effects WHERE request_id=?').get(requestId) as { state: string } | undefined;
    expect(row).toBeDefined();
    if (settled) expect(['APPLIED', 'REJECTED', 'UNKNOWN']).toContain(row!.state);
  });
}

async function result(context: Context, agentId: string): Promise<Record<string, unknown>> {
  const response = await context.manager.dispatch(context.record.ownerId, context.record, 'agent_result', { workspaceId: context.record.id, agentId });
  expect(response.ok).toBe(true);
  return AgentResultDataSchema.parse(response.data) as Record<string, unknown>;
}

describe('agent_result', () => {
  it('is an agent operation with the agent_status lookup', () => {
    expect(AgentManager.isPublicOperation('agent_result')).toBe(true);
    const workspaceId = `ws_${'w'.repeat(24)}`;
    expect(() => TOOL_SCHEMA_BY_NAME.agent_result.parse({ workspaceId })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_result.parse({ workspaceId, idempotencyKey: 'spawn-key-1234' })).not.toThrow();
  });

  it('is refused while the autonomy flag is off', async () => {
    const context = setup(false);
    const agentId = await spawnRunning(context);
    await expect(context.manager.dispatch(context.record.ownerId, context.record, 'agent_result', { workspaceId: context.record.id, agentId }))
      .rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });

  it('reports a running agent as not ready without an outcome', async () => {
    const context = setup();
    const agentId = await spawnRunning(context);
    const data = await result(context, agentId);
    expect(data).toMatchObject({ agentId, status: 'RUNNING', ready: false, outcome: null, nextAction: 'WAIT', terminalReasonCode: null, terminalAt: null, durationMs: null });
    const status = AgentStatusDataSchema.parse((await context.manager.dispatch(context.record.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId })).data);
    expect(status).toMatchObject({ agentId, status: 'RUNNING', terminalReasonCode: null });
  });

  it('reports a successful run as UNVERIFIED, never VERIFIED, and counts reads apart from mutations', async () => {
    const context = setup();
    const agentId = await spawnRunning(context);
    await callTool(context, 0, 'toolu_read', 'files_read');
    await callTool(context, 0, 'toolu_write', 'files_write');
    await finish(context, 0, agentId, 'SUCCEEDED');
    const data = await result(context, agentId);
    expect(data).toMatchObject({
      status: 'SUCCEEDED', ready: true, outcome: 'UNVERIFIED', nextAction: 'NONE', terminalReasonCode: null, outcomeUnknown: false,
      evidence: { effects: { intent: 0, dispatched: 0, applied: 1, rejected: 0, unknown: 0 }, reads: 1 }
    });
    const status = AgentStatusDataSchema.parse((await context.manager.dispatch(context.record.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId })).data);
    expect(status).toMatchObject({ status: 'SUCCEEDED', terminalReasonCode: null });
    expect(data.durationMs).toEqual(expect.any(Number));
    expect(data.usage).toMatchObject({ inputTokens: expect.any(Number) });
  });

  it('does not count a read as a workspace change when the run fails', async () => {
    const context = setup();
    const agentId = await spawnRunning(context);
    await callTool(context, 0, 'toolu_read', 'files_read');
    await finish(context, 0, agentId, 'FAILED');
    expect(await result(context, agentId)).toMatchObject({
      outcome: 'FAILED', nextAction: 'INSPECT_LOGS', evidence: { effects: { applied: 0 }, reads: 1 }
    });
  });

  it('does not ask to reconcile a read the run left in flight', async () => {
    const context = setup();
    const agentId = await spawnRunning(context);
    context.toolExecutor.mockImplementationOnce(async ({ signal }) => await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    await callTool(context, 0, 'toolu_read', 'files_read', false);
    await context.manager.dispatch(context.record.ownerId, context.record, 'agent_cancel', { workspaceId: context.record.id, agentId });
    await vi.waitFor(() => expect(context.repository.findAgent(context.record.ownerId, context.record.id, agentId)?.status).toBe('CANCELLED'));
    expect(await result(context, agentId)).toMatchObject({ outcome: 'FAILED', nextAction: 'NONE', outcomeUnknown: false });
  });

  it('separates a failed run that changed the workspace from one whose write was refused', async () => {
    const context = setup();
    const partial = await spawnRunning(context, 'spawn-key-partial');
    await callTool(context, 0, 'toolu_write', 'files_write');
    await finish(context, 0, partial, 'FAILED');
    expect(await result(context, partial)).toMatchObject({ outcome: 'PARTIAL', nextAction: 'INSPECT_LOGS' });

    const untouched = await spawnRunning(context, 'spawn-key-untouched');
    context.toolExecutor.mockResolvedValueOnce({ ok: false, message: 'refused', error: { code: 'INVALID_INPUT', message: 'refused', retryable: false }, truncated: false });
    await callTool(context, 1, 'toolu_write', 'files_write');
    await finish(context, 1, untouched, 'FAILED');
    expect(await result(context, untouched)).toMatchObject({ outcome: 'FAILED', evidence: { effects: { applied: 0 } } });
  });

  it('never reports a run with an unknown write as done, before or after compaction', async () => {
    const context = setup();
    const agentId = await spawnRunning(context);
    context.toolExecutor.mockRejectedValueOnce(new Error('executor connection lost'));
    await callTool(context, 0, 'toolu_write', 'files_write');
    await finish(context, 0, agentId, 'SUCCEEDED');
    expect(await result(context, agentId)).toMatchObject({ outcome: 'UNKNOWN_EFFECTS', nextAction: 'RECONCILE_EFFECTS', outcomeUnknown: true });

    const { store, record, repository } = context;
    store.updateFenced(record.id, record.generation, ['ACTIVE'], { status: 'CLOSED' });
    expect(repository.compactClosedWorkspace(record.ownerId, record.id, record.generation, Date.now() + 2_000)).toBe(1);
    expect(await result(context, agentId)).toMatchObject({
      status: 'SUCCEEDED', ready: true, outcome: null, terminalReasonCode: null, lineageSpend: null, outcomeUnknown: true, evidence: null, compacted: true
    });
  });

  it('reports one canonical session and four separate continuity claims, and keeps the session on the tombstone', async () => {
    const context = setup();
    const agentId = await spawnRunning(context);
    const status = async () => AgentStatusDataSchema.parse((await context.manager.dispatch(context.record.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId })).data);
    const sessionId = agentSessionId(context.record.ownerId, agentId);
    expect(await status()).toMatchObject({
      sessionId,
      continuity: { sessionPersisted: false, sessionContinuable: false, runResumable: false, attemptRecoverable: false }
    });
    expect(agentSessionId('another-owner', agentId)).not.toBe(sessionId);
    await finish(context, 0, agentId, 'SUCCEEDED');

    const { store, record, repository } = context;
    store.updateFenced(record.id, record.generation, ['ACTIVE'], { status: 'CLOSED' });
    expect(repository.compactClosedWorkspace(record.ownerId, record.id, record.generation, Date.now() + 2_000)).toBe(1);
    expect(await status()).toMatchObject({ compacted: true, sessionId });
  });

  it('tracks cumulative lineageSpend across delegated children and enforces maxCostMicrosPerLineage', async () => {
    const context = setup({ maxCostMicrosPerLineage: 1_000 });
    const rootId = await spawnRunning(context, 'spawn-root-lineage', { maxCostMicros: 400 });
    const childId = await spawnRunning(context, 'spawn-child-lineage', { parentAgentId: rootId, maxCostMicros: 500 });

    const rootStatus = AgentStatusDataSchema.parse((await context.manager.dispatch(context.record.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId: rootId })).data);
    expect(rootStatus).toMatchObject({
      lineageSpend: {
        lineageRootId: rootId, settledMicros: 0, reservedMicros: 900, unreconciledMicros: 0,
        committedMicros: 900, limitMicros: 1_000, remainingMicros: 100
      }
    });

    const childResult = await result(context, childId);
    expect(childResult).toMatchObject({
      lineageSpend: {
        lineageRootId: rootId, settledMicros: 0, reservedMicros: 900, unreconciledMicros: 0,
        committedMicros: 900, limitMicros: 1_000, remainingMicros: 100
      }
    });

    // A grandchild requesting 101 micros exceeds the 100-micro headroom and is refused before creation.
    await expect(context.manager.dispatch(context.record.ownerId, context.record, 'agent_spawn', {
      workspaceId: context.record.id, prompt: 'grandchild', idempotencyKey: 'spawn-grandchild-over',
      profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: 262_144,
      maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 101, parentAgentId: childId
    })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', status: 429, retryable: false });
    await expect(context.manager.dispatch(context.record.ownerId, context.record, 'agent_status', {
      workspaceId: context.record.id, idempotencyKey: 'spawn-grandchild-over'
    })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('never resets cumulative lineage spend on continuation and rejects conflicting parent/continuation lineages', async () => {
    const context = setup({ sessionPersistenceEnabled: true, maxCostMicrosPerLineage: 1_000 });
    const rootId = await spawnRunning(context, 'spawn-cont-root', { maxCostMicros: 600 });
    const rootRecord = context.repository.findAgent(context.record.ownerId, context.record.id, rootId)!;
    context.gateway.settledCostByLease.set(rootRecord.gatewayLeaseId, 450);
    await finish(context, 0, rootId, 'SUCCEEDED');

    // Settled root cost (450) carries into the continuation: 551 micros is refused, 550 micros fits.
    await expect(context.manager.dispatch(context.record.ownerId, context.record, 'agent_spawn', {
      workspaceId: context.record.id, prompt: 'continue over cap', idempotencyKey: 'spawn-cont-over',
      profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: 262_144,
      maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 551, continueFrom: rootId
    })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', status: 429, retryable: false });

    const contId = await spawnRunning(context, 'spawn-cont-ok', { continueFrom: rootId, maxCostMicros: 550 });
    expect(await result(context, contId)).toMatchObject({
      lineageSpend: {
        lineageRootId: rootId, settledMicros: 450, reservedMicros: 550, unreconciledMicros: 0,
        committedMicros: 1_000, limitMicros: 1_000, remainingMicros: 0
      }
    });

    // A separate lineage's root cannot be combined as parentAgentId with rootId's continuation.
    const otherRoot = await spawnRunning(context, 'spawn-other-root', { maxCostMicros: 100 });
    const contRecord = context.repository.findAgent(context.record.ownerId, context.record.id, contId)!;
    context.gateway.settledCostByLease.set(contRecord.gatewayLeaseId, 50);
    await finish(context, 1, contId, 'SUCCEEDED');
    await expect(context.manager.dispatch(context.record.ownerId, context.record, 'agent_spawn', {
      workspaceId: context.record.id, prompt: 'mixed lineages', idempotencyKey: 'spawn-mixed-lineage',
      profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: 262_144,
      maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 100, parentAgentId: otherRoot, continueFrom: contId
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('preserves session lineageRoot isolation for continued children and handles >64-hop chains without resetting spend', async () => {
    const context = setup({ sessionPersistenceEnabled: true, maxCostMicrosPerLineage: 1_000 });
    const rootId = await spawnRunning(context, 'spawn-deep-root', { maxCostMicros: 100 });
    const childId = await spawnRunning(context, 'spawn-deep-child', { parentAgentId: rootId, maxCostMicros: 100 });
    const childRecord = context.repository.findAgent(context.record.ownerId, context.record.id, childId)!;
    context.gateway.settledCostByLease.set(childRecord.gatewayLeaseId, 100);
    await finish(context, 1, childId, 'SUCCEEDED');

    // Continuing a delegated child charges to root's spend lineage while keeping session lineageRoot at childId.
    const childContId = await spawnRunning(context, 'spawn-deep-child-cont', { continueFrom: childId, maxCostMicros: 100 });
    expect(context.repository.lineageRoot(childContId)).toBe(childId);
    expect(await result(context, childContId)).toMatchObject({
      lineageSpend: { lineageRootId: rootId, settledMicros: 100, reservedMicros: 200, committedMicros: 300, limitMicros: 1_000, remainingMicros: 700 }
    });

    // Build a 70-hop chain directly through reserveSpawn + spendLedger (testing O(1) persisted lineage_root_id)
    // and confirm cumulative spend never resets past 64 hops.
    const ledger = new ModelSpendLedger(context.store.database, { log: vi.fn() });
    let parentId = childContId;
    const now = Date.now();
    for (let hop = 0; hop < 70; hop += 1) {
      const nextId = `agent_${String(hop + 1).padStart(24, '0')}`;
      const leaseId = `lease_deep_${String(hop + 1).padStart(16, '0')}`;
      context.repository.reserveSpawn({
        id: nextId,
        ownerId: context.record.ownerId,
        workspaceId: context.record.id,
        workspaceGeneration: context.record.generation,
        parentAgentId: parentId,
        idempotencyKey: `deep-hop-key-${hop}`,
        payloadHash: `hash-${hop}`,
        promptHash: `prompt-${hop}`,
        profileId: 'default',
        proxyOperations: ['files_read'],
        budget: { ttlSeconds: 30, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 10 },
        containerName: `ch-deep-${hop}`,
        networkName: `ch-deep-net-${hop}`,
        gatewayLeaseId: leaseId,
        now,
        expiresAt: now + 30_000,
        lookupSpendLineageRoot: (id) => ledger.find(id)?.lineageRootId ?? null,
        admit: ({ lineageRootId }) => {
          ledger.admit({
            leaseId,
            principalId: context.record.ownerId,
            profileKey: 'static:default',
            revisionId: null,
            agentId: nextId,
            lineageRootId,
            lineageLimitMicros: 1_000,
            workspaceId: context.record.id,
            reservedMicros: 10,
            now
          });
        }
      });
      // Move nextId to RUNNING and complete the previous hop so active capacity stays bounded.
      context.repository.transitionStatus({
        ownerId: context.record.ownerId, workspaceId: context.record.id, agentId: nextId, generation: 1,
        expectedStatuses: ['SPAWNING'], status: 'RUNNING', now
      });
      if (parentId !== childContId) {
        context.repository.transitionStatus({
          ownerId: context.record.ownerId, workspaceId: context.record.id, agentId: parentId, generation: 1,
          expectedStatuses: ['RUNNING'], status: 'CANCELLING', now
        });
        context.repository.transitionStatus({
          ownerId: context.record.ownerId, workspaceId: context.record.id, agentId: parentId, generation: 1,
          expectedStatuses: ['CANCELLING'], status: 'SUCCEEDED', now
        });
      }
      ledger.markIssuing(leaseId);
      ledger.settle(leaseId, {
        revoked: true,
        gatewayBootId: 'boot-test',
        settlement: {
          leaseId, reason: 'revoked', settledAt: now, initialInputTokens: 100, initialOutputTokens: 100,
          initialCostMicros: 10, costMicros: 1, overrunCostMicros: 0, promptTokens: 1, cacheReadTokens: 0,
          cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0, requests: 1, requestsWithoutUsage: 0
        }
      }, now);
      parentId = nextId;
    }
    // 70 hops × 1 settled micro + 300 from root/child/childCont = 370 committed under rootId (never reset at hop 64).
    expect(ledger.lineageTotals(context.record.ownerId, rootId)).toEqual({
      settledMicros: 170, reservedMicros: 200, unreconciledMicros: 0, committedMicros: 370
    });
    expect(context.repository.spendLineageRoot(context.record.ownerId, context.record.id, parentId, (id) => ledger.find(id)?.lineageRootId ?? null)).toBe(rootId);
  });

  it('clamps remainingMicros to zero on overrun settlement, serializes concurrent spawns, and allows idempotent replay at ceiling', async () => {
    const context = setup({ maxCostMicrosPerLineage: 500 });
    const rootId = await spawnRunning(context, 'spawn-race-root', { maxCostMicros: 300 });

    // Two concurrent children each requesting 200 micros race for 200 micros of headroom: exactly one wins.
    const [first, second] = await Promise.allSettled([
      context.manager.dispatch(context.record.ownerId, context.record, 'agent_spawn', {
        workspaceId: context.record.id, prompt: 'race-a', idempotencyKey: 'spawn-race-a',
        profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: 262_144,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 200, parentAgentId: rootId
      }),
      context.manager.dispatch(context.record.ownerId, context.record, 'agent_spawn', {
        workspaceId: context.record.id, prompt: 'race-b', idempotencyKey: 'spawn-race-b',
        profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: 262_144,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 200, parentAgentId: rootId
      })
    ]);
    const fulfilled = [first, second].filter((entry) => entry.status === 'fulfilled');
    const rejected = [first, second].filter((entry) => entry.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'LIMIT_EXCEEDED', status: 429 });

    // Replaying the winning key while committed === 500/500 succeeds idempotently without double-charging.
    const winnerKey = first.status === 'fulfilled' ? 'spawn-race-a' : 'spawn-race-b';
    const winnerPrompt = first.status === 'fulfilled' ? 'race-a' : 'race-b';
    const replay = await context.manager.dispatch(context.record.ownerId, context.record, 'agent_spawn', {
      workspaceId: context.record.id, prompt: winnerPrompt, idempotencyKey: winnerKey,
      profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: 262_144,
      maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 200, parentAgentId: rootId
    });
    expect(replay.data).toMatchObject({ replayed: true });

    // Overrun settlement past limitMicros clamps remainingMicros to 0 on status and result.
    const rootRecord = context.repository.findAgent(context.record.ownerId, context.record.id, rootId)!;
    context.gateway.settledCostByLease.set(rootRecord.gatewayLeaseId, 650);
    await finish(context, 0, rootId, 'SUCCEEDED');
    const overrunResult = await result(context, rootId);
    expect(overrunResult).toMatchObject({
      lineageSpend: { lineageRootId: rootId, settledMicros: 650, limitMicros: 500, remainingMicros: 0 }
    });
  });

  it('exposes classified terminalReasonCode across agent_status, agent_list and agent_result', async () => {
    const context = setup();
    const agentId = await spawnRunning(context, 'spawn-key-reason-code');
    await finish(context, 0, agentId, 'LIMIT_EXCEEDED', 'model_input_budget_exhausted: input tokens budget exhausted: requested 900, remaining 10');

    const status = AgentStatusDataSchema.parse((await context.manager.dispatch(context.record.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId })).data);
    expect(status).toMatchObject({ status: 'LIMIT_EXCEEDED', terminalReasonCode: 'GATEWAY_BUDGET_REFUSED' });

    const listed = AgentListDataSchema.parse((await context.manager.dispatch(context.record.ownerId, context.record, 'agent_list', { workspaceId: context.record.id })).data);
    expect(listed.agents.find((entry) => entry.agentId === agentId)).toMatchObject({ terminalReasonCode: 'GATEWAY_BUDGET_REFUSED' });

    expect(await result(context, agentId)).toMatchObject({
      status: 'LIMIT_EXCEEDED', outcome: 'FAILED', nextAction: 'RAISE_BUDGET', terminalReasonCode: 'GATEWAY_BUDGET_REFUSED'
    });
  });
});

describe('classifyTerminalReason', () => {
  it('returns null for non-terminal statuses, SUCCEEDED runs, and empty reasons', () => {
    for (const status of ['SPAWNING', 'RUNNING', 'CANCELLING'] as const) {
      expect(classifyTerminalReason({ status, terminalReason: 'agent TTL expired' })).toBeNull();
    }
    expect(classifyTerminalReason({ status: 'SUCCEEDED', terminalReason: 'agent succeeded' })).toBeNull();
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: null })).toBeNull();
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: '' })).toBeNull();
  });

  it('classifies each named runner/worker terminal literal and gateway budget refusal under its valid status', () => {
    expect(classifyTerminalReason({ status: 'TIMED_OUT', terminalReason: 'agent TTL expired' })).toBe('TTL_EXPIRED');
    expect(classifyTerminalReason({ status: 'TIMED_OUT', terminalReason: 'agent deadline exceeded' })).toBe('TTL_EXPIRED');

    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'agent output byte budget is exhausted' })).toBe('OUTPUT_BYTES_EXHAUSTED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'agent log event exceeds configured size' })).toBe('OUTPUT_BYTES_EXHAUSTED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'output byte limit exceeded' })).toBe('OUTPUT_BYTES_EXHAUSTED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'event byte limit exceeded' })).toBe('OUTPUT_BYTES_EXHAUSTED');

    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'agent usage record budget exhausted' })).toBe('USAGE_RECORDS_EXHAUSTED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'durable agent session exceeded its size limit or a session byte budget' })).toBe('SESSION_SIZE_EXCEEDED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'agent session storage exceeded its size limit' })).toBe('SESSION_SIZE_EXCEEDED');

    for (const gatewayReason of [
      'budget_exceeded: request denied',
      'model_budget_exhausted',
      'model_input_budget_exhausted',
      'model_output_budget_exhausted',
      'model_cost_budget_exhausted',
      'Model input budget exhausted',
      'model gateway: input tokens budget exhausted: requested 900, remaining 10'
    ]) {
      expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: gatewayReason })).toBe('GATEWAY_BUDGET_REFUSED');
      expect(classifyTerminalReason({ status: 'FAILED', terminalReason: gatewayReason })).toBe('GATEWAY_BUDGET_REFUSED');
    }

    expect(classifyTerminalReason({ status: 'INTERRUPTED', terminalReason: 'agent runtime exited before terminal record (1)' })).toBe('RUNTIME_EXITED');
    expect(classifyTerminalReason({ status: 'INTERRUPTED', terminalReason: 'agent runtime failed' })).toBe('RUNTIME_EXITED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'runner stopping' })).toBe('RUNNER_STOPPING');
    expect(classifyTerminalReason({ status: 'INTERRUPTED', terminalReason: 'runner restart interrupted agent execution' })).toBe('RUNNER_RESTART');
  });

  it('classifies a provider failure the runtime named after its retries, only on FAILED', () => {
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: 'model provider rate limited: 429 Rate limit reached for requests' })).toBe('PROVIDER_RATE_LIMITED');
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: 'model provider unavailable: 503 Service Unavailable' })).toBe('PROVIDER_TRANSIENT');
    // A provider failure is never a budget limit, and the prefix means nothing under another status.
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'model provider rate limited: 429 Too Many Requests' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'model provider unavailable: 503' })).toBe('UNCLASSIFIED');
    // Wrapped prose does not match: the prefix must start the reason.
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: 'tool said: model provider rate limited: 429' })).toBe('UNCLASSIFIED');
    // Waiting or a different model fixes throttling; a larger budget does not.
    const none: Record<AgentEffectState, number> = { INTENT: 0, DISPATCHED: 0, APPLIED: 0, REJECTED: 0, UNKNOWN: 0 };
    for (const terminalReason of ['model provider rate limited: 429 Too Many Requests', 'model provider unavailable: 503 Service Unavailable']) {
      expect(agentVerdict({ status: 'FAILED', outcomeUnknown: false, terminalReason }, none, false)).toEqual({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
    }
  });

  it('rejects status-mismatched cancel text and wrapped upstream prose so callers cannot spoof codes', () => {
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'agent TTL expired' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'runner restart planned' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'agent runtime failed' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'cancelled after output byte limit exceeded' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'user cancelled after budget_exceeded note' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: 'upstream said: output byte limit exceeded' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: '413 model_bound_exceeded: output byte limit exceeded' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: 'runner stopping' })).toBe('UNCLASSIFIED');
  });

  it('returns UNCLASSIFIED for non-runner errors and uncoded worker limits rather than guessing', () => {
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: '429 Rate limit reached for requests' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: '413 model_bound_exceeded' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'event count limit exceeded' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'model output token limit exceeded' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'LIMIT_EXCEEDED', terminalReason: 'tool result exceeds job byte limit' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'CANCELLED', terminalReason: 'cancelled by owner' })).toBe('UNCLASSIFIED');
    expect(classifyTerminalReason({ status: 'FAILED', terminalReason: 'docker launch failed' })).toBe('UNCLASSIFIED');
  });
});

describe('agentVerdict', () => {
  const none: Record<AgentEffectState, number> = { INTENT: 0, DISPATCHED: 0, APPLIED: 0, REJECTED: 0, UNKNOWN: 0 };

  it('maps each terminal state to an outcome and next action', () => {
    const verdict = (status: Parameters<typeof agentVerdict>[0]['status'], effects = none, continuable = false, outcomeUnknown = false, terminalReason: string | null = null) =>
      agentVerdict({ status, outcomeUnknown, terminalReason }, effects, continuable);
    expect(verdict('SUCCEEDED')).toEqual({ outcome: 'UNVERIFIED', nextAction: 'NONE' });
    expect(verdict('SUCCEEDED', none, false, true)).toEqual({ outcome: 'UNKNOWN_EFFECTS', nextAction: 'RECONCILE_EFFECTS' });
    expect(verdict('CANCELLED', { ...none, DISPATCHED: 1 })).toEqual({ outcome: 'UNKNOWN_EFFECTS', nextAction: 'RECONCILE_EFFECTS' });
    expect(verdict('LIMIT_EXCEEDED', { ...none, APPLIED: 2 }, false, false, 'model gateway: input tokens budget exhausted: requested 900, remaining 10'))
      .toEqual({ outcome: 'PARTIAL', nextAction: 'RAISE_BUDGET' });
    expect(verdict('LIMIT_EXCEEDED', none, false, false, 'cost budget exhausted: requested 4000, remaining 0')).toEqual({ outcome: 'FAILED', nextAction: 'RAISE_BUDGET' });
    expect(verdict('LIMIT_EXCEEDED', none, false, false, 'agent output byte budget is exhausted')).toEqual({ outcome: 'FAILED', nextAction: 'RAISE_BUDGET' });
    expect(verdict('LIMIT_EXCEEDED', none, false, false, 'output byte limit exceeded')).toEqual({ outcome: 'FAILED', nextAction: 'RAISE_BUDGET' });
    expect(verdict('LIMIT_EXCEEDED', none, false, false, 'agent usage record budget exhausted')).toEqual({ outcome: 'FAILED', nextAction: 'RAISE_BUDGET' });
    // Provider throttling, a per-request bound and an unclassified limit are not fixed by a larger budget.
    expect(verdict('LIMIT_EXCEEDED', none, false, false, '429 Rate limit reached for requests')).toEqual({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
    expect(verdict('LIMIT_EXCEEDED', none, false, false, '413 model_bound_exceeded')).toEqual({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
    expect(verdict('LIMIT_EXCEEDED')).toEqual({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
    expect(verdict('TIMED_OUT')).toEqual({ outcome: 'FAILED', nextAction: 'RAISE_BUDGET' });
    expect(verdict('INTERRUPTED', none, true)).toEqual({ outcome: 'FAILED', nextAction: 'CONTINUE' });
    expect(verdict('INTERRUPTED')).toEqual({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
    expect(verdict('CANCELLED', { ...none, APPLIED: 1 })).toEqual({ outcome: 'PARTIAL', nextAction: 'NONE' });
    expect(verdict('FAILED')).toEqual({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
  });

  it('never produces VERIFIED or BLOCKED', () => {
    for (const status of ['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED'] as const) {
      for (const effects of [none, { ...none, APPLIED: 1 }, { ...none, UNKNOWN: 1 }]) {
        for (const continuable of [false, true]) {
          expect(['VERIFIED', 'BLOCKED']).not.toContain(agentVerdict({ status, outcomeUnknown: false, terminalReason: null }, effects, continuable).outcome);
        }
      }
    }
  });
});
