import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRuntimeKindSchema } from '@cloud-harness/contracts';
import type { AgentStartRecord } from '../src/agent-protocol.js';
import { AGENT_RUNTIME_ADAPTER_VERSION, piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter } from '../src/agent-runtime-adapter.js';
import { piRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../src/durable-session-store.js';

const AGENT = `agent_${'a'.repeat(24)}`;
const UNKNOWN_LINEAGE = `agent_${'u'.repeat(24)}`;

const BASE: AgentStartRecord = {
  type: 'start',
  requestId: 'req-1',
  agentId: AGENT,
  prompt: 'do the task',
  tools: ['files_read'],
  gateway: { profile: 'default', lease: 'lease-1' },
  model: {
    id: 'model', name: 'Model', api: 'openai-completions', reasoning: false,
    contextWindow: 1_000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  },
  limits: { deadlineMs: 1_000, maxEvents: 10, maxOutputBytes: 1_000, maxEventBytes: 100, maxToolResultBytes: 100 }
};

const dirs: string[] = [];
const stores: DurableSessionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function durableStore(): Promise<DurableSessionStore> {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-conformance-'));
  dirs.push(dir);
  const store = new DurableSessionStore({ stateDir: join(dir, 'sessions'), enabled: true });
  stores.push(store);
  return store;
}

/** Every engine the runner ships, built as production builds it, so each one passes the same suite. */
const ENGINES: Array<{ name: string; build: () => Promise<AgentRuntimeAdapter>; isDefault: boolean }> = [
  { name: 'pi-coding', build: async () => piCodingAdapter({ sessionPersistenceEnabled: true }), isDefault: true },
  { name: 'pi-durable', build: async () => piDurableAdapter(await durableStore(), { durableRuntimeEnabled: true }), isDefault: false }
];

describe.each(ENGINES)('agent runtime adapter conformance: $name', ({ name, build, isDefault }) => {
  const fresh = { agentId: AGENT, lineageRootId: AGENT, epoch: 1, depth: 0 };

  it('declares the supported port version, a known kind, and a frozen, consistent capability set', async () => {
    const adapter = await build();
    expect(adapter.contractVersion).toBe(AGENT_RUNTIME_ADAPTER_VERSION);
    expect(adapter.kind).toBe(name);
    expect(AgentRuntimeKindSchema.safeParse(adapter.kind).success).toBe(true);
    expect(Object.isFrozen(adapter.capabilities)).toBe(true);
    expect(['runner-log', 'runtime-store']).toContain(adapter.capabilities.sessionHost);
    expect(adapter.capabilities.enabled).toBe(true);
    // Only an engine that hosts its own session store can leave work for a continuation to resume.
    if (adapter.capabilities.resumesUnfinishedWork) expect(adapter.capabilities.sessionHost).toBe('runtime-store');
  });

  it('is registered in the production registry under its kind', async () => {
    const registry = piRuntimeRegistry(await durableStore(), { sessionPersistenceEnabled: true, durableRuntimeEnabled: true });
    expect(registry.get(kindOf(name)).kind).toBe(name);
    expect(registry.isDefault(kindOf(name))).toBe(isDefault);
  });

  it('opens a session of its own kind whose start record keeps every engine-neutral field', async () => {
    const session = await (await build()).open(fresh);
    expect(session.kind).toBe(name);
    const record = session.startRecord(BASE);
    expect(record).toMatchObject(BASE);
    // The default engine leaves a fresh start record untouched; any other engine names itself.
    if (isDefault) expect(record).toEqual(BASE);
    else expect(record.runtime).toBe(name);
    expect(BASE).not.toHaveProperty('runtime');
  });

  it('answers every storage request with a response to that request, and serves it only when it hosts a store', async () => {
    const engine = await build();
    const session = await engine.open(fresh);
    const { response, limitExceeded } = await session.handleStorage({ type: 'storage_request', id: 'r-1', method: 'mintId', args: [] });
    expect(response).toMatchObject({ type: 'storage_response', id: 'r-1', ok: engine.capabilities.sessionHost === 'runtime-store' });
    expect(limitExceeded).toBe(false);
  });

  it('seals a fresh run as neither resumable nor over its cap', async () => {
    const session = await (await build()).open(fresh);
    expect(await session.seal()).toEqual({ resumable: false, overCap: false });
  });

  it('reports a lineage it never ran as not resumable, not over its cap, and not sealed', async () => {
    const engine = await build();
    expect(await engine.inspect(UNKNOWN_LINEAGE)).toEqual({ resumable: false, overCap: false });
    expect(engine.sealedLineage(UNKNOWN_LINEAGE)).toBe(false);
    expect(await engine.isLineageSealed(UNKNOWN_LINEAGE)).toBe(false);
  });
});

describe('Pi engine switches', () => {
  it('lets the coding runtime be continued only while session persistence is on', () => {
    expect(piCodingAdapter({ sessionPersistenceEnabled: false }).capabilities).toMatchObject({ enabled: true, continuable: false });
    expect(piCodingAdapter({ sessionPersistenceEnabled: true }).capabilities).toMatchObject({ enabled: true, continuable: true });
  });

  it('turns the durable engine on only when the instance opts in', async () => {
    const store = await durableStore();
    expect(piDurableAdapter(store, { durableRuntimeEnabled: false }).capabilities.enabled).toBe(false);
    expect(piDurableAdapter(store, { durableRuntimeEnabled: true }).capabilities).toMatchObject({ enabled: true, continuable: true, resumesUnfinishedWork: true });
  });
});

function kindOf(name: string) {
  return AgentRuntimeKindSchema.parse(name);
}
