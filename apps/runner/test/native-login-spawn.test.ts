import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { HarnessError, RunnerAgentsConfigSchema, RuntimeAccountFlagsSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_LOGIN_REVOKED_REASON, AgentManager } from '../src/agent-manager.js';
import { nativeLoginPort } from '../src/native-login.js';
import { DurableSessionStore } from '../src/durable-session-store.js';
import { piCodingAdapter, piDurableAdapter } from '../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { managedCliAdapters } from '../src/managed-cli-runtime-adapter.js';
import type { AgentGatewayControl, AgentLeaseGrant } from '../src/agent-gateway-control.js';
import type { AgentLaunchSpec, AgentLauncher, AgentRuntimeProcess } from '../src/agent-launcher.js';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { CredentialBroker } from '../src/credential-broker.js';
import { ModelSpendLedger } from '../src/model-spend-ledger.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

const directories: string[] = [];
const stores: StateStore[] = [];
const managers: AgentManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop().catch(() => undefined);
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const config = RunnerAgentsConfigSchema.parse({
  image: 'cloud-harness-agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  codexRuntimeEnabled: true,
  codexNativeLoginEnabled: true,
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model', apiMode: 'responses',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
    maxProxyOperations: ['files_read', 'files_write']
  }],
  limits: { minTtlSeconds: 30, maxTtlSeconds: 3_600 }
});

class FakeGateway {
  readonly issued: AgentLeaseGrant[] = [];
  async gatewayContainer(): Promise<string> { return 'gateway'; }
  async issue(input: Omit<AgentLeaseGrant, 'lease' | 'gatewayBootId'>): Promise<AgentLeaseGrant> {
    const grant = { ...input, lease: 'l'.repeat(43) };
    this.issued.push(grant);
    return grant;
  }
  async revokeAndDrain(): Promise<void> {}
  async cancelAndDrain(): Promise<void> {}
  async queryDigest() { return { gatewayBootId: 'boot', snapshotDigest: '', activeProfileCount: 0, activeCredentialCount: 0, activeLeaseCount: 0 }; }
}

class FakeLauncher implements AgentLauncher {
  readonly launches: AgentLaunchSpec[] = [];
  async launch(spec: AgentLaunchSpec): Promise<AgentRuntimeProcess> {
    this.launches.push(spec);
    const process = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() } as unknown as ChildProcessWithoutNullStreams;
    return { process, exited: Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>().promise };
  }
  readonly cleanups: string[] = [];
  async cleanup(spec: { containerName: string }): Promise<void> { this.cleanups.push(spec.containerName); }
  async inspect(): Promise<{ container: boolean; network: boolean }> { return { container: false, network: false }; }
}

function setup(options: { flag?: boolean; port?: boolean; egressFails?: boolean; onEgress?: () => void; claudeCode?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'native-login-spawn-'));
  directories.push(directory);
  const homeRoot = join(directory, 'homes');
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
  const flag = options.flag ?? true;
  const lookup = {
    getCredentialProvider: () => undefined,
    decryptCredentialSecret: (): never => { throw new Error('a native run resolves no API key'); }
  };
  const connections = new RuntimeAccountConnectionStore(store.database, lookup);
  const broker = new CredentialBroker({
    connections, credentials: lookup, nativeHomeRoot: homeRoot,
    flags: RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { codex: flag, 'claude-code': options.claudeCode === true } })
  });
  const ensureEgress = vi.fn(async () => {
    options.onEgress?.();
    if (options.egressFails) {
      throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', 'the native-login provider egress profile is unavailable: the egress network is internal', 503, false);
    }
  });
  const nativeLogin = nativeLoginPort(RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { codex: flag, 'claude-code': options.claudeCode === true } }), broker, ensureEgress);
  const sessions = new DurableSessionStore({ stateDir: undefined, enabled: false });
  const runtimes = new AgentRuntimeRegistry([
    piCodingAdapter({ sessionPersistenceEnabled: false }),
    piDurableAdapter(sessions, { durableRuntimeEnabled: false }),
    ...managedCliAdapters({
      enabled: { codex: true, 'claude-code': options.claudeCode === true },
      readVersion: async (entry) => (entry.id === 'claude-code' ? '2.1.348 (Claude Code)' : 'codex-cli 0.178.0')
    })
  ], 'pi-coding');
  const repository = new AgentStateRepository(store.database, config.limits);
  const launcher = new FakeLauncher();
  const gateway = new FakeGateway();
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway: gateway as unknown as AgentGatewayControl, spendLedger: new ModelSpendLedger(store.database),
    toolExecutor: vi.fn(async () => ({ ok: true as const, message: 'read', data: {}, truncated: false })),
    runtimes, durableSessions: sessions,
    ...(options.port === false ? {} : { nativeLogin })
  });
  managers.push(manager);
  const connect = (owner: string, active = true) => {
    const connection = connections.connect(owner, {
      provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'ChatGPT plan'
    });
    return active ? connections.recordCheck(owner, connection.connectionId, 'active', true) : connection;
  };
  const connectFor = (provider: 'openai' | 'anthropic', runtimeKind: 'codex' | 'claude-code') => {
    const connection = connections.connect(ownerId, {
      provider, runtimeKinds: [runtimeKind], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Plan'
    });
    return connections.recordCheck(ownerId, connection.connectionId, 'active', true);
  };
  const spawn = async (overrides: Record<string, unknown>) => await manager.dispatch(ownerId, record, 'agent_spawn', {
    workspaceId: record.id, prompt: 'inspect the repository', idempotencyKey: 'spawn-key', profileId: 'default',
    proxyOperations: ['files_read'], ttlSeconds: 60, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, runtime: 'codex', ...overrides
  });
  const nothingStarted = () => {
    expect(launcher.launches).toHaveLength(0);
    expect(gateway.issued).toHaveLength(0);
    expect(repository.findByIdempotency(ownerId, record.id, 'spawn-key')).toBeUndefined();
  };
  const running = async (): Promise<string> => {
    await vi.waitFor(() => expect(launcher.launches).toHaveLength(1));
    const response = await manager.dispatch(ownerId, record, 'agent_status', { workspaceId: record.id, idempotencyKey: 'spawn-key' });
    return (response.data as { agentId: string }).agentId;
  };
  return { store, ownerId, record, manager, launcher, gateway, repository, connect, connectFor, spawn, nothingStarted, running, ensureEgress, homeRoot, broker };
}

describe('agent_spawn with a native subscription login', () => {
  it('is refused while the owner has not enabled native login, before any connection lookup', async () => {
    const off = setup({ flag: false });
    const connection = off.connect(off.ownerId);
    await expect(off.spawn({ accountConnectionId: connection.connectionId })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(off.ensureEgress).not.toHaveBeenCalled();
    off.nothingStarted();
    // The shipped default wires no native login at all, with the same refusal.
    const unwired = setup({ port: false });
    const other = unwired.connect(unwired.ownerId);
    await expect(unwired.spawn({ accountConnectionId: other.connectionId })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    unwired.nothingStarted();
  });

  it('refuses another principal\'s connection as not found before any home, container or lease exists', async () => {
    const context = setup();
    const foreign = context.connect(context.store.resolvePrincipal({ kind: 'owner', ownerId: 'someone-else' }));
    await expect(context.spawn({ accountConnectionId: foreign.connectionId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(context.ensureEgress).not.toHaveBeenCalled();
    context.nothingStarted();
    expect(() => readdirSync(context.homeRoot)).toThrow();
  });

  it('refuses a connection that is not signed in and a runtime that is not a managed CLI', async () => {
    const pending = setup();
    const signedOut = pending.connect(pending.ownerId, false);
    await expect(pending.spawn({ accountConnectionId: signedOut.connectionId })).rejects.toMatchObject({ code: 'AUTHORIZATION_REQUIRED' });
    pending.nothingStarted();
    const pi = setup();
    const connection = pi.connect(pi.ownerId);
    await expect(pi.spawn({ runtime: 'pi-coding', accountConnectionId: connection.connectionId })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    pi.nothingStarted();
  });

  it('admits Claude Code on a native login whatever the profile API, since the run never reaches the Model Gateway', async () => {
    const context = setup({ claudeCode: true });
    const claude = context.connectFor('anthropic', 'claude-code');
    // The default test profile speaks chat completions, which API-key mode refuses to Claude Code.
    await context.spawn({ runtime: 'claude-code', accountConnectionId: claude.connectionId });
    await context.running();
    expect(context.launcher.launches[0]!.nativeLogin?.runtime).toBe('claude-code');
  });

  it('fails closed when the provider egress profile cannot be attested', async () => {
    const context = setup({ egressFails: true });
    const connection = context.connect(context.ownerId);
    await expect(context.spawn({ accountConnectionId: connection.connectionId })).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    context.nothingStarted();
  });

  it('hands only that connection\'s home to the agent launch and records the run without a secret or path', async () => {
    const context = setup();
    const connection = context.connect(context.ownerId);
    await context.spawn({ accountConnectionId: connection.connectionId });
    const agentId = await context.running();
    const spec = context.launcher.launches[0]!;
    expect(spec.nativeLogin?.runtime).toBe('codex');
    expect(spec.nativeLogin?.homePath.startsWith(context.homeRoot)).toBe(true);
    expect(spec.nativeLogin?.homePath.endsWith(join(connection.connectionId, 'codex'))).toBe(true);
    // Attested at spawn, before the reservation, and again at launch, before the container.
    expect(context.ensureEgress).toHaveBeenCalledTimes(2);
    expect(context.repository.findRunRecord(context.ownerId, context.record.id, agentId, 1)).toEqual({
      runtime: 'codex', cliVersion: '0.178.0', adapterRevision: 1, credentialMode: 'native-subscription', connectionRef: connection.connectionId
    });
    const stored = JSON.stringify(context.store.database.prepare('SELECT record_json FROM agent_run_records').all());
    expect(stored).not.toContain(context.homeRoot);
    for (const operation of ['agent_status', 'agent_logs'] as const) {
      const response = await context.manager.dispatch(context.ownerId, context.record, operation, { workspaceId: context.record.id, agentId });
      expect(JSON.stringify(response)).not.toContain(context.homeRoot);
    }
  });

  it('stops at launch, before any lease or container, when the connection is revoked after the spawn was accepted', async () => {
    let revoke: (() => void) | undefined;
    const context = setup({ onEgress: () => { const run = revoke; revoke = undefined; run?.(); } });
    const connection = context.connect(context.ownerId);
    const connections = new RuntimeAccountConnectionStore(context.store.database, { getCredentialProvider: () => undefined });
    revoke = () => { connections.revoke(context.ownerId, connection.connectionId, connection.grantRevision); };
    await context.spawn({ accountConnectionId: connection.connectionId });
    await vi.waitFor(async () => {
      const response = await context.manager.dispatch(context.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, idempotencyKey: 'spawn-key' });
      expect(response.data).toMatchObject({ status: 'FAILED' });
    });
    expect(context.launcher.launches).toHaveLength(0);
    expect(context.gateway.issued).toHaveLength(0);
  });

  it('cancels and cleans up a running agent when its connection is revoked, and records why', async () => {
    const context = setup();
    const connection = context.connect(context.ownerId);
    const other = context.connect(context.ownerId);
    await context.spawn({ accountConnectionId: connection.connectionId });
    const agentId = await context.running();
    // Revoking an unrelated connection leaves the agent running.
    context.broker.revoke(context.ownerId, other.connectionId, other.grantRevision);
    let status = await context.manager.dispatch(context.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId });
    expect(status.data).toMatchObject({ status: 'RUNNING' });
    context.broker.revoke(context.ownerId, connection.connectionId, connection.grantRevision);
    await vi.waitFor(async () => {
      status = await context.manager.dispatch(context.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId });
      expect(status.data).toMatchObject({ status: 'CANCELLED' });
    });
    expect(JSON.stringify(status.data)).toContain(NATIVE_LOGIN_REVOKED_REASON);
    expect(context.launcher.cleanups).toContain(context.launcher.launches[0]!.containerName);
  });

  it('records an API-key codex run with no connection and no mount', async () => {
    const context = setup();
    await context.spawn({});
    const agentId = await context.running();
    expect(context.launcher.launches[0]!.nativeLogin).toBeUndefined();
    expect(context.ensureEgress).not.toHaveBeenCalled();
    expect(context.repository.findRunRecord(context.ownerId, context.record.id, agentId, 1)).toEqual({
      runtime: 'codex', cliVersion: '0.178.0', adapterRevision: 1, credentialMode: 'api-key', connectionRef: null
    });
  });
});
