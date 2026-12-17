import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentCancelDataSchema, AgentLiveStatusDataSchema, AgentMessageDataSchema, AgentMessageDeliveryStateSchema, type AgentMessageDeliveryState, type AgentRuntimeKind } from '@cloud-harness/contracts';
import { AgentLifecycleCommands, RECEIPT_TRANSITIONS, receiptPredecessors, type LifecycleReceiptStore } from '../src/agent-governance/command-broker.js';
import { piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../src/durable-session-store.js';
import { managedCliAdapters } from '../src/managed-cli-runtime-adapter.js';
import { createAgentHarness, RecordScript, TEST_AGENTS_CONFIG, type AgentHarness } from './support/agent-runtime-fakes.js';
import { syntheticRuntimeAdapter } from './support/synthetic-runtime-adapter.js';

const FINAL: AgentMessageDeliveryState[] = ['APPLIED', 'REJECTED', 'UNKNOWN'];

describe('lifecycle receipt state machine', () => {
  it('covers every public receipt state', () => {
    expect(Object.keys(RECEIPT_TRANSITIONS).sort()).toEqual([...AgentMessageDeliveryStateSchema.options].sort());
  });

  it('never leaves a final state and never returns to RESERVED', () => {
    for (const state of FINAL) expect(RECEIPT_TRANSITIONS[state]).toEqual([]);
    expect(receiptPredecessors('RESERVED')).toEqual([]);
  });

  it('lets the engine answer before or after the runner recorded SENT, but never after a final state', () => {
    expect(receiptPredecessors('ACKNOWLEDGED').sort()).toEqual(['RESERVED', 'SENT']);
    expect(receiptPredecessors('APPLIED').sort()).toEqual(['ACKNOWLEDGED', 'RESERVED', 'SENT']);
    expect(receiptPredecessors('UNKNOWN').sort()).toEqual(['ACKNOWLEDGED', 'RESERVED', 'SENT']);
  });
});

const durableStores: DurableSessionStore[] = [];
const durableDirs: string[] = [];
const harnesses: AgentHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) harness.close();
  for (const store of durableStores.splice(0)) await store.close();
  for (const dir of durableDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function durableStore(): DurableSessionStore {
  const dir = mkdtempSync(join(tmpdir(), 'lifecycle-receipts-'));
  durableDirs.push(dir);
  const store = new DurableSessionStore({ stateDir: join(dir, 'sessions'), enabled: true });
  durableStores.push(store);
  return store;
}

function engines(options: { synthetic?: boolean; sessions?: DurableSessionStore } = {}): AgentRuntimeRegistry {
  const adapters: AgentRuntimeAdapter[] = [
    piCodingAdapter({ sessionPersistenceEnabled: false }),
    piDurableAdapter(options.sessions ?? new DurableSessionStore({ stateDir: undefined, enabled: false }), { durableRuntimeEnabled: true }),
    ...managedCliAdapters({ enabled: { codex: true, 'claude-code': true }, readVersion: async (entry) => `cli ${entry.supportedVersions.min}` })
  ];
  if (!options.synthetic) return new AgentRuntimeRegistry(adapters, 'pi-coding');
  return new AgentRuntimeRegistry([...adapters.filter((adapter) => adapter.kind !== 'claude-code'), syntheticRuntimeAdapter({ slot: 'claude-code' })], 'pi-coding');
}

const CONFIG = {
  ...TEST_AGENTS_CONFIG,
  profiles: (['chat-completions', 'responses', 'messages'] as const).map((apiMode) => ({ ...TEST_AGENTS_CONFIG.profiles[0]!, id: apiMode, apiMode }))
};
const PROFILE_FOR: Readonly<Record<AgentRuntimeKind, string>> = { 'pi-coding': 'chat-completions', 'pi-durable': 'chat-completions', codex: 'responses', 'claude-code': 'messages' };

const ENGINES: ReadonlyArray<{ name: string; kind: AgentRuntimeKind; engines: () => AgentRuntimeRegistry }> = [
  { name: 'pi-coding', kind: 'pi-coding', engines: () => engines() },
  { name: 'pi-durable', kind: 'pi-durable', engines: () => engines({ sessions: durableStore() }) },
  { name: 'codex', kind: 'codex', engines: () => engines() },
  { name: 'claude-code', kind: 'claude-code', engines: () => engines() },
  { name: 'synthetic', kind: 'claude-code', engines: () => engines({ synthetic: true }) }
];

type Sent = { type: string; requestId?: string };

/** A running agent on one engine, with what the runner wrote to it and a way to answer as the engine. */
async function running(kind: AgentRuntimeKind, registry: AgentRuntimeRegistry) {
  const harness = createAgentHarness({ config: CONFIG, dependencies: { runtimes: registry } });
  harnesses.push(harness);
  const agentId = await harness.spawn({ runtime: kind, profileId: PROFILE_FOR[kind], proxyOperations: ['files_read'] });
  await harness.waitForStatus(agentId, 'RUNNING');
  const chunks: Buffer[] = [];
  harness.launcher.processFor(agentId).stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
  const sent = (): Sent[] => Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Sent);
  const answer = (requestId: string, state: 'acknowledged' | 'applied' | 'rejected', reason?: string) =>
    harness.send(agentId, `${JSON.stringify({ type: 'command_receipt', requestId, state, ...(reason === undefined ? {} : { reason }) })}\n`);
  const dispatch = async (operation: 'agent_message' | 'agent_cancel', input: Record<string, unknown>) =>
    await harness.manager.dispatch(harness.ownerId, harness.workspace, operation, { workspaceId: harness.workspace.id, agentId, ...input });
  const message = async (key: string) => AgentMessageDataSchema.parse((await dispatch('agent_message', { message: 'look at the tests', mode: 'steer', idempotencyKey: key })).data);
  const receipt = async (key: string, state: AgentMessageDeliveryState) =>
    await vi.waitFor(async () => {
      const replay = await message(key);
      expect(replay).toMatchObject({ replayed: true, state });
      return replay;
    }, { timeout: 5_000, interval: 5 });
  // The channel writes asynchronously, so the command shows up on the engine's stdin shortly after it is sent.
  const lastRequestId = async (type: string, count = 1) => await vi.waitFor(() => {
    const records = sent().filter((record) => record.type === type);
    expect(records.length).toBeGreaterThanOrEqual(count);
    return records.at(-1)?.requestId ?? '';
  }, { timeout: 5_000, interval: 5 });
  return { harness, agentId, sent, answer, dispatch, message, receipt, lastRequestId };
}

describe.each(ENGINES)('lifecycle receipts through the command broker: $name', ({ kind, engines: registry }) => {
  it('answers SENT at once, then moves to ACKNOWLEDGED and APPLIED only on the engine receipt', async () => {
    const run = await running(kind, registry());
    expect(await run.message('message-key-1')).toEqual({ agentId: run.agentId, idempotencyKey: 'message-key-1', state: 'SENT', replayed: false });
    const requestId = await run.lastRequestId('message');
    expect(requestId).toMatch(/^cmd-/u);
    run.answer(requestId, 'acknowledged');
    await run.receipt('message-key-1', 'ACKNOWLEDGED');
    run.answer(requestId, 'applied');
    await run.receipt('message-key-1', 'APPLIED');
    // A late or repeated engine answer never reopens a final receipt, and a replay sends nothing again.
    run.answer(requestId, 'rejected');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await run.message('message-key-1')).state).toBe('APPLIED');
    expect(run.sent().filter((record) => record.type === 'message')).toHaveLength(1);
  });

  it('records an engine refusal as REJECTED with its reason redacted and bounded', async () => {
    const run = await running(kind, registry());
    await run.message('message-key-2');
    run.answer(await run.lastRequestId('message'), 'rejected', 'this runtime runs one noninteractive turn and does not deliver messages');
    await run.receipt('message-key-2', 'REJECTED');
    const row = run.harness.store.database.prepare("SELECT error FROM agent_messages WHERE idempotency_key='message-key-2'").get() as { error: string };
    expect(row.error).toBe('this runtime runs one noninteractive turn and does not deliver messages');
  });

  it('settles an acknowledged message as UNKNOWN when the run ends, and a cancel as APPLIED with one receipt per generation', async () => {
    const run = await running(kind, registry());
    await run.message('message-key-3');
    run.answer(await run.lastRequestId('message'), 'acknowledged');
    await run.receipt('message-key-3', 'ACKNOWLEDGED');
    const cancelled = AgentCancelDataSchema.parse((await run.dispatch('agent_cancel', {})).data);
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.receipts).toEqual([{ agentId: run.agentId, state: 'APPLIED' }]);
    const cancelRequest = await run.lastRequestId('cancel');
    expect(cancelRequest).toMatch(/^cmd-/u);
    expect((await run.message('message-key-3')).state).toBe('UNKNOWN');
    // A repeated cancel replays the same receipt instead of minting another.
    expect(AgentCancelDataSchema.parse((await run.dispatch('agent_cancel', {})).data).receipts).toEqual([{ agentId: run.agentId, state: 'APPLIED' }]);
    const rows = run.harness.store.database.prepare("SELECT request_id AS requestId FROM agent_messages WHERE mode='cancel'").all() as Array<{ requestId: string }>;
    expect(rows).toEqual([{ requestId: cancelRequest }]);
  });

  it('settles open receipts as UNKNOWN when the engine ends the run on its own', async () => {
    const run = await running(kind, registry());
    await run.message('message-key-5');
    run.answer(await run.lastRequestId('message'), 'acknowledged');
    await run.receipt('message-key-5', 'ACKNOWLEDGED');
    await run.message('message-key-6');
    await run.lastRequestId('message', 2);
    run.harness.send(run.agentId, new RecordScript().turn({}).terminal('SUCCEEDED'));
    await run.harness.waitForStatus(run.agentId, 'SUCCEEDED');
    expect((await run.message('message-key-5')).state).toBe('UNKNOWN');
    expect((await run.message('message-key-6')).state).toBe('UNKNOWN');
  });

  it('lets the engine acknowledge a cancel but never settle it, and ignores ids it was never sent', async () => {
    const run = await running(kind, registry());
    run.answer('cmd-never-sent', 'applied');
    await run.message('message-key-7');
    const messageId = await run.lastRequestId('message');
    const cancelled = run.dispatch('agent_cancel', {});
    const cancelId = await run.lastRequestId('cancel');
    run.answer(cancelId, 'rejected');
    expect(AgentCancelDataSchema.parse((await cancelled).data).receipts).toEqual([{ agentId: run.agentId, state: 'APPLIED' }]);
    expect(messageId).not.toBe(cancelId);
    const states = run.harness.store.database.prepare('SELECT mode, state FROM agent_messages ORDER BY mode').all();
    expect(states).toEqual([{ mode: 'cancel', state: 'APPLIED' }, { mode: 'steer', state: 'UNKNOWN' }]);
  });
  it('redacts the run lease out of an engine reason', async () => {
    const run = await running(kind, registry());
    await run.message('message-key-4');
    const lease = run.harness.gateway.issued.at(-1)?.lease ?? '';
    expect(lease.length).toBeGreaterThanOrEqual(16);
    run.answer(await run.lastRequestId('message'), 'rejected', `refused ${lease}`);
    await run.receipt('message-key-4', 'REJECTED');
    const row = run.harness.store.database.prepare("SELECT error FROM agent_messages WHERE idempotency_key='message-key-4'").get() as { error: string };
    expect(row.error).toBe('refused [REDACTED]');
  });
});

describe('receipts across a runner restart', () => {
  it('settles every open receipt as UNKNOWN and keeps final ones', async () => {
    const run = await running('pi-coding', engines());
    await run.message('restart-sent');
    await run.message('restart-acked');
    run.answer(await run.lastRequestId('message', 2), 'acknowledged');
    await run.receipt('restart-acked', 'ACKNOWLEDGED');
    await run.message('restart-applied');
    run.answer(await run.lastRequestId('message', 3), 'applied');
    await run.receipt('restart-applied', 'APPLIED');
    const { harness } = run;
    harness.repository.prepareWorkspaceStartupRepair(harness.ownerId, harness.workspace.id, harness.workspace.generation, Date.now());
    const states = harness.store.database.prepare('SELECT idempotency_key AS key, state FROM agent_messages ORDER BY idempotency_key').all();
    expect(states).toEqual([
      { key: 'restart-acked', state: 'UNKNOWN' },
      { key: 'restart-applied', state: 'APPLIED' },
      { key: 'restart-sent', state: 'UNKNOWN' }
    ]);
  });

  it('refuses an engine answer that would settle a cancel receipt', async () => {
    const run = await running('pi-coding', engines());
    const { harness, agentId } = run;
    const ids = { ownerId: harness.ownerId, workspaceId: harness.workspace.id, agentId, generation: 1 };
    harness.repository.reserveCancelReceipt({ ...ids, runtimeEpoch: 1, requestId: 'cmd-cancel-guard', now: Date.now() });
    for (const state of ['APPLIED', 'REJECTED'] as const) {
      expect(harness.repository.recordEngineReceipt({ ...ids, requestId: 'cmd-cancel-guard', state, now: Date.now() })).toBeUndefined();
    }
    expect(harness.repository.recordEngineReceipt({ ...ids, requestId: 'cmd-cancel-guard', state: 'ACKNOWLEDGED', now: Date.now() })?.state).toBe('ACKNOWLEDGED');
  });

  it('counts a cancel receipt against the workspace lifetime capacity, and still cancels when it is exhausted', async () => {
    const counted = await running('pi-coding', engines());
    const lifetime = (run: typeof counted) => (run.harness.store.database.prepare('SELECT lifetime_records FROM agent_workspace_admission').get() as { lifetime_records: number }).lifetime_records;
    const before = lifetime(counted);
    await counted.dispatch('agent_cancel', {});
    expect(lifetime(counted)).toBe(before + 1);

    const full = await running('pi-coding', engines());
    full.harness.store.database.prepare('UPDATE agent_workspace_admission SET lifetime_records=?').run(CONFIG.limits.workspaceLifetimeRecords);
    const data = AgentCancelDataSchema.parse((await full.dispatch('agent_cancel', {})).data);
    expect(data).toMatchObject({ status: 'CANCELLED', receipts: [] });
  });
});

describe('lifecycle broker receipt reasons', () => {
  it('redacts and bounds an engine reason to 1 KiB before storing it', () => {
    const stored: (string | null | undefined)[] = [];
    const store = {
      recordEngineReceipt: (input: { error?: string | null }) => { stored.push(input.error); return undefined; }
    } as unknown as LifecycleReceiptStore; // Only the method under test is exercised.
    const broker = new AgentLifecycleCommands(store);
    const lease = 'lease-secret-value-0123456789';
    broker.observe({ ownerId: 'o', workspaceId: 'w', agentId: 'a', generation: 1 },
      { requestId: 'cmd-1', state: 'rejected', reason: `${lease} ${'é'.repeat(2_000)}` },
      { now: 1, redact: (text) => text.replaceAll(lease, '[REDACTED]') });
    const reason = stored[0] ?? '';
    expect(reason.startsWith('[REDACTED] ')).toBe(true);
    expect(reason).not.toContain(lease);
    expect(Buffer.byteLength(reason, 'utf8')).toBeLessThanOrEqual(1_024);
    expect(reason).not.toContain('�');
  });
});
describe('agent_status command receipts', () => {
  it('returns the caller\'s recent message and cancel receipts with server timestamps and the stored reason', async () => {
    const run = await running('pi-coding', engines());
    await run.message('status-key-1');
    run.answer(await run.lastRequestId('message'), 'rejected', 'this runtime does not deliver messages');
    await run.receipt('status-key-1', 'REJECTED');
    await run.dispatch('agent_cancel', {});
    const status = await run.harness.manager.dispatch(run.harness.ownerId, run.harness.workspace, 'agent_status', { workspaceId: run.harness.workspace.id, agentId: run.agentId });
    const data = AgentLiveStatusDataSchema.parse(status.data);
    expect(data.commandReceipts).toHaveLength(2);
    const [cancel, message] = data.commandReceipts!;
    expect(cancel).toMatchObject({ kind: 'cancel', generation: 1, state: 'APPLIED' });
    expect(cancel).not.toHaveProperty('idempotencyKey');
    expect(message).toMatchObject({ kind: 'message', mode: 'steer', idempotencyKey: 'status-key-1', state: 'REJECTED', reason: 'this runtime does not deliver messages' });
    expect(Date.parse(message!.updatedAt)).toBeGreaterThanOrEqual(Date.parse(message!.createdAt));
    // Reading the status never sends a command.
    expect(run.sent().filter((record) => record.type === 'message')).toHaveLength(1);
  });

  it('never returns another principal\'s receipts', async () => {
    const run = await running('pi-coding', engines());
    await run.message('status-key-2');
    const other = run.harness.store.resolvePrincipal({ kind: 'owner', ownerId: 'other-owner' });
    expect(run.harness.repository.recentReceipts(other, run.harness.workspace.id, run.agentId, 20)).toEqual([]);
    expect(run.harness.repository.recentReceipts(run.harness.ownerId, run.harness.workspace.id, run.agentId, 20)).toHaveLength(1);
    const foreign = await run.harness.manager.dispatch(other, run.harness.workspace, 'agent_status', { workspaceId: run.harness.workspace.id, agentId: run.agentId })
      .catch((error: unknown) => ({ ok: false, error }));
    expect(foreign.ok).toBe(false);
    expect(JSON.stringify(foreign)).not.toContain('status-key-2');
  });
});
