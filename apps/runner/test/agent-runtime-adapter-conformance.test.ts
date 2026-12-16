import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentProxyOperationSchema, AgentRuntimeKindSchema, type AgentRuntimeKind } from '@cloud-harness/contracts';
import { AgentOutputRecordSchema, type AgentInputRecord, type AgentStartRecord } from '../src/agent-protocol.js';
import { AGENT_RUNTIME_ADAPTER_VERSION, piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter, type AgentRuntimeTransport } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry, piRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { assertRuntimeConforms } from '../src/agent-governance/runtime-adapters.js';
import { syntheticRuntimeAdapter } from './support/synthetic-runtime-adapter.js';
import { applySqliteMigrations, SQLITE_MIGRATIONS } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';
import { DurableSessionStore, type DurableSessionStoreOptions, type DurableStorageBackendLoader } from '../src/durable-session-store.js';
import { managedCliAdapters, type ManagedCliRuntimeOptions } from '../src/managed-cli-runtime-adapter.js';

/** Both managed CLI engines on, with an agent image whose CLIs report a supported version. */
const MANAGED_CLI_ON: ManagedCliRuntimeOptions = {
  enabled: { codex: true, 'claude-code': true },
  readVersion: async (entry) => `${entry.command} ${entry.supportedVersions.min}`
};
const managedCli = (kind: 'codex' | 'claude-code') => managedCliAdapters(MANAGED_CLI_ON).find((adapter) => adapter.kind === kind)!;

const AGENT = `agent_${'a'.repeat(24)}`;
const UNKNOWN_LINEAGE = `agent_${'u'.repeat(24)}`;
const SUCCESSOR = `agent_${'s'.repeat(24)}`;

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

/** A transport that records what an engine sends, or fails every send as a closed channel does. */
function transport(fail = false): AgentRuntimeTransport & { sent: AgentInputRecord[] } {
  const sent: AgentInputRecord[] = [];
  return {
    sent,
    async send(record) {
      if (fail) throw new Error('agent channel closed');
      sent.push(record);
    }
  };
}

const dirs: string[] = [];
const stores: DurableSessionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-conformance-'));
  dirs.push(dir);
  return dir;
}

async function durableStore(options: Partial<DurableSessionStoreOptions> = {}): Promise<DurableSessionStore> {
  const store = new DurableSessionStore({ stateDir: join(await tempDir(), 'sessions'), enabled: true, ...options });
  stores.push(store);
  return store;
}

/**
 * A storage backend whose session always holds one live task, so a run ends with unfinished work
 * without driving the real engine. The cast is the only way to hand the store a partial backend;
 * the store calls nothing else on it in these cases.
 */
const pendingWorkLoader: DurableStorageBackendLoader = {
  isRequestError: () => false,
  async open(path: string) {
    await writeFile(path, '', { flag: 'a' });
    return {
      async mintId() { return 1; },
      async scanTasks() { return { items: [{ id: 1 }], next: undefined }; },
      async close() { /* nothing held */ }
    } as never;
  }
};

/** A lineage database the previous durable store version wrote, which this release seals. */
async function sealedDurableStore(lineageRootId: string): Promise<DurableSessionStore> {
  const legacyStateDir = join(await tempDir(), 'legacy-sessions');
  await mkdir(legacyStateDir, { recursive: true, mode: 0o700 });
  const database = await openNodeSqliteDatabase(join(legacyStateDir, `${lineageRootId}.sqlite`));
  try {
    await applySqliteMigrations(database, SQLITE_MIGRATIONS.slice(0, 1));
  } finally {
    await database.close();
  }
  const store = await durableStore({ legacyStateDir });
  await store.measure();
  return store;
}

/**
 * Every engine the runner ships, built as production builds it, so each one passes the same suite.
 * An engine that claims a capability must supply the fixture that proves it: `withPendingWork` for
 * `resumesUnfinishedWork`, and `withSealedLineage` for an engine that can refuse a lineage.
 */
type EngineFixture = {
  name: string;
  isDefault: boolean;
  /** Whether the engine already speaks the runner protocol, so `observe` must leave records untouched. */
  nativeProtocol: boolean;
  build: () => Promise<AgentRuntimeAdapter>;
  withPendingWork?: () => Promise<AgentRuntimeAdapter>;
  withSealedLineage?: (lineageRootId: string) => Promise<AgentRuntimeAdapter>;
  /** For an engine that is not shipped: the known kind whose registry slot it fills. */
  slot?: AgentRuntimeKind;
};
const ENGINES: EngineFixture[] = [
  { name: 'pi-coding', build: async () => piCodingAdapter({ sessionPersistenceEnabled: true }), isDefault: true, nativeProtocol: true },
  {
    name: 'pi-durable',
    isDefault: false,
    nativeProtocol: true,
    build: async () => piDurableAdapter(await durableStore(), { durableRuntimeEnabled: true }),
    withPendingWork: async () => piDurableAdapter(await durableStore({ loader: pendingWorkLoader }), { durableRuntimeEnabled: true }),
    withSealedLineage: async (lineageRootId) => piDurableAdapter(await sealedDurableStore(lineageRootId), { durableRuntimeEnabled: true })
  },
  // The managed CLI drivers translate native events into runner records inside the agent container.
  { name: 'codex', isDefault: false, nativeProtocol: true, build: async () => managedCli('codex') },
  { name: 'claude-code', isDefault: false, nativeProtocol: true, build: async () => managedCli('claude-code') },
  // A fourth engine built on the port alone, filling a known kind's slot because the public kind list is closed.
  { name: 'synthetic', slot: 'claude-code', isDefault: false, nativeProtocol: true, build: async () => syntheticRuntimeAdapter({ slot: 'claude-code' }) }
];
describe.each(ENGINES)('agent runtime adapter conformance: $name', ({ name, slot, build, isDefault, nativeProtocol, withPendingWork, withSealedLineage }) => {
  const fresh = { agentId: AGENT, lineageRootId: AGENT, epoch: 1, depth: 0 };
  const kind = slot ?? kindOf(name);

  it('declares the supported port version, a known kind, and a frozen, consistent capability set', async () => {
    const adapter = await build();
    expect(adapter.contractVersion).toBe(AGENT_RUNTIME_ADAPTER_VERSION);
    expect(adapter.kind).toBe(kind);
    expect(AgentRuntimeKindSchema.safeParse(adapter.kind).success).toBe(true);
    expect(Object.isFrozen(adapter.capabilities)).toBe(true);
    expect(['runner-log', 'runtime-store']).toContain(adapter.capabilities.sessionHost);
    expect(adapter.capabilities.enabled).toBe(true);
    // Only an engine that hosts its own session store can leave work for a continuation to resume.
    if (adapter.capabilities.resumesUnfinishedWork) expect(adapter.capabilities.sessionHost).toBe('runtime-store');
  });

  it.skipIf(slot !== undefined)('is registered in the production registry under its kind', async () => {
    const registry = piRuntimeRegistry(await durableStore(), { sessionPersistenceEnabled: true, durableRuntimeEnabled: true }, MANAGED_CLI_ON);
    expect(registry.get(kind).kind).toBe(name);
    expect(registry.isDefault(kind)).toBe(isDefault);
  });

  it('declares a frozen action manifest for its own kind that brokers every proxy operation and nothing natively', async () => {
    const adapter = await build();
    expect(Object.isFrozen(adapter.actions)).toBe(true);
    expect(adapter.actions.runtimeId).toBe(kind);
    expect([...adapter.actions.brokered].sort()).toEqual([...AgentProxyOperationSchema.options].sort());
    expect(adapter.actions.native).toEqual([]);
    expect(() => assertRuntimeConforms(adapter, AgentProxyOperationSchema.options)).not.toThrow();
  });

  it('is admitted by a registry that holds it in its slot, through the same probe and conformance checks', async () => {
    const adapter = await build();
    const others = [piCodingAdapter({ sessionPersistenceEnabled: true }), piDurableAdapter(await durableStore(), { durableRuntimeEnabled: true }), ...managedCliAdapters(MANAGED_CLI_ON)]
      .filter((other) => other.kind !== kind);
    const registry = new AgentRuntimeRegistry([...others, adapter], 'pi-coding');
    const { adapter: admitted, probe } = await registry.admitReadyProbe(kind);
    expect(admitted).toBe(adapter);
    expect(probe).toMatchObject({ kind, available: true });
    expect(() => registry.conform(admitted, ['files_read', 'exec_run', 'files_delete'])).not.toThrow();
  });

  it('opens a session of its own kind whose start record keeps every engine-neutral field', async () => {
    const session = await (await build()).open(fresh);
    expect(session.kind).toBe(kind);
    const record = session.startRecord(BASE);
    expect(record).toMatchObject(BASE);
    // The default engine leaves a fresh start record untouched; any other engine names itself.
    if (isDefault) expect(record).toEqual(BASE);
    else expect(record.runtime).toBe(kind);
    expect(BASE).not.toHaveProperty('runtime');
  });

  it('answers every storage request with a response to that request, and serves it only when it hosts a store', async () => {
    const engine = await build();
    const session = await engine.open(fresh);
    const { response, limitExceeded } = await session.handleStorage({ type: 'storage_request', id: 'r-1', method: 'mintId', args: [] });
    expect(response).toMatchObject({ type: 'storage_response', id: 'r-1', ok: engine.capabilities.sessionHost === 'runtime-store' });
    expect(limitExceeded).toBe(false);
  });

  it('probes as available while enabled, without claiming state, and names a lineage native session by its host', async () => {
    const engine = await build();
    const probe = await engine.probe();
    expect(probe).toMatchObject({ kind, available: true });
    expect(probe.reasonCode).toBeUndefined();
    expect(probe.reason).toBeUndefined();
    // Every engine speaks at least one model API the gateway routes.
    expect(engine.capabilities.modelApis?.length ?? 1).toBeGreaterThan(0);
    expect(probe.nativeSession).toBeUndefined();
    expect(await engine.probe(AGENT)).toMatchObject({
      kind, available: true, nativeSession: { host: engine.capabilities.sessionHost, lineageRootId: AGENT }
    });
    // Probing claims nothing: a run can still open the lineage afterwards.
    const session = await engine.open(fresh);
    await session.seal();
  });

  it('starts a run by delivering exactly its completed start record, and fails when delivery fails', async () => {
    const session = await (await build()).open(fresh);
    const start = session.startRecord(BASE);
    const channel = transport();
    await session.startRun(channel, start);
    expect(channel.sent).toEqual([start]);
    await expect(session.startRun(transport(true), start)).rejects.toThrow(/closed/);
    await session.seal();
  });

  it('observes every record kind into one the runner pipeline accepts, of the same kind', async () => {
    const session = await (await build()).open(fresh);
    const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, cost: 0.01 };
    const outputs = [
      { type: 'event', sequence: 1, event: { type: 'agent_start' } },
      { type: 'usage', sequence: 2, usage },
      { type: 'session_message', seq: 0, message: { role: 'assistant', content: 'done' } },
      { type: 'tool_cancel', requestId: 'req-2' },
      { type: 'terminal', state: 'SUCCEEDED', usage }
    ].map((record) => AgentOutputRecordSchema.parse(record));
    for (const output of outputs) {
      const observed = session.observe(output);
      expect(AgentOutputRecordSchema.parse(observed).type).toBe(output.type);
      // An engine whose wire format already is the runner protocol passes records through untouched.
      if (nativeProtocol) expect(observed).toEqual(output);
    }
    await session.seal();
  });

  it('delivers a message or cancel command as one record with a fresh request ID, and fails when delivery fails', async () => {
    const session = await (await build()).open(fresh);
    const channel = transport();
    await session.command(channel, { type: 'message', behavior: 'steer', text: 'look again' });
    await session.command(channel, { type: 'message', behavior: 'followUp', text: 'then this' });
    await session.command(channel, { type: 'cancel', reason: 'cancelled by owner' });
    await session.command(channel, { type: 'cancel' });
    expect(channel.sent).toMatchObject([
      { type: 'message', behavior: 'steer', text: 'look again' },
      { type: 'message', behavior: 'followUp', text: 'then this' },
      { type: 'cancel', reason: 'cancelled by owner' },
      { type: 'cancel' }
    ]);
    expect(channel.sent[3]).not.toHaveProperty('reason');
    const ids = channel.sent.map((record) => record.type === 'storage_response' ? record.id : record.requestId);
    expect(new Set(ids).size).toBe(ids.length);
    await expect(session.command(transport(true), { type: 'cancel' })).rejects.toThrow(/closed/);
    await session.seal();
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
  it('carries a continuation into its start record as its capabilities declare', async () => {
    const engine = await build();
    if (!engine.capabilities.continuable) {
      // An engine that is never continued keeps no session to replay or resume.
      expect(engine.capabilities.resumesUnfinishedWork).toBe(false);
      const session = await engine.open(fresh);
      expect(session.startRecord(BASE)).not.toHaveProperty('session');
      expect(session.startRecord(BASE)).not.toHaveProperty('durableResume');
      return;
    }
    const sessionLog = { messages: [{ role: 'user', content: 'earlier' }], headSha256: 'a'.repeat(64) };
    for (const resume of ['continue', 'abort'] as const) {
      const session = await engine.open({ agentId: SUCCESSOR, lineageRootId: AGENT, epoch: 1, depth: 1, resume, sessionLog });
      const record = session.startRecord(BASE);
      expect(record).toMatchObject(BASE);
      // An engine on the runner's log replays it; an engine with its own store never receives it.
      if (engine.capabilities.sessionHost === 'runner-log') expect(record.session).toEqual(sessionLog);
      else expect(record).not.toHaveProperty('session');
      // Only an engine that resumes unfinished work is told whether to continue or abort it.
      if (engine.capabilities.resumesUnfinishedWork) expect(record.durableResume).toBe(resume);
      else expect(record).not.toHaveProperty('durableResume');
      await session.seal();
    }
  });

  it('agrees on a sealed lineage whether measured earlier or now, and seals only when it can', async () => {
    if (!withSealedLineage) {
      const engine = await build();
      expect(engine.sealedLineage(AGENT)).toBe(false);
      expect(await engine.isLineageSealed(AGENT)).toBe(false);
      return;
    }
    const engine = await withSealedLineage(AGENT);
    expect(engine.sealedLineage(AGENT)).toBe(true);
    expect(await engine.isLineageSealed(AGENT)).toBe(true);
    // Another lineage on the same engine stays continuable.
    expect(engine.sealedLineage(UNKNOWN_LINEAGE)).toBe(false);
    expect(await engine.isLineageSealed(UNKNOWN_LINEAGE)).toBe(false);
    // A sealed lineage is never resumed.
    expect(await engine.inspect(AGENT)).toMatchObject({ resumable: false });
  });

  it('reports unfinished work for a continuation to resume exactly when it declares it can', async () => {
    const declared = (await build()).capabilities.resumesUnfinishedWork;
    expect(withPendingWork !== undefined).toBe(declared);
    if (!withPendingWork) return;
    const engine = await withPendingWork();
    const session = await engine.open(fresh);
    expect(await session.seal()).toEqual({ resumable: true, overCap: false });
    // After the run is gone (for example across a runner restart) the same answer comes from inspect.
    expect(await engine.inspect(AGENT)).toEqual({ resumable: true, overCap: false });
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
    expect(await piDurableAdapter(store, { durableRuntimeEnabled: false }).probe()).toEqual({
      kind: 'pi-durable', available: false, reasonCode: 'disabled', reason: 'the pi-durable agent runtime is off on this instance'
    });
    expect(piDurableAdapter(store, { durableRuntimeEnabled: true }).capabilities).toMatchObject({ enabled: true, continuable: true, resumesUnfinishedWork: true });
  });
});

function kindOf(name: string) {
  return AgentRuntimeKindSchema.parse(name);
}
