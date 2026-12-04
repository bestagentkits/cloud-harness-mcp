import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AgentEventsDataSchema, RunnerAgentsConfigSchema } from '@cloud-harness/contracts';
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

function setup(options: { eventsV2Enabled?: boolean; maxLogBytesPerAgent?: number } = {}) {
  const config = RunnerAgentsConfigSchema.parse({
    ...baseConfig,
    eventsV2Enabled: options.eventsV2Enabled ?? true,
    limits: {
      ...baseConfig.limits,
      ...(options.maxLogBytesPerAgent !== undefined ? { maxLogBytesPerAgent: options.maxLogBytesPerAgent } : {})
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
  store.create(record);
  const repository = new AgentStateRepository(store.database, config.limits);
  const eventStore = new AgentEventStore(repository);
  const spendLedger = new ModelSpendLedger(store.database, { log: vi.fn() });
  const launcher = new FakeLauncher();
  const toolExecutor = vi.fn<AgentToolExecutor>(async () => ({ ok: true as const, message: 'ok', data: {}, truncated: false }));
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway: new FakeGateway(), toolExecutor, spendLedger, eventStore
  });
  return { store, record, ownerId, foreignOwnerId, repository, eventStore, launcher, manager };
}

async function spawnRunning(context: ReturnType<typeof setup>, key = 'spawn-events', maxOutputBytes = 4_096): Promise<string> {
  const response = await context.manager.dispatch(context.ownerId, context.record, 'agent_spawn', {
    workspaceId: context.record.id, prompt: 'run', idempotencyKey: key, profileId: 'default',
    proxyOperations: ['files_read'], ttlSeconds: 30, maxOutputBytes,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000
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
    const context = setup();
    expect(context.eventStore.contractVersion).toBe(AGENT_GOVERNANCE_PORTS_VERSION);
    // Minimum maxOutputBytes (1024): fill 900 bytes of runtime output, then append >400 bytes via EventStore.
    // Governance appends must never terminate or charge the agent's output byte budget.
    const agentId = await spawnRunning(context, 'spawn-tiny-budget', 1_024);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'stderr', 'a'.repeat(900), Date.now());
    const beforeUsage = context.repository.usage(context.ownerId, context.record.id, agentId, 1);

    context.eventStore.append({
      principalId: context.ownerId,
      runId: agentId,
      type: 'policy.gate',
      decision: {
        outcome: 'ALLOW',
        reasonCode: 'RULE_ALLOW',
        ruleId: 'rule-1',
        summary: 'x'.repeat(300),
        policyRevisionId: 'polrev_12345678901234567890',
        policyVersion: 1
      },
      occurredAt: Date.now()
    });
    // Appending a second gate event well past 1024 total stream bytes still succeeds and leaves outputBytes unchanged.
    context.eventStore.append({
      principalId: context.ownerId,
      runId: agentId,
      type: 'policy.gate.second',
      occurredAt: Date.now()
    });
    expect(context.repository.usage(context.ownerId, context.record.id, agentId, 1).outputBytes).toBe(beforeUsage.outputBytes);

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

  it('projects typed AgentEvents with deterministic IDs, advances cursors across filtered spans, and flags retention gaps', async () => {
    const context = setup({ maxLogBytesPerAgent: 1_024 });
    const agentId = await spawnRunning(context, 'spawn-stream', 16_384);
    const now = Date.now();

    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'lifecycle', phase: 'started' }), now);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'text_delta', text: 'hello world' }), now + 1);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'tool', phase: 'started', toolCallId: 'tc_1', name: 'files_read' }), now + 2);
    context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'stderr', 'warning: stderr line', now + 3);
    context.eventStore.append({ principalId: context.ownerId, runId: agentId, type: 'policy.allow', occurredAt: now + 4 });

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

    // Pushing chunks past maxLogBytesPerAgent (1024) evicts early chunks and triggers truncated: true for cursor '0'.
    for (let index = 0; index < 8; index += 1) {
      context.repository.appendLog(context.ownerId, context.record.id, agentId, 1, 'event', JSON.stringify({ kind: 'text_delta', text: 'x'.repeat(200) }), now + 10 + index);
    }
    const gapped = AgentEventsDataSchema.parse((await context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId, cursor: '0'
    })).data);
    expect(gapped.truncated).toBe(true);
    expect(Number(gapped.retainedBaseCursor)).toBeGreaterThan(0);
    expect(gapped.cursor).toBe(gapped.retainedBaseCursor);
  });

  it('enforces principal isolation and handles compacted agents cleanly without 500 errors', async () => {
    const context = setup();
    const agentId = await spawnRunning(context, 'spawn-isolated');

    // Cross-principal read fails closed with NOT_FOUND.
    await expect(context.manager.dispatch(context.foreignOwnerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Finish and compact the agent: agent_events returns NOT_FOUND cleanly instead of 500 on missing watermark.
    context.launcher.outputs[0]!.write(`${JSON.stringify({ type: 'terminal', state: 'SUCCEEDED', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 } })}\n`);
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, context.record.id, agentId)?.status).toBe('SUCCEEDED'));
    context.store.updateFenced(context.record.id, context.record.generation, ['ACTIVE'], { status: 'CLOSED' });
    expect(context.repository.compactClosedWorkspace(context.ownerId, context.record.id, context.record.generation, Date.now() + 2_000)).toBe(1);

    await expect(context.manager.dispatch(context.ownerId, context.record, 'agent_events', {
      workspaceId: context.record.id, agentId
    })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });
});
