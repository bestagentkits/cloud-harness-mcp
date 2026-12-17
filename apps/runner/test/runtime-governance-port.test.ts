import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentProxyOperationSchema, HarnessError, type AgentRuntimeKind, type RunnerAgentsConfig } from '@cloud-harness/contracts';
import { piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { assertRuntimeConforms, RUNTIME_UNSUPPORTED_REASON } from '../src/agent-governance/runtime-adapters.js';
import { DurableSessionStore } from '../src/durable-session-store.js';
import { managedCliAdapters, type ManagedCliRuntimeOptions } from '../src/managed-cli-runtime-adapter.js';
import { createAgentHarness, RecordScript, TEST_AGENTS_CONFIG, type AgentHarness } from './support/agent-runtime-fakes.js';
import { syntheticRuntimeAdapter, type SyntheticRuntimeOptions } from './support/synthetic-runtime-adapter.js';

const CLI_ON = (version: (kind: string) => string): ManagedCliRuntimeOptions => ({
  enabled: { codex: true, 'claude-code': true },
  readVersion: async (entry) => version(entry.supportedVersions.min)
});
const SUPPORTED = CLI_ON((min) => `cli ${min}`);
const TOO_NEW = CLI_ON(() => 'cli 99.0.0');

const durableStores: DurableSessionStore[] = [];
const durableDirs: string[] = [];
/** A durable session store on disk, so a durable run can claim its lineage; removed after each test. */
function durableStore(): DurableSessionStore {
  const dir = mkdtempSync(join(tmpdir(), 'governance-port-'));
  durableDirs.push(dir);
  const store = new DurableSessionStore({ stateDir: join(dir, 'sessions'), enabled: true });
  durableStores.push(store);
  return store;
}
afterEach(async () => {
  for (const store of durableStores.splice(0)) await store.close();
  for (const dir of durableDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function registry(options: { durable?: boolean; cli?: ManagedCliRuntimeOptions; synthetic?: SyntheticRuntimeOptions; sessions?: DurableSessionStore } = {}): AgentRuntimeRegistry {
  const adapters: AgentRuntimeAdapter[] = [
    piCodingAdapter({ sessionPersistenceEnabled: false }),
    piDurableAdapter(options.sessions ?? new DurableSessionStore({ stateDir: undefined, enabled: false }), { durableRuntimeEnabled: options.durable ?? true }),
    ...managedCliAdapters(options.cli ?? SUPPORTED)
  ];
  const synthetic = options.synthetic;
  if (synthetic === undefined) return new AgentRuntimeRegistry(adapters, 'pi-coding');
  return new AgentRuntimeRegistry([...adapters.filter((adapter) => adapter.kind !== synthetic.slot), syntheticRuntimeAdapter(synthetic)], 'pi-coding');
}

const ALL_OPERATIONS = AgentProxyOperationSchema.options;

describe('spawn admission probe and conformance, per adapter', () => {
  it.each(['pi-coding', 'pi-durable', 'codex', 'claude-code'] as const)('admits %s and lets it broker every proxy operation', async (kind) => {
    const engines = registry();
    const { adapter } = await engines.admitReadyProbe(kind);
    expect(() => engines.conform(adapter, ALL_OPERATIONS)).not.toThrow();
  });

  it('refuses each engine whose probe fails, with the probe reason', async () => {
    await expect(registry({ durable: false }).admitReadyProbe('pi-durable')).rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: /off on this instance/u });
    for (const kind of ['codex', 'claude-code'] as const) {
      await expect(registry({ cli: TOO_NEW }).admitReadyProbe(kind)).rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: /outside the supported range/u });
    }
    await expect(registry({ synthetic: { slot: 'codex', available: false } }).admitReadyProbe('codex'))
      .rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: 'the synthetic engine is not reachable' });
  });

  it('maps a transient probe failure to a retryable UNAVAILABLE and logs only its code', async () => {
    const log = vi.fn();
    const transient = Object.assign(new Error('connect ECONNREFUSED /var/run/docker.sock'), { code: 'ECONNREFUSED' });
    const synthetic = syntheticRuntimeAdapter({ slot: 'codex', probeError: transient });
    const engines = new AgentRuntimeRegistry([
      piCodingAdapter({ sessionPersistenceEnabled: false }),
      piDurableAdapter(new DurableSessionStore({ stateDir: undefined, enabled: false }), { durableRuntimeEnabled: false }),
      ...managedCliAdapters(SUPPORTED).filter((adapter) => adapter.kind !== 'codex'),
      synthetic
    ], 'pi-coding', { log });
    const refusal = await engines.admitReadyProbe('codex').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(HarnessError);
    expect(refusal).toMatchObject({ code: 'UNAVAILABLE', status: 503, retryable: true, message: 'the codex agent runtime could not be checked right now; retry shortly' });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn', msg: 'agent runtime probe failed', runtime: 'codex', error: 'ECONNREFUSED' }));
    // Neither the path nor the original text reaches the log or the refusal.
    expect(JSON.stringify(log.mock.calls)).not.toContain('docker.sock');
    expect((refusal as Error).message).not.toContain('docker.sock');
    const timedOut = Object.assign(new Error('probe timed out'), { name: 'TimeoutError' });
    await expect(new AgentRuntimeRegistry([...registry().kinds().filter((kind) => kind !== 'codex').map((kind) => registry().get(kind)), syntheticRuntimeAdapter({ slot: 'codex', probeError: timedOut })], 'pi-coding', { log: vi.fn() }).admitReadyProbe('codex')).rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true });
  });

  it('lets an unexpected probe fault surface unchanged', async () => {
    const fault = new TypeError('unexpected version output');
    await expect(registry({ synthetic: { slot: 'codex', probeError: fault } }).admitReadyProbe('codex')).rejects.toBe(fault);
    // A plain Error without a system code, as the managed CLI adapter re-throws from its version gate.
    const cliFault = new Error('version gate fault');
    await expect(registry({ synthetic: { slot: 'claude-code', probeError: cliFault } }).admitReadyProbe('claude-code')).rejects.toBe(cliFault);
  });

  it.each(['pi-durable', 'codex', 'claude-code'] as const)('admits the port-only synthetic engine in the %s slot', async (slot) => {
    const engines = registry({ synthetic: { slot } });
    const { adapter } = await engines.admitReadyProbe(slot);
    expect(adapter.actions.runtimeId).toBe(slot);
    expect(() => engines.conform(adapter, ALL_OPERATIONS)).not.toThrow();
  });

  it('refuses an engine that cannot broker a granted operation with the stable RUNTIME_UNSUPPORTED reason', async () => {
    const engines = registry({ synthetic: { slot: 'codex', brokered: ['files_read'] } });
    const { adapter } = await engines.admitReadyProbe('codex');
    expect(() => engines.conform(adapter, ['files_read'])).not.toThrow();
    const refusal = (() => { try { engines.conform(adapter, ['files_read', 'exec_run', 'files_write']); } catch (error) { return error; } return undefined; })();
    expect(refusal).toBeInstanceOf(HarnessError);
    expect(refusal).toMatchObject({ code: 'NOT_SUPPORTED', status: 400, retryable: false, details: { reason: RUNTIME_UNSUPPORTED_REASON } });
    expect((refusal as HarnessError).message).toBe('RUNTIME_UNSUPPORTED: the codex agent runtime cannot broker exec_run, files_write');
  });

  it('refuses an engine that performs any native action, even for operations it brokers', () => {
    const native = syntheticRuntimeAdapter({ slot: 'claude-code', native: ['shell'] });
    expect(() => assertRuntimeConforms(native, ['files_read'])).toThrow(/RUNTIME_UNSUPPORTED: the claude-code agent runtime performs native actions \(shell\)/u);
  });

  it('refuses at construction an adapter whose manifest names another engine or an unknown operation', () => {
    const misnamed = { ...syntheticRuntimeAdapter({ slot: 'codex' }), actions: { runtimeId: 'pi', brokered: ['files_read' as const], native: [] } };
    const adapters = (extra: AgentRuntimeAdapter) => [
      piCodingAdapter({ sessionPersistenceEnabled: false }),
      piDurableAdapter(new DurableSessionStore({ stateDir: undefined, enabled: false }), { durableRuntimeEnabled: false }),
      ...managedCliAdapters(SUPPORTED).filter((adapter) => adapter.kind !== 'codex'),
      extra
    ];
    expect(() => new AgentRuntimeRegistry(adapters(misnamed), 'pi-coding')).toThrow('agent runtime adapter codex declares actions for pi');
    expect(() => new AgentRuntimeRegistry(adapters(syntheticRuntimeAdapter({ slot: 'codex', brokered: ['files_read', 'bash'] })), 'pi-coding'))
      .toThrow('agent runtime adapter codex brokers unknown operations bash');
  });
});

const GOVERNED_CONFIG: RunnerAgentsConfig = {
  ...TEST_AGENTS_CONFIG,
  profiles: (['chat-completions', 'responses', 'messages'] as const).map((apiMode) => ({
    ...TEST_AGENTS_CONFIG.profiles[0]!,
    id: apiMode, apiMode, maxProxyOperations: ['files_read', 'files_write', 'exec_run', 'git_status']
  }))
};
const PROFILE_FOR: Readonly<Record<AgentRuntimeKind, string>> = { 'pi-coding': 'chat-completions', 'pi-durable': 'chat-completions', codex: 'responses', 'claude-code': 'messages' };

const harnesses: AgentHarness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.close();
});

/** An agent manager whose registry holds the engine under test, with a preset admission spy and no coding binding. */
function governedHarness(engines: AgentRuntimeRegistry) {
  const admitPresetSpawn = vi.fn();
  const harness = createAgentHarness({
    config: GOVERNED_CONFIG,
    dependencies: { runtimes: engines, admitPresetSpawn, permitsBrokeredOperations: () => false }
  });
  harnesses.push(harness);
  const rows = () => (harness.store.database.prepare('SELECT COUNT(*) AS count FROM agents').get() as { count: number }).count;
  return { harness, admitPresetSpawn, rows };
}

const ENGINES: ReadonlyArray<{ name: string; kind: AgentRuntimeKind; engines: () => AgentRuntimeRegistry }> = [
  { name: 'pi-coding', kind: 'pi-coding', engines: () => registry() },
  { name: 'pi-durable', kind: 'pi-durable', engines: () => registry({ sessions: durableStore() }) },
  { name: 'codex', kind: 'codex', engines: () => registry() },
  { name: 'claude-code', kind: 'claude-code', engines: () => registry() },
  { name: 'synthetic', kind: 'claude-code', engines: () => registry({ synthetic: { slot: 'claude-code' } }) }
];

describe.each(ENGINES)('governance gates through the shared runtime port: $name', ({ kind, engines }) => {
  const spawnOn = (harness: AgentHarness, overrides: Record<string, unknown>) =>
    harness.spawn({ runtime: kind, profileId: PROFILE_FOR[kind], ...overrides });

  it('admits a preset spawn through the policy admission with the same request', async () => {
    const { harness, admitPresetSpawn } = governedHarness(engines());
    const agentId = await spawnOn(harness, { preset: 'safe-coding', proxyOperations: ['files_read', 'exec_run'] });
    expect(admitPresetSpawn).toHaveBeenCalledTimes(1);
    expect(admitPresetSpawn).toHaveBeenCalledWith({
      ownerId: harness.ownerId, workspaceId: harness.workspace.id, workspaceGeneration: 1, agentId, agentGeneration: 1, preset: 'safe-coding'
    });
  });

  it('refuses a brokered-only operation without a preset or coding binding, creating nothing', async () => {
    const { harness, admitPresetSpawn, rows } = governedHarness(engines());
    await expect(spawnOn(harness, { proxyOperations: ['exec_run'] })).rejects.toThrow(/available only to a coding workflow agent/u);
    expect(admitPresetSpawn).not.toHaveBeenCalled();
    expect(rows()).toBe(0);
    expect(harness.launcher.processes).toHaveLength(0);
  });

  it('executes a granted proxy call and refuses an ungranted one at tool time', async () => {
    const { harness } = governedHarness(engines());
    const agentId = await spawnOn(harness, { proxyOperations: ['files_read'] });
    await harness.waitForStatus(agentId, 'RUNNING');
    const results: Buffer[] = [];
    harness.launcher.processFor(agentId).stdin.on('data', (chunk: Buffer) => results.push(chunk));
    harness.send(agentId, new RecordScript().turn({ tools: [
      { toolCallId: 'granted', operation: 'files_read', input: { path: 'README.md' } },
      { toolCallId: 'ungranted', operation: 'files_write', input: { path: 'README.md', content: 'x' } }
    ] }));
    const answers = () => Buffer.concat(results).toString('utf8').split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; requestId?: string; isError?: boolean })
      .filter((record) => record.type === 'tool_result');
    await vi.waitFor(() => expect(answers()).toHaveLength(2), { timeout: 5_000, interval: 5 });
    expect(answers().find((answer) => answer.requestId === 'req-granted')?.isError).toBe(false);
    expect(answers().find((answer) => answer.requestId === 'req-ungranted')?.isError).toBe(true);
    expect(harness.toolExecutor.mock.calls.map(([request]) => request.operation)).toEqual(['files_read']);
  });

  it('refuses a policy-denied preset, creating nothing', async () => {
    const { harness, admitPresetSpawn, rows } = governedHarness(engines());
    admitPresetSpawn.mockImplementation(() => {
      throw new HarnessError('FORBIDDEN', 'ACTION_DENIED: preset ship-pr is wider than the bound preset research', 403, false);
    });
    await expect(spawnOn(harness, { preset: 'ship-pr', proxyOperations: ['exec_run'] })).rejects.toThrow(/wider than the bound preset/u);
    expect(rows()).toBe(0);
  });
});

describe('spawn admission refuses a non-conforming engine before reserving anything', () => {
  it('refuses with RUNTIME_UNSUPPORTED and leaves no agent, lease or container', async () => {
    const { harness, admitPresetSpawn, rows } = governedHarness(registry({ synthetic: { slot: 'claude-code', brokered: ['files_read'] } }));
    const response = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn', {
      workspaceId: harness.workspace.id, prompt: 'inspect', idempotencyKey: 'narrow-engine-spawn', runtime: 'claude-code', profileId: 'messages',
      proxyOperations: ['files_read', 'files_write'], ttlSeconds: 60, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000
    }).catch((error: unknown) => error);
    expect(response).toMatchObject({ code: 'NOT_SUPPORTED', details: { reason: RUNTIME_UNSUPPORTED_REASON } });
    expect(admitPresetSpawn).not.toHaveBeenCalled();
    expect(rows()).toBe(0);
    expect(harness.gateway.issued).toHaveLength(0);
    expect(harness.launcher.processes).toHaveLength(0);
  });

  it('refuses before starting a native-login egress proxy, probing, or syncing the gateway', async () => {
    const nativeLogin = { assertEnabled: vi.fn(), homeForRun: vi.fn(), ensureEgress: vi.fn(async () => undefined) };
    const probe = vi.fn();
    const narrow = syntheticRuntimeAdapter({ slot: 'claude-code', brokered: ['files_read'] });
    const engines = registry({ synthetic: { slot: 'claude-code', brokered: ['files_read'] } });
    const adapter = engines.get('claude-code');
    expect(adapter.actions).toEqual(narrow.actions);
    const originalProbe = adapter.probe.bind(adapter);
    Object.assign(adapter, { probe: async (lineage?: string) => { probe(); return await originalProbe(lineage); } });
    const harness = createAgentHarness({ config: GOVERNED_CONFIG, dependencies: { runtimes: engines, nativeLogin: nativeLogin as never } });
    harnesses.push(harness);
    const sync = vi.spyOn(harness.manager, 'ensureGatewaySynced');
    const refusal = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn', {
      workspaceId: harness.workspace.id, prompt: 'inspect', idempotencyKey: 'narrow-native-spawn', runtime: 'claude-code', profileId: 'messages',
      accountConnectionId: `acct_${'a'.repeat(24)}`, proxyOperations: ['files_read', 'files_write'],
      ttlSeconds: 60, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000
    }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'NOT_SUPPORTED', details: { reason: RUNTIME_UNSUPPORTED_REASON } });
    expect(nativeLogin.ensureEgress).not.toHaveBeenCalled();
    expect(nativeLogin.homeForRun).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(harness.gateway.issued).toHaveLength(0);
  });
});
