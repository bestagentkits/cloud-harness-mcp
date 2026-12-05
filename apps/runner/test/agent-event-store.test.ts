import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AgentEventsDataSchema, GateDecisionSchema, RunnerAgentsConfigSchema, type GateDecision } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_GOVERNANCE_PORTS_VERSION } from '../src/agent-governance/ports.js';
import { AgentEventStore, agentAttemptIdFor, agentEventIdFor } from '../src/agent-event-store.js';
import type { AgentGatewayControl, AgentLeaseGrant } from '../src/agent-gateway-control.js';
import type { AgentLauncher, AgentRuntimeProcess } from '../src/agent-launcher.js';
import { AgentManager, type AgentToolExecutor } from '../src/agent-manager.js';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { ModelSpendLedger } from '../src/model-spend-ledger.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

const baseConfig = {
  image: 'cloud-harness-agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
    maxProxyOperations: ['files_read']
  }],
  limits: {
    minTtlSeconds: 30,
    maxTtlSeconds: 3_600,
    retentionSeconds: 1,
    maxLogBytesPerAgent: 2_048,
    maxLogEventsPerAgent: 100
  }
};

function makeGateDecision(detail = 'allowed read action'): GateDecision {
  return GateDecisionSchema.parse({
    version: 1,
    decision: 'ALLOW',
    reasonCode: 'RULE_ALLOW',
    reasons: [{ code: 'RULE_ALLOW', source: 'global', detail }],
    matchedRules: ['global:read:allow'],
    actionClass: 'read',
    policy: {
      globalRevisionId: null,
      globalSource: 'default',
      projectId: null,
      projectRevisionId: null,
      projectSource: 'none'
    },
    inputFingerprint: 'a'.repeat(64),
    advisor: {
      required: false,
      consulted: false,
      effect: null,
      decisionId: null,
      risk: null,
      confidence: null,
      fallbackReason: null,
      fallback: null,
      minConfidence: null
    },
    approval: { ttlSeconds: 3_600, approverRoles: ['owner'] }
  });
}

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
    return { ...input, lease: `bearer_${'x'.repeat(48)}`, gatewayBootId: 'boot-events' };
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

function setup(options: {
  eventsV2Enabled?: boolean;
  maxLogBytesPerAgent?: number;
  maxLogEventsPerAgent?: number;
  maxLogEventBytes?: number;
} = {}) {
  const config = RunnerAgentsConfigSchema.parse({
    ...baseConfig,
    eventsV2Enabled: options.eventsV2Enabled ?? true,
    limits: {
      ...baseConfig.limits,
      ...(options.maxLogBytesPerAgent !== undefined ? { maxLogBytesPerAgent: options.maxLogBytesPerAgent } : {}),
      ...(options.maxLogEventsPerAgent !== undefined ? { maxLogEventsPerAgent: options.maxLogEventsPerAgent } : {}),
      ...(options.maxLogEventBytes !== undefined ? { maxLogEventBytes: options.maxLogEventBytes } : {})
    }
  });
  const directory = mkdtempSync(join(tmpdir(), 'agent-events-'));
  directories.push(directory);
  const store = new StateStore(join(directory, 'state.db'));
  stores.push(store);
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner-a' });
  const foreignOwnerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner-b' });
  const now = Date.now();
  const record: WorkspaceRecord = {
    id: `ws_${'e'.repeat(24)}`, ownerId, idempotencyKey: 'ws-events-key',
    repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
    containerName: 'executor', workspacePath: '/tmp/workspace', environmentId: null, status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
    gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
  };
  const otherWorkspace: WorkspaceRecord = {
    ...record,
    id: `ws_${'f'.repeat(24)}`,
    idempotencyKey: 'ws-other-key',
    containerName: 'executor-2'
  };
  store.create(record);
  store.create(otherWorkspace);
  const repository = new AgentStateRepository(store.database, config.limits);
  const eventStore = new AgentEventStore(repository);
  const spendLedger = new ModelSpendLedger(store.database, { log: vi.fn() });
  const launcher = new FakeLauncher();
  const toolExecutor = vi.fn<AgentToolExecutor>(async () => ({ ok: true as const, message: 'ok', data: {}, truncated: false }));
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway: new FakeGateway(), toolExecutor, spendLedger, eventStore
  });
  return { store, record, otherWorkspace, ownerId, foreignOwnerId, repository, eventStore, launcher, manager };
}

async function spawnRunning(
  context: ReturnType<typeof setup>,
  key = 'spawn-events',
  options: { maxOutputBytes?: number; parentAgentId?: string } = {}
): Promise<string> {
  const response = await context.manager.dispatch(context.ownerId, context.record, 'agent_spawn', {
    workspaceId: context.record.id, prompt: 'run', idempotencyKey: key, profileId: 'default',
    proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes: options.maxOutputBytes ?? 4_096,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
    ...(options.parentAgentId ? { parentAgentId: options.parentAgentId } : {})
  });
  const agentId = (response.data as { agentId: string }).agentId;
  await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, context.record.id, agentId)?.status).toBe('RUNNING'));
  return agentId;
}

describe('AgentEventStore and agent_events (#416)', () => {
  it('refuses agent_events with NOT_SUPPORTED while AGENT_EVENTS_V2 is off', async () => {
    const context = setup({ eventsV2Enabled: false });
    const agentId = await spawnRunning(context);
    await expect(context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId
    })).rejects.toMatchObject({ code: 'NOT_SUPPORTED', status: 400 });
  });

  it('implements the versioned EventStore port without charging agent max_output_bytes or touching AgentTraceStore', async () => {
    const context = setup({ maxLogEventBytes: 1_024 });
    expect(context.eventStore.contractVersion).toBe(AGENT_GOVERNANCE_PORTS_VERSION);
    // Minimum maxOutputBytes (1024): fill 900 bytes of runtime output, then append >400 bytes via EventStore.
    // Governance appends must never terminate or charge the agent's output byte budget.
    const agentId = await spawnRunning(context, 'spawn-tiny-budget', { maxOutputBytes: 1_024 });
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'stderr', 'a'.repeat(900), Date.now());
    const beforeUsage = context.repository.usage(context.ownerId, context.record.id, agentId, 1);

    context.eventStore.append({
      principalId: context.ownerId,
      runId: agentId,
      type: 'policy.gate',
      decision: makeGateDecision('x'.repeat(280)),
      occurredAt: Date.now()
    });
    context.eventStore.append({
      principalId: context.ownerId,
      runId: agentId,
      type: 'policy.gate.second',
      occurredAt: Date.now()
    });
    expect(context.repository.usage(context.ownerId, context.record.id, agentId, 1).outputBytes).toBe(beforeUsage.outputBytes);

    // Enforces maxLogEventBytes (413 LIMIT_EXCEEDED) on oversized system events.
    expect(() => context.repository.appendSystemEvent(
      context.ownerId, context.record.id, agentId, 1, 'gate_decision', JSON.stringify({ text: 'z'.repeat(1_200) }), Date.now()
    )).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED', status: 413 }));

    // Foreign principal cannot append to another owner's agent.
    expect(() => context.eventStore.append({
      principalId: context.foreignOwnerId,
      runId: agentId,
      type: 'policy.gate',
      occurredAt: Date.now()
    })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));

    // AgentTraceStore tables remain completely untouched (0 rows written by AgentEventStore).
    const traceRows = context.store.database.prepare('SELECT COUNT(*) AS count FROM agent_traces').get() as { count: number };
    const spanRows = context.store.database.prepare('SELECT COUNT(*) AS count FROM agent_trace_spans').get() as { count: number };
    expect(traceRows.count).toBe(0);
    expect(spanRows.count).toBe(0);
  });

  it('redacts secrets in JSON payloads without corrupting structured JSON and validates append inputs', async () => {
    const context = setup();
    const agentId = await spawnRunning(context, 'spawn-redaction');
    const now = Date.now();

    // Reject invalid timestamps and empty/oversized event types before persistence so reads never 500.
    for (const badTime of [-1, Number.NaN, 1.5, 8_640_000_000_000_001]) {
      expect(() => context.eventStore.append({
        principalId: context.ownerId, runId: agentId, type: 'policy.gate', occurredAt: badTime
      })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
    for (const badType of ['', '   ', 't'.repeat(129)]) {
      expect(() => context.eventStore.append({
        principalId: context.ownerId, runId: agentId, type: badType, occurredAt: now
      })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }

    // Inline key=value secret, Bearer token, and quoted JSON key/value secret all redact cleanly
    // without breaking the surrounding JSON structure.
    context.eventStore.append({
      principalId: context.ownerId,
      runId: agentId,
      type: 'policy.secret_check',
      decision: makeGateDecision('denied Bearer eyJhbGciOiJIUzI1NiJ9abcdef token=ghp_1234567890abcdef'),
      occurredAt: now
    });
    context.repository.appendSystemEvent(
      context.ownerId, context.record.id, agentId, 1, 'gate_decision',
      JSON.stringify({ eventType: 'quoted.check', api_key: 'sk-live-secret123456', nested: { password: 'supersecretpassword' } }),
      now + 1
    );

    const page = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0'
    })).data);
    expect(page.events).toHaveLength(2);
    expect(page.events[0]).toMatchObject({ source: 'governance', type: 'gate_decision', payload: { eventType: 'policy.secret_check' } });
    const firstSerialized = JSON.stringify(page.events[0]!.payload);
    expect(firstSerialized).not.toContain('eyJhbGciOiJIUzI1NiJ9abcdef');
    expect(firstSerialized).not.toContain('ghp_1234567890abcdef');
    expect(firstSerialized).toContain('[REDACTED]');
    // Confirm structured JSON survived redaction (not degraded to { text: ... }).
    expect(page.events[0]!.payload).toHaveProperty('decision.reasons');

    expect(page.events[1]).toMatchObject({
      source: 'governance',
      type: 'gate_decision',
      payload: { eventType: 'quoted.check', api_key: '[REDACTED]', nested: { password: '[REDACTED]' } }
    });
  });

  it('projects typed AgentEvents with deterministic IDs, advances cursors across filtered spans, and flags retention gaps', async () => {
    const context = setup({ maxLogBytesPerAgent: 1_024 });
    const agentId = await spawnRunning(context, 'spawn-stream', { maxOutputBytes: 16_384 });
    const now = Date.now();

    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'lifecycle', phase: 'started' }), now);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'text_delta', text: 'hello world' }), now + 1);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'repository_context', JSON.stringify({ profile: 'codex', files: 2 }), now + 2);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'stderr', 'warning: stderr line', now + 3);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', 'not-json', now + 4);
    context.eventStore.append({ principalId: context.ownerId, runId: agentId, type: 'policy.allow', occurredAt: now + 5 });

    const page1 = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0', limit: 2
    })).data);
    expect(page1.identity).toEqual({
      missionId: null,
      lineageRootId: agentId,
      runId: agentId,
      attemptId: agentAttemptIdFor(agentId, 1),
      agentId,
      generation: 1,
      workspaceId: context.record.id
    });
    expect(page1.events.map((event) => [event.source, event.type])).toEqual([
      ['runtime', 'lifecycle'],
      ['runtime', 'text_delta']
    ]);
    expect(page1.events[0]!.eventId).toBe(agentEventIdFor(agentId, 1, Number(page1.events[0]!.cursor), Number(page1.events[0]!.nextCursor)));
    expect(page1.truncated).toBe(false);
    expect(page1.hasMore).toBe(true);

    // Verify repository_context and malformed-JSON unknown classification.
    const rest = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: page1.nextCursor, limit: 10
    })).data);
    expect(rest.events.map((event) => [event.source, event.type])).toEqual([
      ['runner', 'repository_context'],
      ['runtime', 'stderr'],
      ['runtime', 'unknown'],
      ['governance', 'gate_decision']
    ]);
    expect(rest.events[0]!.payload).toEqual({ profile: 'codex', files: 2 });
    expect(rest.events[2]!.payload).toEqual({ raw: 'not-json' });

    // Filtered read for only `gate_decision` skips earlier chunks yet advances nextCursor cleanly.
    const filtered = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0', types: ['gate_decision']
    })).data);
    expect(filtered.events).toHaveLength(1);
    expect(filtered.events[0]).toMatchObject({ source: 'governance', type: 'gate_decision', payload: { eventType: 'policy.allow' } });
    expect(filtered.hasMore).toBe(false);

    // Filtered read for an absent type returns empty events but advances nextCursor to the stream tail.
    const emptyFilter = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0', types: ['queue']
    })).data);
    expect(emptyFilter.events).toEqual([]);
    expect(emptyFilter.nextCursor).toBe(filtered.nextCursor);
    expect(emptyFilter.hasMore).toBe(false);

    // Appending system events past maxLogBytesPerAgent (1024) triggers enforceLogCaps eviction and sets truncated: true.
    for (let index = 0; index < 8; index += 1) {
      context.repository.appendSystemEvent(
        context.ownerId, context.record.id, agentId, 1, 'gate_decision',
        JSON.stringify({ eventType: `evict-${index}`, pad: 'x'.repeat(200) }), now + 10 + index
      );
    }
    const gapped = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0'
    })).data);
    expect(gapped.truncated).toBe(true);
    expect(Number(gapped.retainedBaseCursor)).toBeGreaterThan(0);
    expect(gapped.cursor).toBe(gapped.retainedBaseCursor);
  });

  it('handles MAX_SCAN_CHUNKS filtered pagination, limitBytes splitting, oversized single chunks, and out-of-range cursors', async () => {
    const context = setup({ maxLogBytesPerAgent: 262_144, maxLogEventsPerAgent: 2_000 });
    const agentId = await spawnRunning(context, 'spawn-scan-cap', { maxOutputBytes: 262_144 });
    const now = Date.now();

    // Insert 1,005 skipped text_delta chunks followed by 1 matching gate_decision chunk.
    for (let index = 0; index < 1_005; index += 1) {
      context.repository.appendSystemEvent(
        context.ownerId, context.record.id, agentId, 1, 'event',
        JSON.stringify({ kind: 'text_delta', text: 'a' }), now + index
      );
    }
    context.eventStore.append({ principalId: context.ownerId, runId: agentId, type: 'after.scan.cap', occurredAt: now + 2_000 });

    const scanPage1 = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0', types: ['gate_decision']
    })).data);
    expect(scanPage1.events).toEqual([]);
    expect(Number(scanPage1.nextCursor)).toBeGreaterThan(0);
    expect(scanPage1.hasMore).toBe(true);

    const scanPage2 = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: scanPage1.nextCursor, types: ['gate_decision']
    })).data);
    expect(scanPage2.events).toHaveLength(1);
    expect(scanPage2.events[0]).toMatchObject({ type: 'gate_decision', payload: { eventType: 'after.scan.cap' } });
    expect(scanPage2.hasMore).toBe(false);

    // Oversized single chunk (> limitBytes=1024) still makes forward progress (returns 1 event),
    // and limitBytes splits two ~700-byte chunks across two pages.
    const bigAgent = await spawnRunning(context, 'spawn-limit-bytes', { maxOutputBytes: 65_536 });
    context.repository.appendSystemEvent(context.ownerId, context.record.id, bigAgent, 1, 'stderr', 'm'.repeat(1_500), now);
    context.repository.appendSystemEvent(context.ownerId, context.record.id, bigAgent, 1, 'stderr', 'n'.repeat(700), now + 1);
    context.repository.appendSystemEvent(context.ownerId, context.record.id, bigAgent, 1, 'stderr', 'p'.repeat(700), now + 2);

    const p1 = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: bigAgent, cursor: '0', limitBytes: 1_024
    })).data);
    expect(p1.events).toHaveLength(1);
    expect(p1.hasMore).toBe(true);

    const p2 = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: bigAgent, cursor: p1.nextCursor, limitBytes: 1_024
    })).data);
    expect(p2.events).toHaveLength(1);
    expect(p2.hasMore).toBe(true);

    const p3 = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: bigAgent, cursor: p2.nextCursor, limitBytes: 1_024
    })).data);
    expect(p3.events).toHaveLength(1);
    expect(p3.hasMore).toBe(false);

    // Out-of-range cursor (> MAX_SAFE_INTEGER) fails with INVALID_INPUT.
    await expect(context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: bigAgent, cursor: '9007199254740992'
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('resolves child lineage identity, enforces principal/workspace isolation, and handles missing watermarks and compaction without 500 errors', async () => {
    const context = setup();
    const rootId = await spawnRunning(context, 'spawn-root-isolated');
    const childId = await spawnRunning(context, 'spawn-child-isolated', { parentAgentId: rootId });

    const childPage = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: childId
    })).data);
    expect(childPage.identity).toMatchObject({
      lineageRootId: rootId,
      runId: rootId,
      agentId: childId,
      attemptId: agentAttemptIdFor(childId, 1),
      workspaceId: context.record.id
    });

    // Cross-principal read fails closed with NOT_FOUND.
    await expect(context.manager.dispatch(context.foreignOwnerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: rootId
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Same-owner cross-workspace read fails closed with NOT_FOUND.
    await expect(context.manager.dispatch(context.ownerId, context.otherWorkspace, 'agent_events', {
      workspaceId: context.otherWorkspace.id, agentId: rootId
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Missing watermark row on an existing live agent returns 404 NOT_FOUND (not 500) on both read and append.
    context.store.database.prepare('DELETE FROM agent_log_watermarks WHERE agent_id=?').run(childId);
    await expect(context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: childId
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(() => context.eventStore.append({
      principalId: context.ownerId, runId: childId, type: 'policy.after_missing_watermark', occurredAt: Date.now()
    })).toThrow(expect.objectContaining({ code: 'NOT_FOUND', status: 404 }));

    // Finish child before parent (parent settlement cascades cancel to running children), then compact.
    context.launcher.outputs[1]!.write(`${JSON.stringify({ type: 'terminal', state: 'SUCCEEDED', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 } })}\n`);
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, context.record.id, childId)?.status).toBe('SUCCEEDED'));
    context.launcher.outputs[0]!.write(`${JSON.stringify({ type: 'terminal', state: 'SUCCEEDED', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 } })}\n`);
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, context.record.id, rootId)?.status).toBe('SUCCEEDED'));
    context.store.updateFenced(context.record.id, context.record.generation, ['ACTIVE'], { status: 'CLOSED' });
    expect(context.repository.compactClosedWorkspace(context.ownerId, context.record.id, context.record.generation, Date.now() + 2_000)).toBe(2);

    await expect(context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId: rootId
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });
});
