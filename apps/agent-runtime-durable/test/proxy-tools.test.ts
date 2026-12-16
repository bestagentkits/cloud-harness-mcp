import { describe, expect, it } from 'vitest';
import { AgentProxyOperationSchema } from '../../agent-runtime/src/protocol-schemas.js';
import { GITHUB_BATCH_READ_ITEM_ACTIONS as RUNTIME_BATCH_ITEM_ACTIONS, GITHUB_BATCH_READ_MAX_ITEMS as RUNTIME_BATCH_MAX_ITEMS, GITHUB_READ_ACTIONS as RUNTIME_GITHUB_READ_ACTIONS, PROXY_DESCRIPTIONS as RUNTIME_DESCRIPTIONS, ProxyToolBroker } from '../../agent-runtime/src/proxy-tools.js';
import { BATCH_READ_ITEM_ACTIONS, BATCH_READ_MAX_ITEMS, BROKERED_ONLY_PROXY_OPERATIONS, GITHUB_READ_ACTIONS } from '@cloud-harness/contracts';
import { createRedactor } from '../../agent-runtime/src/redaction.js';
import type { ConversationView } from '@earendil-works/pi-durable';
import { DurableViewProjector } from '../src/events.js';
import { PROXY_OPERATIONS } from '../src/protocol.js';
import { DurableToolBroker, GITHUB_BATCH_READ_ITEM_ACTIONS as DURABLE_BATCH_ITEM_ACTIONS, GITHUB_BATCH_READ_MAX_ITEMS as DURABLE_BATCH_MAX_ITEMS, GITHUB_READ_ACTIONS as DURABLE_GITHUB_READ_ACTIONS, PROXY_DESCRIPTIONS as DURABLE_DESCRIPTIONS } from '../src/proxy-tools.js';

/** Schema JSON without library-internal markers, which differ between schema library versions. */
function schemaJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, item: unknown) => key.startsWith('~') ? undefined : item));
}

describe('durable proxy tools', () => {
  it('offers the same operations and parameter schemas as the default runtime', () => {
    expect([...PROXY_OPERATIONS]).toEqual(AgentProxyOperationSchema.options);
    const durable = new DurableToolBroker(() => undefined, createRedactor(), 1_024).createTools(PROXY_OPERATIONS);
    const coding = new ProxyToolBroker(() => undefined, createRedactor(), 1_024).createDefinitions(AgentProxyOperationSchema.options);
    expect(durable.map((tool) => tool.name)).toEqual(coding.map((tool) => tool.name));
    for (const [index, tool] of durable.entries()) {
      expect(schemaJson(tool.parameters)).toEqual(schemaJson(coding[index]?.parameters));
      expect(tool.description).toBe(coding[index]?.description);
    }
  });

  it('describes every tool with its real use and bounds, and marks the brokered ones', () => {
    expect(DURABLE_DESCRIPTIONS).toEqual(RUNTIME_DESCRIPTIONS);
    for (const operation of PROXY_OPERATIONS) {
      const description = RUNTIME_DESCRIPTIONS[operation];
      expect(description.length).toBeGreaterThan(40);
      expect(description.length).toBeLessThanOrEqual(400);
      expect(description).not.toMatch(/Execute the bounded/u);
      expect(description.startsWith('Brokered:')).toBe((BROKERED_ONLY_PROXY_OPERATIONS as readonly string[]).includes(operation));
    }
  });

  it('offers only the read-only GitHub actions the runner serves through github_read', () => {
    expect([...RUNTIME_GITHUB_READ_ACTIONS]).toEqual([...GITHUB_READ_ACTIONS]);
    expect([...DURABLE_GITHUB_READ_ACTIONS]).toEqual([...GITHUB_READ_ACTIONS]);
    // batch_read items: both runtimes offer exactly the contract's item actions and item limit.
    for (const actions of [RUNTIME_BATCH_ITEM_ACTIONS, DURABLE_BATCH_ITEM_ACTIONS]) expect([...actions]).toEqual([...BATCH_READ_ITEM_ACTIONS]);
    for (const max of [RUNTIME_BATCH_MAX_ITEMS, DURABLE_BATCH_MAX_ITEMS]) expect(max).toBe(BATCH_READ_MAX_ITEMS);
  });

  it('reruns every operation after a crash, so the runner\'s effect ledger sees the original request id', () => {
    const tools = new DurableToolBroker(() => undefined, createRedactor(), 1_024).createTools(PROXY_OPERATIONS);
    // A mutation is not applied twice by its rerun: the ledger returns or reconciles it by request id.
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.replay])))
      .toEqual(Object.fromEntries(PROXY_OPERATIONS.map((operation) => [operation, 'safe'])));
  });
});
describe('durable view projection', () => {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant = (text: string) => ({
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
    api: 'faux',
    provider: 'faux',
    model: 'faux',
    usage,
    stopReason: 'stop' as const,
    timestamp: 0
  });
  const toolResult = (toolCallId: string, toolName: string, isError: boolean) => ({
    role: 'toolResult' as const, toolCallId, toolName, content: [{ type: 'text' as const, text: 'out' }], isError, timestamp: 0
  });
  /** An appended entry; `byTaskId` is the task that wrote it: the run task for answers, a tool task for results. */
  const entry = (id: number, message: unknown, byTaskId?: number) => ({ id, conversationId: 1, kind: 'pi.entry', model: [message], ...(byTaskId === undefined ? {} : { byTaskId }) });
  /** One revision of the root conversation's view, as `Conversation.watch()` delivers it. */
  const view = (entries: unknown[], live: Record<string, unknown> = {}, inbox: unknown[] = []) => ({
    conversation: { id: 1 },
    entries,
    docs: { 'pi.live': live, 'pi.inbox': { items: inbox } }
  }) as unknown as ConversationView;
  const projector = () => new DurableViewProjector(createRedactor(['lease-secret-value']), 1_024);

  it('treats the first revision as history, so a continued session reports only new work', () => {
    const projection = projector().project(view([entry(1, assistant('earlier answer'))], { run: { taskId: 5, inputs: [], turns: 0 } }));
    expect(projection).toEqual({ events: [], usageAfter: undefined });
  });

  it('sends a streamed answer once and the unstreamed rest when it is committed', () => {
    const p = projector();
    p.project(view([]));
    const streaming = p.project(view([], { run: { taskId: 5, inputs: [], turns: 0 }, generation: { attempt: 1, message: assistant('Hello ') } }));
    expect(streaming.events).toEqual([
      { kind: 'lifecycle', phase: 'started' },
      { kind: 'lifecycle', phase: 'turn_started' },
      { kind: 'text_delta', text: 'Hello ' }
    ]);
    const settled = p.project(view([entry(2, assistant('Hello world'))]));
    expect(settled).toEqual({
      events: [{ kind: 'text_delta', text: 'world' }, { kind: 'lifecycle', phase: 'turn_ended' }, { kind: 'lifecycle', phase: 'settled' }],
      usageAfter: 2
    });
  });

  it('reports a run that started and ended between two revisions, tool call included', () => {
    const p = projector();
    p.project(view([]));
    const folded = p.project(view([
      entry(2, toolResult('call-1', 'files_read', true)),
      entry(3, toolResult('call-2', 'not_a_proxy_tool', false)),
      entry(4, assistant('Done.'))
    ]));
    expect(folded).toEqual({
      events: [
        { kind: 'lifecycle', phase: 'started' },
        { kind: 'lifecycle', phase: 'turn_started' },
        { kind: 'tool', phase: 'started', toolCallId: 'call-1', name: 'files_read' },
        { kind: 'tool', phase: 'ended', toolCallId: 'call-1', name: 'files_read', isError: true },
        { kind: 'text_delta', text: 'Done.' },
        { kind: 'lifecycle', phase: 'turn_ended' },
        { kind: 'lifecycle', phase: 'settled' }
      ],
      usageAfter: 6
    });
  });

  it('reports running tool output as it grows, a new turn, and the queue', () => {
    const p = projector();
    const run = (taskId: number) => ({ taskId, inputs: [], turns: 0 });
    p.project(view([], { run: run(5) }));
    const slot = (output?: string) => ({ callId: 'call-1', name: 'exec_run', status: 'running', ...(output === undefined ? {} : { output }) });
    expect(p.project(view([], { run: run(5), tools: [slot()] })).events)
      .toEqual([{ kind: 'tool', phase: 'started', toolCallId: 'call-1', name: 'exec_run' }]);
    expect(p.project(view([], { run: run(5), tools: [slot('line 1\n')] })).events)
      .toEqual([{ kind: 'tool', phase: 'updated', toolCallId: 'call-1', name: 'exec_run', text: 'line 1\n' }]);
    expect(p.project(view([], { run: run(5), tools: [slot('line 1\nline 2\n')] })).events)
      .toEqual([{ kind: 'tool', phase: 'updated', toolCallId: 'call-1', name: 'exec_run', text: 'line 2\n' }]);
    const next = p.project(view([entry(2, toolResult('call-1', 'exec_run', false))], { run: run(9) }, [{ id: 7, mode: 'steer', content: 'x' }]));
    expect(next).toEqual({
      events: [
        { kind: 'tool', phase: 'ended', toolCallId: 'call-1', name: 'exec_run', isError: false },
        { kind: 'lifecycle', phase: 'turn_ended' },
        { kind: 'lifecycle', phase: 'turn_started' },
        { kind: 'queue', steering: 1, followUp: 0 }
      ],
      usageAfter: 2
    });
  });

  it('closes the previous turn\'s tool round before a folded turn change, and its next answer after it', () => {
    const p = projector();
    const run = (taskId: number) => ({ taskId, inputs: [], turns: 0 });
    p.project(view([], { run: run(5) }));
    const slot = (callId: string) => ({ callId, name: 'exec_run', status: 'running' });
    p.project(view([], { run: run(5), tools: [slot('call-1'), slot('call-2')] }));
    // call-1 has a result; call-2 left the round without one. The new turn has already answered.
    const next = p.project(view([entry(2, toolResult('call-1', 'exec_run', false), 6), entry(3, assistant('Next step.'), 9)], { run: run(9) }));
    expect(next).toEqual({
      events: [
        { kind: 'tool', phase: 'ended', toolCallId: 'call-1', name: 'exec_run', isError: false },
        { kind: 'tool', phase: 'ended', toolCallId: 'call-2', name: 'exec_run' },
        { kind: 'lifecycle', phase: 'turn_ended' },
        { kind: 'lifecycle', phase: 'turn_started' },
        { kind: 'text_delta', text: 'Next step.' }
      ],
      usageAfter: 3
    });
  });

  it('starts the new turn at its own answer when a fold also carries that answer\'s tool round', () => {
    const p = projector();
    const run = (taskId: number) => ({ taskId, inputs: [], turns: 0 });
    p.project(view([], { run: run(9) }));
    p.project(view([], { run: run(9), tools: [{ callId: 'call-1', name: 'exec_run', status: 'running' }] }));
    // The run task changes only after a tool round, so the next answer and its whole round can be
    // appended before the listener sees the new task: the answer and call-2 belong to turn 14.
    const toolCall = { ...assistant('turn M says'), content: [{ type: 'text', text: 'turn M says' }, { type: 'toolCall', id: 'call-2', name: 'exec_run', arguments: {} }] };
    const next = p.project(view([
      entry(13, toolResult('call-1', 'exec_run', false), 12),
      entry(15, toolCall, 14),
      entry(17, toolResult('call-2', 'exec_run', false), 16)
    ], { run: run(14), tools: [{ callId: 'call-2', name: 'exec_run', status: 'done', entry: 17 }] }));
    expect(next).toEqual({
      events: [
        { kind: 'tool', phase: 'ended', toolCallId: 'call-1', name: 'exec_run', isError: false },
        { kind: 'lifecycle', phase: 'turn_ended' },
        { kind: 'lifecycle', phase: 'turn_started' },
        { kind: 'text_delta', text: 'turn M says' },
        { kind: 'tool', phase: 'started', toolCallId: 'call-2', name: 'exec_run' },
        { kind: 'tool', phase: 'ended', toolCallId: 'call-2', name: 'exec_run', isError: false }
      ],
      usageAfter: 2
    });
  });

  it('closes a text-only turn with its answer when queued input starts the next task', () => {
    const p = projector();
    const run = (taskId: number) => ({ taskId, inputs: [], turns: 0 });
    p.project(view([], { run: run(5) }));
    // Turn 5 answered without tools; the new task 9 has written nothing yet.
    const next = p.project(view([entry(6, assistant('turn N answer'), 5)], { run: run(9) }));
    expect(next).toEqual({
      events: [
        { kind: 'text_delta', text: 'turn N answer' },
        { kind: 'lifecycle', phase: 'turn_ended' },
        { kind: 'lifecycle', phase: 'turn_started' }
      ],
      usageAfter: 2
    });
  });

  it('redacts secrets in answer text and retry notices', () => {
    const p = projector();
    p.project(view([]));
    const { events } = p.project(view([], {
      run: { taskId: 5, inputs: [], turns: 0 },
      generation: { attempt: 1, message: assistant('key lease-secret-value'), retry: { at: 1, error: 'upstream saw lease-secret-value' } }
    }));
    expect(events.map((event) => event.kind)).toEqual(['lifecycle', 'lifecycle', 'text_delta', 'notice']);
    expect(JSON.stringify(events)).not.toContain('lease-secret-value');
  });
});
