import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentProxyOperationSchema,
  BROKERED_ONLY_PROXY_OPERATIONS,
  HarnessError,
  MISSION_PROXY_OPERATIONS,
  type AgentProxyOperation,
  type AgentRuntimeKind,
  type RunnerAgentsConfig,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { AGENT_COMMAND_ROUTES, AgentCommandBroker, type AgentCommandGate, type AgentCommandRequest } from '../src/agent-governance/command-broker.js';
import { piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../src/durable-session-store.js';
import { managedCliAdapters } from '../src/managed-cli-runtime-adapter.js';
import { createAgentHarness, RecordScript, TEST_AGENTS_CONFIG, type AgentHarness } from './support/agent-runtime-fakes.js';
import { syntheticRuntimeAdapter } from './support/synthetic-runtime-adapter.js';

type Executor = (request: AgentCommandRequest) => Promise<RunnerResponse>;
type RecordingGate = AgentCommandGate & { seen: string[] };

const OK: RunnerResponse = { ok: true, message: 'done', data: { content: 'ok' }, truncated: false };
const DENIED: RunnerResponse = { ok: false, message: 'refused', error: { code: 'FORBIDDEN', message: 'refused by policy', retryable: false }, truncated: false };

function request(operation: string, overrides: Partial<AgentCommandRequest> = {}): AgentCommandRequest {
  return {
    ownerId: 'owner', workspaceId: 'ws', workspaceGeneration: 1, agentId: 'agent', agentGeneration: 1, requestId: `req-${operation}`,
    operation: operation as AgentProxyOperation, toolInput: {}, usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 },
    signal: new AbortController().signal, ...overrides
  };
}

/** A gate that records what it decided on and lets every call through to the broker's route. */
function passingGate(): AgentCommandGate & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    executeAgentTool: async (admitted, inner) => {
      seen.push(admitted.operation);
      return await inner(admitted);
    }
  };
}

/** A gate that refuses commands, as a policy without a command scope does, and lets the rest through. */
function execDenyingGate(): AgentCommandGate & { seen: string[] } {
  const passing = passingGate();
  return {
    seen: passing.seen,
    executeAgentTool: async (admitted, inner) => {
      if (admitted.operation !== 'exec_run') return await passing.executeAgentTool(admitted, inner);
      passing.seen.push(admitted.operation);
      return DENIED;
    }
  };
}

describe('AgentCommandBroker routing', () => {
  it('routes every proxy operation and nothing else', () => {
    expect(Object.keys(AGENT_COMMAND_ROUTES).sort()).toEqual([...AgentProxyOperationSchema.options].sort());
    const runner = Object.entries(AGENT_COMMAND_ROUTES).filter(([, route]) => route === 'manager').map(([operation]) => operation).sort();
    expect(runner).toEqual([...MISSION_PROXY_OPERATIONS].sort());
  });

  it.each([true, false])('refuses an unknown operation before the gate or executor sees it (gate attached: %s)', async (attached) => {
    const gate = passingGate();
    const executor = vi.fn<Executor>(async () => OK);
    const broker = new AgentCommandBroker({ gate: () => attached ? gate : undefined, executor });
    for (const operation of ['bash', 'toString', '__proto__', 'constructor', '']) {
      const refusal = await broker.execute(request(operation)).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(HarnessError);
      expect(refusal).toMatchObject({ code: 'FORBIDDEN', status: 403, retryable: false });
    }
    expect(gate.seen).toEqual([]);
    expect(executor).not.toHaveBeenCalled();
  });

  it('without a coding broker, refuses each brokered-only operation with the coding-workflow refusal', async () => {
    const executor = vi.fn<Executor>(async () => OK);
    const broker = new AgentCommandBroker({ gate: () => undefined, executor });
    for (const operation of BROKERED_ONLY_PROXY_OPERATIONS) {
      const message = `${operation} is available only to a coding workflow agent`;
      expect(await broker.execute(request(operation))).toEqual({ ok: false, message, error: { code: 'FORBIDDEN', message, retryable: false }, truncated: false });
    }
    expect(executor).not.toHaveBeenCalled();
  });

  it('without a coding broker, runs every other operation in the executor unchanged', async () => {
    const executor = vi.fn<Executor>(async () => OK);
    const broker = new AgentCommandBroker({ gate: () => undefined, executor });
    const ungated = AgentProxyOperationSchema.options.filter((operation) => !(BROKERED_ONLY_PROXY_OPERATIONS as readonly string[]).includes(operation));
    expect(ungated).toContain('files_delete');
    for (const operation of ungated) {
      const sent = request(operation, { toolInput: { path: 'a.txt' } });
      expect(await broker.execute(sent)).toBe(OK);
      expect(executor).toHaveBeenLastCalledWith(sent);
    }
  });

  it('with a coding broker, puts every operation through its gate before anything runs', async () => {
    const gate = passingGate();
    const executor = vi.fn<Executor>(async () => OK);
    const runInRunner = vi.fn<NonNullable<AgentCommandRequest['runInRunner']>>(async () => OK);
    const broker = new AgentCommandBroker({ gate: () => gate, executor });
    for (const operation of AgentProxyOperationSchema.options) await broker.execute(request(operation, { runInRunner }));
    expect(gate.seen).toEqual([...AgentProxyOperationSchema.options]);
    expect(runInRunner.mock.calls.map(([admitted]) => admitted.operation)).toEqual(['mission_spawn', 'mission_status']);
    expect(executor.mock.calls.map(([admitted]) => admitted.operation)).toEqual(
      AgentProxyOperationSchema.options.filter((operation) => AGENT_COMMAND_ROUTES[operation] === 'workspace')
    );
  });

  it('runs nothing when the gate refuses, and returns its refusal unchanged', async () => {
    const executor = vi.fn<Executor>(async () => OK);
    const broker = new AgentCommandBroker({ gate: () => ({ executeAgentTool: async () => DENIED }), executor });
    expect(await broker.execute(request('exec_run'))).toBe(DENIED);
    expect(executor).not.toHaveBeenCalled();
  });

  it.each([...MISSION_PROXY_OPERATIONS])('refuses %s after the gate when the manager runner hook is absent, never reaching the executor', async (operation) => {
    const executor = vi.fn<Executor>(async () => OK);
    const gate = passingGate();
    const broker = new AgentCommandBroker({ gate: () => gate, executor });
    expect(await broker.execute(request(operation))).toMatchObject({
      ok: false, error: { code: 'FORBIDDEN', message: `${operation} runs in the runner and never reaches the executor`, retryable: false }
    });
    expect(gate.seen).toEqual([operation]);
    expect(executor).not.toHaveBeenCalled();
  });

  it('reads the gate on every call, so a coding broker attached after startup applies at once', async () => {
    const attached: { gate?: AgentCommandGate } = {};
    const broker = new AgentCommandBroker({ gate: () => attached.gate, executor: async () => OK });
    expect(await broker.execute(request('exec_run'))).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    attached.gate = { executeAgentTool: async () => DENIED };
    expect(await broker.execute(request('exec_run'))).toBe(DENIED);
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
  const dir = mkdtempSync(join(tmpdir(), 'command-broker-'));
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

const CONFIG: RunnerAgentsConfig = {
  ...TEST_AGENTS_CONFIG,
  profiles: (['chat-completions', 'responses', 'messages'] as const).map((apiMode) => ({
    ...TEST_AGENTS_CONFIG.profiles[0]!,
    id: apiMode, apiMode, maxProxyOperations: ['files_read', 'files_write', 'exec_run', 'git_status']
  }))
};
const PROFILE_FOR: Readonly<Record<AgentRuntimeKind, string>> = { 'pi-coding': 'chat-completions', 'pi-durable': 'chat-completions', codex: 'responses', 'claude-code': 'messages' };

const ENGINES: ReadonlyArray<{ name: string; kind: AgentRuntimeKind; engines: () => AgentRuntimeRegistry }> = [
  { name: 'pi-coding', kind: 'pi-coding', engines: () => engines() },
  { name: 'pi-durable', kind: 'pi-durable', engines: () => engines({ sessions: durableStore() }) },
  { name: 'codex', kind: 'codex', engines: () => engines() },
  { name: 'claude-code', kind: 'claude-code', engines: () => engines() },
  { name: 'synthetic', kind: 'claude-code', engines: () => engines({ synthetic: true }) }
];

type ToolAnswer = { requestId: string; isError: boolean; text: string };
type TurnOutcome = { answers: ToolAnswer[]; executed: string[]; gated: string[]; effects: Array<{ requestId: string; state: string }> };

/**
 * Runs one scripted turn of proxy calls on an engine whose tool executor is the command broker, and
 * returns what the model received, what the gate saw and what reached the executor.
 */
async function runTurn(kind: AgentRuntimeKind, registry: AgentRuntimeRegistry, gate: (AgentCommandGate & { seen: string[] }) | undefined): Promise<TurnOutcome> {
  const executed: string[] = [];
  const broker = new AgentCommandBroker({
    gate: () => gate,
    executor: async (admitted) => {
      executed.push(admitted.operation);
      return { ok: true, message: `ran ${admitted.operation}`, data: { content: 'ok' }, truncated: false };
    }
  });
  const harness = createAgentHarness({
    config: CONFIG,
    toolExecutor: async (sent) => await broker.execute(sent),
    dependencies: { runtimes: registry, permitsBrokeredOperations: () => true }
  });
  harnesses.push(harness);
  const agentId = await harness.spawn({ runtime: kind, profileId: PROFILE_FOR[kind], proxyOperations: ['files_read', 'files_write', 'exec_run'] });
  await harness.waitForStatus(agentId, 'RUNNING');
  const chunks: Buffer[] = [];
  harness.launcher.processFor(agentId).stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
  harness.send(agentId, new RecordScript().turn({ tools: [
    { toolCallId: 'read', operation: 'files_read', input: { path: 'README.md' } },
    { toolCallId: 'write', operation: 'files_write', input: { path: 'README.md', content: 'x' } },
    { toolCallId: 'exec', operation: 'exec_run', input: { argv: ['node', '--version'] } },
    { toolCallId: 'ungranted', operation: 'git_status', input: {} }
  ] }));
  const answers = (): ToolAnswer[] => Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; requestId?: string; isError?: boolean; content?: Array<{ text?: string }> })
    .filter((record) => record.type === 'tool_result')
    .map((record) => ({ requestId: record.requestId ?? '', isError: record.isError === true, text: (record.content ?? []).map((part) => part.text ?? '').join('') }))
    .sort((left, right) => left.requestId.localeCompare(right.requestId));
  await vi.waitFor(() => expect(answers()).toHaveLength(4), { timeout: 5_000, interval: 5 });
  const effects = (harness.store.database.prepare('SELECT request_id AS requestId, state FROM agent_effects ORDER BY request_id').all() as Array<{ requestId: string; state: string }>);
  return { answers: answers(), executed: [...executed].sort(), gated: [...(gate?.seen ?? [])].sort(), effects };
}

describe('one command broker for every engine', () => {
  const GATE_MODES: Array<[string, () => RecordingGate | undefined]> = [
    ['without a coding broker', () => undefined],
    ['with a coding broker', () => execDenyingGate()]
  ];
  it.each(GATE_MODES)('gives the model the same results and leaves the same effects on every engine, %s', async (_name, makeGate): Promise<void> => {
    const outcomes: Array<{ name: string; outcome: TurnOutcome }> = [];
    for (const engine of ENGINES) outcomes.push({ name: engine.name, outcome: await runTurn(engine.kind, engine.engines(), makeGate()) });
    const [baseline, ...others] = outcomes;
    // Pi coding, the production default, is the reference every engine must match exactly.
    for (const other of others) expect({ name: other.name, ...other.outcome }).toEqual({ name: other.name, ...baseline!.outcome });
    const reference = baseline!.outcome;
    expect(reference.answers.find((answer) => answer.requestId === 'req-read')?.isError).toBe(false);
    expect(reference.answers.find((answer) => answer.requestId === 'req-exec')?.isError).toBe(true);
    expect(reference.answers.find((answer) => answer.requestId === 'req-ungranted')?.isError).toBe(true);
    expect(reference.executed).toEqual(['files_read', 'files_write']);
    const gated = makeGate() !== undefined;
    expect(reference.gated).toEqual(gated ? ['exec_run', 'files_read', 'files_write'] : []);
    expect(reference.answers.find((answer) => answer.requestId === 'req-read')?.text).toContain('ran files_read');
    expect(reference.answers.find((answer) => answer.requestId === 'req-ungranted')?.text).toContain('proxy operation is not granted');
    expect(reference.answers.find((answer) => answer.requestId === 'req-exec')?.text)
      .toContain(gated ? 'refused by policy' : 'exec_run is available only to a coding workflow agent');
    // Both refusals happen before anything runs, so the ledger settles them as rejected, never as an
    // unknown effect that would need reconciling. An ungranted call is refused before the ledger.
    expect(reference.effects).toEqual([
      { requestId: 'req-exec', state: 'REJECTED' },
      { requestId: 'req-read', state: 'APPLIED' },
      { requestId: 'req-write', state: 'APPLIED' }
    ]);
  });

  it.each(ENGINES)('refuses an operation outside the proxy set on $name before the gate or executor sees it', async ({ kind, engines: registry }) => {
    const gate = passingGate();
    const executor = vi.fn<Executor>(async () => OK);
    const broker = new AgentCommandBroker({ gate: () => gate, executor });
    const harness = createAgentHarness({
      config: CONFIG,
      toolExecutor: async (sent) => await broker.execute(sent),
      dependencies: { runtimes: registry(), permitsBrokeredOperations: () => true }
    });
    harnesses.push(harness);
    const agentId = await harness.spawn({ runtime: kind, profileId: PROFILE_FOR[kind], proxyOperations: ['files_read'] });
    await harness.waitForStatus(agentId, 'RUNNING');
    harness.send(agentId, new RecordScript().turn({ tools: [{ toolCallId: 'shell', operation: 'bash' as AgentProxyOperation, input: { command: 'id' } }] }));
    // The runner rejects the record at its protocol boundary and stops the run; nothing is decided or run.
    await harness.waitForStatus(agentId, 'INTERRUPTED');
    expect(gate.seen).toEqual([]);
    expect(executor).not.toHaveBeenCalled();
    expect(harness.toolExecutor).not.toHaveBeenCalled();
  });
});
