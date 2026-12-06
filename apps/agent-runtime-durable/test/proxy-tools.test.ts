import { describe, expect, it } from 'vitest';
import { AgentProxyOperationSchema } from '../../agent-runtime/src/protocol-schemas.js';
import { GITHUB_READ_ACTIONS as RUNTIME_GITHUB_READ_ACTIONS, PROXY_DESCRIPTIONS as RUNTIME_DESCRIPTIONS, ProxyToolBroker } from '../../agent-runtime/src/proxy-tools.js';
import { BROKERED_ONLY_PROXY_OPERATIONS, GITHUB_READ_ACTIONS } from '@cloud-harness/contracts';
import { createRedactor } from '../../agent-runtime/src/redaction.js';
import { DurableEventProjector } from '../src/events.js';
import { PROXY_OPERATIONS } from '../src/protocol.js';
import { DurableToolBroker, GITHUB_READ_ACTIONS as DURABLE_GITHUB_READ_ACTIONS, PROXY_DESCRIPTIONS as DURABLE_DESCRIPTIONS } from '../src/proxy-tools.js';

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
  });

  it('reruns every operation after a crash, so the runner\'s effect ledger sees the original request id', () => {
    const tools = new DurableToolBroker(() => undefined, createRedactor(), 1_024).createTools(PROXY_OPERATIONS);
    // A mutation is not applied twice by its rerun: the ledger returns or reconciles it by request id.
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.replay])))
      .toEqual(Object.fromEntries(PROXY_OPERATIONS.map((operation) => [operation, 'safe'])));
  });
});
describe('durable event projection', () => {
  const assistant = (text: string) => ({
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
    api: 'faux',
    provider: 'faux',
    model: 'faux',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop' as const,
    timestamp: 0
  });

  it('sends a streamed answer once and the unstreamed rest when it is committed', () => {
    const projector = new DurableEventProjector(createRedactor(['lease-secret-value']), 1_024);
    const texts = [
      ...projector.project({ type: 'message_start', message: assistant('') } as never),
      ...projector.project({ type: 'message_update', usage: assistant('').usage, changes: [{ type: 'text_delta', contentIndex: 0, delta: 'Hello ' }] } as never),
      ...projector.project({ type: 'message_end', entry: { id: 1, conversationId: 1, kind: 'pi.assistant', model: [assistant('Hello world')] } } as never)
    ];
    expect(texts).toEqual([{ kind: 'text_delta', text: 'Hello ' }, { kind: 'text_delta', text: 'world' }]);
  });

  it('redacts secrets in answer text', () => {
    const projector = new DurableEventProjector(createRedactor(['lease-secret-value']), 1_024);
    const [event] = projector.project({ type: 'message_start', message: assistant('key lease-secret-value') } as never);
    expect(JSON.stringify(event)).not.toContain('lease-secret-value');
  });
});
