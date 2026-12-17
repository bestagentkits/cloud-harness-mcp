import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { AgentListDataSchema, AgentStatusDataSchema, ModelProfileIdSchema, RunnerAgentsConfigSchema, RuntimeAccountFlagsSchema } from '@cloud-harness/contracts';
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
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { ModelSpendLedger } from '../src/model-spend-ledger.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import { RuntimeAccountAdmission } from '../src/runtime-account-admission.js';
import { SecretKeyring } from '../src/secret-keyring.js';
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

interface SetupOptions {
  capacity?: number;
  admission?: { enabled: boolean };
  // Runs inside the reservation transaction, just before the commit.
  beforeCommit?: (connections: RuntimeAccountConnectionStore, ownerId: string) => void;
  // Runs after evaluation returned and before the reservation transaction opens.
  afterAdmit?: (connections: RuntimeAccountConnectionStore, ownerId: string) => void;
}

function setup(options: SetupOptions = {}) {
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
  const models = new ModelProfileStateRepository(store.database, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
  const flags = RuntimeAccountFlagsSchema.parse({ accountAdmission: true, nativeSubscriptionAuth: { codex: true } });
  const connections = new RuntimeAccountConnectionStore(store.database, models);
  const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot: join(directory, 'homes'), flags });
  const ensureEgress = vi.fn(async () => {});
  const nativeLogin = nativeLoginPort(flags, broker, ensureEgress);
  const capacity = options.capacity;
  const admission = new RuntimeAccountAdmission({
    database: store.database, connections, flags, ...(capacity !== undefined ? { capacity: () => capacity } : {})
  });
  const project = { current: PROJECT_A as string | null };
  const readVersion = vi.fn(async () => 'codex-cli 0.178.0');
  const sessions = new DurableSessionStore({ stateDir: undefined, enabled: false });
  const runtimes = new AgentRuntimeRegistry([
    piCodingAdapter({ sessionPersistenceEnabled: false }),
    piDurableAdapter(sessions, { durableRuntimeEnabled: false }),
    ...managedCliAdapters({ enabled: { codex: true, 'claude-code': false }, readVersion })
  ], 'pi-coding');
  const repository = new AgentStateRepository(store.database, config.limits);
  const launcher = new FakeLauncher();
  const gateway = new FakeGateway();
  const manager = new AgentManager(config, store, {
    repository, launcher, gateway: gateway as unknown as AgentGatewayControl, spendLedger: new ModelSpendLedger(store.database),
    toolExecutor: vi.fn(async () => ({ ok: true as const, message: 'read', data: {}, truncated: false })),
    runtimes, durableSessions: sessions, nativeLogin, modelProfiles: models,
    accountAdmission: {
      get admissionEnabled() { return options.admission?.enabled ?? true; },
      admission: {
        admit: (request) => {
          const admitted = admission.admit(request);
          options.afterAdmit?.(connections, ownerId);
          return admitted;
        },
        // The test's interleaving lands after evaluation and every spawn check, just before the commit.
        commit: (admitted, run) => {
          options.beforeCommit?.(connections, ownerId);
          admission.commit(admitted, run);
        },
        assertStillUsable: (principalId, agentId) => { admission.assertStillUsable(principalId, agentId); },
        activeRuns: (principalId, connectionId, scope) => admission.activeRuns(principalId, connectionId, scope)
      },
      projectOfWorkspace: () => project.current,
      onConnectionEnded: (listener) => { broker.onConnectionEnded(listener); },
      admittedConnectionId: (principalId, agentId, generation) => admission.admittedConnectionId(principalId, agentId, generation),
      admittedConnectionIds: (principalId, agentIds) => admission.admittedConnectionIds(principalId, agentIds)
    }
  });
  managers.push(manager);
  const connect = () => {
    const connection = connections.connect(ownerId, {
      provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'ChatGPT plan'
    });
    return connections.recordCheck(ownerId, connection.connectionId, 'active', true);
  };
  // An API-key account and a saved pi-coding profile; `paying` decides whether the profile pays with the account's key.
  const apiKeyAccount = (profileId: string, paying = true, engine: { runtimeKinds: Array<'pi-coding' | 'codex'>; apiMode: 'chat-completions' | 'responses' } = { runtimeKinds: ['pi-coding'], apiMode: 'chat-completions' }) => {
    const credentialId = models.createCredential(ownerId, { label: 'OpenAI', provider: 'openai', apiKey: `sk-${randomBytes(12).toString('hex')}` }).id;
    const profileCredential = paying ? credentialId : models.createCredential(ownerId, { label: 'Other', provider: 'openai', apiKey: 'sk-other-key' }).id;
    models.createProfile(ownerId, {
      profileId: ModelProfileIdSchema.parse(profileId), displayName: profileId, credentialId: profileCredential, model: 'openai/gpt-5',
      apiMode: engine.apiMode, pricing: { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 },
      limits: { maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 }, maxProxyOperations: ['files_read']
    });
    return connections.connect(ownerId, {
      provider: 'openai', runtimeKinds: engine.runtimeKinds, authMode: 'api-key', credentialRef: credentialId, displayLabel: 'Key'
    });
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
  return { readVersion, store, ownerId, record, manager, launcher, gateway, repository, connections, broker, project, connect, apiKeyAccount, spawn, agentFor, statusOf, pinned };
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
    // The status names what the run ran on: version, revision, mode and the opaque account only.
    const status = await context.manager.dispatch(context.ownerId, context.record, 'agent_status', { workspaceId: context.record.id, agentId });
    expect((AgentStatusDataSchema.parse(status.data) as { runRecord?: unknown }).runRecord).toEqual({
      runtime: 'codex', cliVersion: '0.178.0', adapterRevision: expect.any(Number), credentialMode: 'native-subscription', accountConnectionId: connection.connectionId
    });
    expect(JSON.stringify(status.data)).not.toContain(context.ownerId);
    context.broker.revoke(context.ownerId, connection.connectionId, connection.grantRevision);
    await vi.waitFor(async () => expect((await context.statusOf(agentId)).status).toBe('CANCELLED'));
    expect((await context.statusOf(agentId)).text).toContain(NATIVE_LOGIN_REVOKED_REASON);
  });

  it('never continues a native-login run, on its own login or another identity', async () => {
    const context = setup();
    const connection = context.connect();
    const other = context.connect();
    await context.spawn('spawn-native', { accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    const agentId = await context.agentFor('spawn-native');
    // A managed CLI session is not continuable, so an exhausted native run is resumed only by a new
    // spawn the caller makes on a login it names; no continuation can move it to another identity.
    for (const [key, overrides] of [
      ['continue-same', { accountConnectionId: connection.connectionId }],
      ['continue-other', { accountConnectionId: other.connectionId }],
      ['continue-none', {}]
    ] as const) {
      await expect(context.spawn(key, { continueFrom: agentId, ...overrides })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    }
    expect(context.launcher.launches).toHaveLength(1);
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

  it('admits an API-key account that is the profile\'s credential, keeps API-key mode and ends the run on revocation', async () => {
    const context = setup();
    const connection = context.apiKeyAccount('keyed');
    await context.spawn('spawn-key', { runtime: 'pi-coding', profileId: 'keyed', accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    const agentId = await context.agentFor('spawn-key');
    expect(context.launcher.launches[0]!.nativeLogin).toBeUndefined();
    expect(context.pinned()).toEqual([{ agent_id: agentId, connection_id: connection.connectionId, project_id: PROJECT_A, grant_revision: 1 }]);
    // A pi engine writes no managed CLI run record; the attribution lives only in the admission row.
    expect(context.repository.findRunRecord(context.ownerId, context.record.id, agentId, 1)).toBeUndefined();
    expect(JSON.parse((await context.statusOf(agentId)).text)).not.toHaveProperty('runRecord');
    context.broker.revoke(context.ownerId, connection.connectionId, connection.grantRevision);
    await vi.waitFor(async () => expect((await context.statusOf(agentId)).status).toBe('CANCELLED'));
    expect((await context.statusOf(agentId)).text).toContain(ACCOUNT_REVOKED_REASON);
  });

  it('names the admitted API-key account in a managed CLI run\'s status record', async () => {
    const context = setup();
    const connection = context.apiKeyAccount('codex-keyed', true, { runtimeKinds: ['codex'], apiMode: 'responses' });
    await context.spawn('spawn-key', { runtime: 'codex', profileId: 'codex-keyed', accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    const agentId = await context.agentFor('spawn-key');
    expect(context.launcher.launches[0]!.nativeLogin).toBeUndefined();
    const status = AgentStatusDataSchema.parse(JSON.parse((await context.statusOf(agentId)).text)) as { runRecord?: unknown };
    expect(status.runRecord).toEqual({
      runtime: 'codex', cliVersion: '0.178.0', adapterRevision: expect.any(Number), credentialMode: 'api-key', accountConnectionId: connection.connectionId
    });
    // agent_list reads the page's records in one batch and projects exactly what agent_status does.
    const pi = context.apiKeyAccount('pi-keyed');
    await context.spawn('spawn-pi', { runtime: 'pi-coding', profileId: 'pi-keyed', accountConnectionId: pi.connectionId });
    const piId = await context.agentFor('spawn-pi');
    const listed = await context.manager.dispatch(context.ownerId, context.record, 'agent_list', { workspaceId: context.record.id, limit: 50 });
    const agents = AgentListDataSchema.parse(listed.data).agents as Array<{ agentId: string; runRecord?: unknown }>;
    expect(agents.find((agent) => agent.agentId === agentId)?.runRecord).toEqual(status.runRecord);
    expect(agents.find((agent) => agent.agentId === piId)).not.toHaveProperty('runRecord');
  });

  it('refuses an API-key account the profile does not pay with, creating nothing', async () => {
    const context = setup();
    const connection = context.apiKeyAccount('other', false);
    await expect(context.spawn('spawn-key', { runtime: 'pi-coding', profileId: 'other', accountConnectionId: connection.connectionId }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringMatching(/^REQUEST_INVALID: /u) });
    expect(context.repository.findByIdempotency(context.ownerId, context.record.id, 'spawn-key')).toBeUndefined();
    expect(context.pinned()).toEqual([]);
  });

  it('refuses the stale admission when the account is revoked between evaluation and commit, leaving no lease', async () => {
    let interleave = true;
    const context = setup({
      afterAdmit: (connections, ownerId) => {
        if (!interleave) return;
        interleave = false;
        for (const connection of connections.list(ownerId)) connections.revoke(ownerId, connection.connectionId, connection.grantRevision);
      }
    });
    const connection = context.apiKeyAccount('keyed');
    await expect(context.spawn('spawn-key', { runtime: 'pi-coding', profileId: 'keyed', accountConnectionId: connection.connectionId }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/^REVOKED: /u), details: { reason: 'REVOKED' } });
    expect(context.repository.findByIdempotency(context.ownerId, context.record.id, 'spawn-key')).toBeUndefined();
    expect(context.store.database.prepare('SELECT count(*) AS count FROM agents').get()).toEqual({ count: 0 });
    expect(context.gateway.issued).toHaveLength(0);
    expect(context.launcher.launches).toHaveLength(0);
    expect(context.pinned()).toEqual([]);
  });

  it('admits a caller still entitled across a revision bump inside the reservation, pinning the current revision', async () => {
    let interleave = true;
    const context = setup({
      beforeCommit: (connections, ownerId) => {
        if (!interleave) return;
        interleave = false;
        for (const connection of connections.list(ownerId)) {
          connections.reconnect(ownerId, connection.connectionId, connection.grantRevision, { credentialRef: connection.credentialRef });
        }
      }
    });
    const connection = context.apiKeyAccount('keyed');
    await context.spawn('spawn-key', { runtime: 'pi-coding', profileId: 'keyed', accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    expect(context.pinned()).toEqual([expect.objectContaining({ connection_id: connection.connectionId, grant_revision: 2 })]);
  });

  it('still ends runs admitted before the owner turned admission off, and admits nothing new', async () => {
    const state = { enabled: true };
    const context = setup({ admission: state });
    const connection = context.apiKeyAccount('keyed');
    await context.spawn('spawn-key', { runtime: 'pi-coding', profileId: 'keyed', accountConnectionId: connection.connectionId });
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(1));
    const agentId = await context.agentFor('spawn-key');
    state.enabled = false;
    // Off, the spawn takes the native-login-only path again, which has no API-key account.
    await expect(context.spawn('spawn-key-later', { runtime: 'pi-coding', profileId: 'keyed', accountConnectionId: connection.connectionId })).rejects.toThrow();
    expect(context.pinned()).toHaveLength(1);
    context.broker.revoke(context.ownerId, connection.connectionId, connection.grantRevision);
    await vi.waitFor(async () => expect((await context.statusOf(agentId)).status).toBe('CANCELLED'));
    expect((await context.statusOf(agentId)).text).toContain(ACCOUNT_REVOKED_REASON);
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

  it('reports the engines, the installed CLI version against its range and the account switches for the launch dialog', async () => {
    const context = setup();
    const options = await context.manager.launchOptions();
    expect(options.nativeLogin).toEqual({ codex: true, 'claude-code': false });
    expect(options.accountAdmission).toBe(true);
    const byKind = Object.fromEntries(options.runtimes.map((view) => [view.runtime, view]));
    expect(byKind['pi-coding']).toMatchObject({ enabled: true, available: true, unavailableReason: null, cliVersion: null, supportedVersions: null });
    expect(byKind['pi-durable']).toMatchObject({ enabled: false, available: false, unavailableReason: 'disabled' });
    expect(byKind['claude-code']).toMatchObject({ enabled: false, available: false, unavailableReason: 'disabled' });
    expect(byKind.codex).toMatchObject({ enabled: true, available: true, unavailableReason: null, cliVersion: '0.178.0', modelApis: ['openai-responses'] });
    expect(byKind.codex!.supportedVersions).toEqual({ min: expect.any(String), maxExclusive: expect.any(String) });
    expect(byKind.codex!.adapterRevision).toEqual(expect.any(Number));
  });

  it('reuses the launch options for a short TTL, so repeated reads probe the agent image once', async () => {
    const context = setup();
    await context.manager.launchOptions();
    await context.manager.launchOptions();
    expect(context.readVersion).toHaveBeenCalledTimes(1);
  });
});
