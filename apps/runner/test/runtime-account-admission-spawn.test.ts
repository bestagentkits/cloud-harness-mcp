import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { RunnerAgentsConfigSchema, RuntimeAccountFlagsSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_REVOKED_REASON, NATIVE_LOGIN_REVOKED_REASON, AgentManager } from '../src/agent-manager.js';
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
import { RuntimeAccountAdmission } from '../src/runtime-account-admission.js';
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

const PROJECT_A = 'prj_account_owner_project_a_000';
const PROJECT_B = 'prj_account_owner_project_b_000';

function setup(options: { capacity?: number; beforeCommit?: (connections: RuntimeAccountConnectionStore, ownerId: string) => void } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'account-admission-spawn-'));
  directories.push(directory);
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
  const lookup = {
    getCredentialProvider: () => undefined,
    decryptCredentialSecret: (): never => { throw new Error('a native run resolves no API key'); }
  };
  const flags = RuntimeAccountFlagsSchema.parse({ accountAdmission: true, nativeSubscriptionAuth: { codex: true } });
  const connections = new RuntimeAccountConnectionStore(store.database, lookup);
  const broker = new CredentialBroker({ connections, credentials: lookup, nativeHomeRoot: join(directory, 'homes'), flags });
  const ensureEgress = vi.fn(async () => {});
  const nativeLogin = nativeLoginPort(flags, broker, ensureEgress);
  const capacity = options.capacity;
  const admission = new RuntimeAccountAdmission({
    database: store.database, connections, flags, ...(capacity !== undefined ? { capacity: () => capacity } : {})
  });
  const project = { current: PROJECT_A as string | null };
  const sessions = new DurableSessionStore({ stateDir: undefined, enabled: false });
  const runtimes = new AgentRuntimeRegistry([
    piCodingAdapter({ sessionPersistenceEnabled: false }),
    piDurableAdapter(sessions, { durableRuntimeEnabled: false }),
    ...managedCliAdapters({ enabled: { codex: true, 'claude-code': false }, readVersion: async () => 'codex-cli 0.178.0' })
  ], 'pi-coding');
  const repository = new AgentStateRepository(store.database, config.limits);
  const launcher = new FakeLauncher();
  const gateway = new FakeGateway();
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway: gateway as unknown as AgentGatewayControl, spendLedger: new ModelSpendLedger(store.database),
    toolExecutor: vi.fn(async () => ({ ok: true as const, message: 'read', data: {}, truncated: false })),
    runtimes, durableSessions: sessions, nativeLogin,
    accountAdmission: {
      admission: {
        admit: (request) => admission.admit(request),
        // The test's interleaving lands after evaluation and every spawn check, just before the commit.
        commit: (admitted, run) => {
          options.beforeCommit?.(connections, ownerId);
          admission.commit(admitted, run);
        },
        assertStillUsable: (principalId, agentId) => { admission.assertStillUsable(principalId, agentId); },
        activeRuns: (principalId, connectionId, scope) => admission.activeRuns(principalId, connectionId, scope)
      },
      projectOfWorkspace: () => project.current,
      onConnectionEnded: (listener) => { broker.onConnectionEnded(listener); }
    }
  });
  managers.push(manager);
  const connect = () => {
    const connection = connections.connect(ownerId, {
      provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'ChatGPT plan'
    });
    return connections.recordCheck(ownerId, connection.connectionId, 'active', true);
  };
  const spawn = async (key: string, overrides: Record<string, unknown>) => await manager.dispatch(ownerId, record, 'agent_spawn', {
    workspaceId: record.id, prompt: 'inspect the repository', idempotencyKey: key, profileId: 'default',
    proxyOperations: ['files_read'], ttlSeconds: 60, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, runtime: 'codex', ...overrides
  });
  const agentFor = async (key: string): Promise<string> => {
    const response = await manager.dispatch(ownerId, record, 'agent_status', { workspaceId: record.id, idempotencyKey: key });
    return (response.data as { agentId: string }).agentId;
  };
  const statusOf = async (agentId: string): Promise<{ status: string; text: string }> => {
    const response = await manager.dispatch(ownerId, record, 'agent_status', { workspaceId: record.id, agentId });
    return { status: (response.data as { status: string }).status, text: JSON.stringify(response.data) };
  };
  const pinned = () => store.database.prepare('SELECT agent_id, connection_id, project_id, grant_revision FROM agent_account_admissions ORDER BY admitted_at, agent_id').all();
  return { store, ownerId, record, manager, launcher, gateway, repository, connections, broker, project, connect, spawn, agentFor, statusOf, pinned };
}

describe('agent_spawn with runtime account admission on', () => {
  it('admits a native login after the engine, pins its account and project, and ends it on revocation', async () => {
    const context = setup();
    const connection = context.connect();
    await context.spawn('spawn-key', { accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    const agentId = await context.agentFor('spawn-key');
    expect(context.pinned()).toEqual([{ agent_id: agentId, connection_id: connection.connectionId, project_id: PROJECT_A, grant_revision: 1 }]);
    expect(context.launcher.launches[0]!.nativeLogin?.runtime).toBe('codex');
    context.broker.revoke(context.ownerId, connection.connectionId, connection.grantRevision);
    await vi.waitFor(async () => expect((await context.statusOf(agentId)).status).toBe('CANCELLED'));
    expect((await context.statusOf(agentId)).text).toContain(NATIVE_LOGIN_REVOKED_REASON);
  });

  it('ends only the runs admitted in the revoked grant\'s project', async () => {
    const context = setup();
    const connection = context.connect();
    context.project.current = PROJECT_A;
    await context.spawn('spawn-key-a', { accountConnectionId: connection.connectionId });
    context.project.current = PROJECT_B;
    await context.spawn('spawn-key-b', { accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(2));
    const inA = await context.agentFor('spawn-key-a');
    const inB = await context.agentFor('spawn-key-b');
    await context.manager.cancelForConnection(context.ownerId, connection.connectionId, { projectId: PROJECT_A });
    const ended = await context.statusOf(inA);
    expect(ended.status).toBe('CANCELLED');
    expect(ended.text).toContain(ACCOUNT_REVOKED_REASON);
    expect((await context.statusOf(inB)).status).toBe('RUNNING');
  });

  it('passes no project to the listener for a connection revocation', () => {
    const context = setup();
    const seen: Array<[string, { projectId: string } | undefined]> = [];
    context.broker.onConnectionEnded((_principal, connectionId, scope) => { seen.push([connectionId, scope]); });
    const connection = context.connect();
    context.broker.revoke(context.ownerId, connection.connectionId, connection.grantRevision);
    expect(seen).toEqual([[connection.connectionId, undefined]]);
  });

  it('refuses the stale admission when the connection is revoked between evaluation and commit, leaving no lease', async () => {
    let interleave = true;
    const context = setup({
      beforeCommit: (connections, ownerId) => {
        if (!interleave) return;
        interleave = false;
        for (const connection of connections.list(ownerId)) connections.revoke(ownerId, connection.connectionId, connection.grantRevision);
      }
    });
    const connection = context.connect();
    await expect(context.spawn('spawn-key', { accountConnectionId: connection.connectionId }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', details: { reason: 'REVOKED' } });
    expect(context.repository.findByIdempotency(context.ownerId, context.record.id, 'spawn-key')).toBeUndefined();
    expect(context.gateway.issued).toHaveLength(0);
    expect(context.launcher.launches).toHaveLength(0);
    expect(context.pinned()).toEqual([]);
  });

  it('admits exactly one run on a connection with capacity one', async () => {
    const context = setup({ capacity: 1 });
    const connection = context.connect();
    await context.spawn('spawn-key-one', { accountConnectionId: connection.connectionId });
    await expect(context.spawn('spawn-key-two', { accountConnectionId: connection.connectionId }))
      .rejects.toMatchObject({ details: { reason: 'RATE_LIMITED' } });
    expect(context.repository.findByIdempotency(context.ownerId, context.record.id, 'spawn-key-two')).toBeUndefined();
    expect(context.pinned()).toHaveLength(1);
  });

  it('keeps a spawn that names no account exactly as before: nothing is admitted or pinned', async () => {
    const context = setup();
    await context.spawn('spawn-key', {});
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    expect(context.launcher.launches[0]!.nativeLogin).toBeUndefined();
    expect(context.pinned()).toEqual([]);
  });
});
