import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuntimeAccountFlagsSchema, type MetadataRunnerRequest, type RunnerAgentsConfig, type RunnerConfig } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../src/artifact-store.js';
import { DashboardControlService } from '../src/dashboard-control-service.js';
import { MetadataStore } from '../src/metadata-store.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { accountHealthWiring, runtimeAccountConnectionsWiring } from '../src/native-login.js';
import { RuntimeAccountAdmission } from '../src/runtime-account-admission.js';
import { RuntimeAccountHealth } from '../src/runtime-account-health.js';
import { runtimeAccountServiceWiring } from '../src/runtime-account-service.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';
import type { WorkspaceService } from '../src/workspace-service.js';

const API_KEY = 'sk-runtime-account-control-never-return-me';
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch { /* ignore cleanup error */ }
  }
});

const owner = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator-a' };
const other = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator-b' };

function setup(bind = true, trackHealth = false, claudeCodeNativeLogin = false) {
  const root = mkdtempSync(join(tmpdir(), 'runtime-account-control-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, 'state.sqlite');
  const principals = new StateStore(databasePath);
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  const metadata = new MetadataStore(databasePath, keyring);
  cleanups.push(() => { metadata.database.close(); principals.close(); });
  const artifacts = new ArtifactStore(principals.database, {
    root: join(root, 'artifacts'), maxArtifactBytes: 1024, maxPrincipalBytes: 4096, defaultRetentionMs: 60_000, maxRetentionMs: 120_000
  });
  const models = new ModelProfileStateRepository(principals.database, keyring);
  const controls = new DashboardControlService(
    { artifactRetentionSeconds: 60 } as RunnerConfig, principals, metadata, artifacts, {} as WorkspaceService,
    undefined, undefined, models, undefined, keyring
  );
  const audit: Array<{ action: string; subjectId: string }> = [];
  // The runner's wiring: one connection store with the audit sink, shared by the broker and the operator surface.
  const agents = {
    image: 'agent:test', runtimeAccountGrantsEnabled: true, runtimeAccountAdmissionEnabled: trackHealth, codexNativeLoginEnabled: false, claudeCodeNativeLoginEnabled: claudeCodeNativeLogin, nativeLoginHomeRoot: join(root, 'homes')
  } as RunnerAgentsConfig;
  const connections = runtimeAccountConnectionsWiring(agents, principals.database, models, {
    audit: { record: (_database, _principalId, action, subjectId) => { audit.push({ action, subjectId }); } }
  });
  const health = accountHealthWiring(agents, principals.database);
  if (bind) {
    const service = runtimeAccountServiceWiring(agents, connections, models, undefined, 'instance', undefined, health);
    cleanups.push(async () => await service.close());
    controls.useRuntimeAccounts(service);
  }
  const call = async (principal: typeof owner, operation: MetadataRunnerRequest['operation'], input: Record<string, unknown> = {}) =>
    (await controls.execute({ version: 2, principal, operation, input } as MetadataRunnerRequest)).data as Record<string, unknown>;
  const ownerId = principals.resolvePrincipal(owner);
  const credentialId = models.createCredential(ownerId, { provider: 'openai', label: 'Key', apiKey: API_KEY }).id;
  return { controls, call, credentialId, connections, audit, ownerId, models, health, principals };
}

describe('runtime accounts through the control service', () => {
  it('runs every account operation owner-scoped, without a key, and lists over MCP', async () => {
    const { controls, call, credentialId } = setup();
    const created = (await call(owner, 'runtime_account_create', { authMode: 'api-key', credentialId, runtimeKinds: ['codex'], displayLabel: 'Work' })).account as { connectionId: string; grantRevision: number };
    const listed = await call(owner, 'runtime_account_list');
    expect(listed).toMatchObject({ accounts: [{ connectionId: created.connectionId, credentialId }], signIns: [] });
    expect(JSON.stringify(listed)).not.toContain(API_KEY);

    const mcp = await controls.executeModelTool(owner, 'runtime_account_list', {});
    expect(mcp.ok).toBe(true);
    expect(JSON.stringify(mcp)).not.toContain(API_KEY);
    expect((mcp.data as { accounts: unknown[] }).accounts).toHaveLength(1);
    expect(((await controls.executeModelTool(other, 'runtime_account_list', {})).data as { accounts: unknown[] }).accounts).toHaveLength(0);

    await expect(call(other, 'runtime_account_revoke', { connectionId: created.connectionId, expectedGrantRevision: created.grantRevision }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(other, 'runtime_account_delete', { connectionId: created.connectionId, expectedGrantRevision: created.grantRevision }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(call(owner, 'runtime_account_signin_start', { connectionId: created.connectionId }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await call(owner, 'runtime_account_delete', { connectionId: created.connectionId, expectedGrantRevision: created.grantRevision });
    expect(((await call(owner, 'runtime_account_list')).accounts as unknown[])).toHaveLength(0);
  });

  it('audits a Dashboard revoke and delete of an organization account through the shared store', async () => {
    const { call, connections, audit, ownerId, models } = setup();
    const orgKey = models.createCredential(ownerId, { provider: 'anthropic', label: 'Org', apiKey: API_KEY }).id;
    const org = connections.connect(ownerId, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'organization', credentialRef: orgKey, displayLabel: 'Org',
      ownership: { kind: 'organization', organizationId: 'org-1' }
    });
    const revoked = (await call(owner, 'runtime_account_revoke', { connectionId: org.connectionId, expectedGrantRevision: org.grantRevision })).account as { grantRevision: number };
    await call(owner, 'runtime_account_delete', { connectionId: org.connectionId, expectedGrantRevision: revoked.grantRevision });
    expect(audit.map((event) => event.action)).toEqual([
      'runtime_account.organization_created', 'runtime_account.organization_revoked', 'runtime_account.organization_deleted'
    ]);
    expect(audit.every((event) => event.subjectId === org.connectionId)).toBe(true);
    expect(connections.pendingAuditCount()).toBe(0);
  });

  it('reports health as untracked, and creates no health table, while admission is off', async () => {
    const { call, credentialId, principals } = setup();
    await call(owner, 'runtime_account_create', { authMode: 'api-key', credentialId, runtimeKinds: ['codex'], displayLabel: 'Work' });
    expect((await call(owner, 'runtime_account_list')).health).toEqual({ tracking: false, accounts: [] });
    const tables = principals.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runtime_account_%'").all() as Array<{ name: string }>;
    expect(tables.map((table) => table.name)).not.toEqual(expect.arrayContaining(['runtime_account_health']));
    expect(tables.map((table) => table.name)).not.toEqual(expect.arrayContaining(['runtime_account_quota']));
  });

  it('projects cooldown, the caller\'s own circuit and quota windows with the admission standing', async () => {
    const { controls, call, credentialId, health, ownerId } = setup(true, true);
    expect(health).toBeDefined();
    const created = (await call(owner, 'runtime_account_create', { authMode: 'api-key', credentialId, runtimeKinds: ['codex'], displayLabel: 'Work' })).account as { connectionId: string };
    const connection = { connectionId: created.connectionId, provider: 'openai' as const };
    type Health = { tracking: boolean; accounts: Array<Record<string, unknown> & { quota: Array<Record<string, unknown>> }> };
    const read = async (principal = owner) => (await call(principal, 'runtime_account_list')).health as Health;

    // Nothing known yet: admittable but labelled quota-unknown, never healthy-by-default numbers.
    expect((await read()).accounts).toEqual([{
      connectionId: created.connectionId, standing: 'QUOTA_UNKNOWN', cooldownUntil: null, circuit: { state: 'closed', failures: 0, openUntil: null }, quota: []
    }]);

    const now = Date.now();
    health!.recordObservation({
      connectionId: created.connectionId, scope: 'account', model: null, windowType: 'rolling', windowSeconds: 18_000, used: 40, remaining: 60,
      unit: 'percent', resetAt: now + 3_600_000, source: 'response-headers', observedAt: now - 1_000, freshness: 'fresh', confidence: 'high'
    });
    const fresh = await read();
    expect(fresh.accounts[0]).toMatchObject({ standing: null, quota: [{ windowSeconds: 18_000, remaining: 60, freshness: 'fresh', exhausted: false }] });
    expect(Object.keys(fresh.accounts[0]!.quota[0]!)).not.toContain('connectionId');

    health!.recordTurn(connection, ownerId, { outcome: 'error', errorClass: 'rate_limit' }, 'agent_1:1');
    expect((await read()).accounts[0]).toMatchObject({ standing: 'RATE_LIMITED', cooldownUntil: expect.any(Number) });

    for (const run of ['agent_1:1', 'agent_2:1', 'agent_3:1']) {
      health!.recordTurn(connection, ownerId, { outcome: 'error', errorClass: undefined, upstreamStatus: 503 }, run);
    }
    const open = await read();
    expect(open.accounts[0]).toMatchObject({ standing: 'PROVIDER_UNAVAILABLE', circuit: { state: 'open', failures: 3, openUntil: expect.any(Number) } });
    // The breaker's key and the run that last failed never leave the runner.
    expect(JSON.stringify(open)).not.toContain('agent_3');
    expect(JSON.stringify(open)).not.toContain(ownerId);

    // Another principal sees none of this owner's accounts or circuits.
    expect(await read(other)).toEqual({ tracking: true, accounts: [] });
    const mcp = await controls.executeModelTool(owner, 'runtime_account_list', {});
    expect((mcp.data as { health: Health }).health.accounts[0]).toMatchObject({ standing: 'PROVIDER_UNAVAILABLE' });
  });

  it('shows exhausted native-login evidence as QUOTA_EXHAUSTED with an unknown reset', async () => {
    const { call, health, connections, ownerId } = setup(true, true, true);
    const native = connections.connect(ownerId, { provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Max' });
    connections.recordCheck(ownerId, native.connectionId, 'active', true);
    health!.recordTurn({ ...native }, ownerId, { outcome: 'error', errorClass: 'quota_exhausted' }, 'agent_9:1');
    const listed = (await call(owner, 'runtime_account_list')).health as { accounts: Array<Record<string, unknown>> };
    expect(listed.accounts[0]).toMatchObject({
      standing: 'QUOTA_EXHAUSTED',
      quota: [{ source: 'cli-status', remaining: 0, resetAt: null, exhausted: true, windowType: 'unknown' }]
    });
  });

  it('lists the same standing the admission route preview decides, over every stored window', () => {
    const { connections, models, principals, ownerId, credentialId } = setup(false);
    const agents = { image: 'agent:test', runtimeAccountGrantsEnabled: false, runtimeAccountAdmissionEnabled: true, codexNativeLoginEnabled: false, claudeCodeNativeLoginEnabled: false, nativeLoginHomeRoot: join(tmpdir(), 'unused-homes') } as RunnerAgentsConfig;
    // A larger per-account cap than the display shows, so the trim is exercised.
    const health = new RuntimeAccountHealth({ database: principals.database, policy: { maxQuotaRowsPerConnection: 40 } });
    const service = runtimeAccountServiceWiring(agents, connections, models, undefined, 'instance', undefined, health);
    const admission = new RuntimeAccountAdmission({
      database: principals.database, connections, flags: RuntimeAccountFlagsSchema.parse({ accountAdmission: true }),
      health: (connection, principalId) => health.reason(connection, principalId),
      quota: (connectionId, model) => health.quota(connectionId, model)
    });
    const make = () => connections.connect(ownerId, { provider: 'openai', runtimeKinds: ['codex'], authMode: 'api-key', credentialRef: credentialId, displayLabel: 'Key' });
    const standingOf = (connectionId: string) => service.list(ownerId).health.accounts.find((entry) => entry.connectionId === connectionId)!;
    const previewOf = (connectionId: string, profileCredentialId: string | null) => {
      const preview = admission.preview({ principalId: ownerId, runtimeKind: 'codex', target: { kind: 'connection', connectionId }, projectId: null, profileCredentialId, profileModel: null });
      return preview.reason?.code ?? (preview.candidates[0]?.quotaUnknown ? 'QUOTA_UNKNOWN' : null);
    };
    const now = Date.now();
    const window = (connectionId: string, seconds: number, remaining: number, observedAt: number) => health.recordObservation({
      connectionId, scope: 'account', model: null, windowType: 'rolling', windowSeconds: seconds, used: null, remaining, unit: 'requests',
      resetAt: now + 3_600_000, source: 'response-headers', observedAt, freshness: 'fresh', confidence: 'high'
    });

    const same = (connectionId: string, profileCredentialId: string | null, expected: string | null) => {
      expect(standingOf(connectionId).standing).toBe(expected);
      expect(previewOf(connectionId, profileCredentialId)).toBe(expected);
    };

    const unknown = make();
    same(unknown.connectionId, credentialId, 'QUOTA_UNKNOWN');
    const healthy = make();
    window(healthy.connectionId, 60, 5, now - 1_000);
    same(healthy.connectionId, credentialId, null);
    // Twenty windows; the exhausted one is the oldest, so a newest-first trim to 16 would hide it.
    const exhausted = make();
    window(exhausted.connectionId, 60, 0, now - 60_000);
    for (let index = 1; index < 20; index += 1) window(exhausted.connectionId, 60 + index, 9, now - 1_000 + index);
    same(exhausted.connectionId, credentialId, 'QUOTA_EXHAUSTED');
    const listed = standingOf(exhausted.connectionId);
    expect(listed.quota).toHaveLength(16);
    expect(listed.quota[0]).toMatchObject({ remaining: 0, exhausted: true });
    const cooling = make();
    health.recordTurn(cooling, ownerId, { outcome: 'error', errorClass: 'rate_limit' }, 'agent_c:1');
    same(cooling.connectionId, credentialId, 'RATE_LIMITED');
    const signedOut = connections.connect(ownerId, { provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Plan' });
    // Native login is off for codex here, which provider eligibility refuses before the status.
    same(signedOut.connectionId, null, 'PROVIDER_UNAVAILABLE');
    // The circuit is per principal and provider: once open, it refuses every openai account of this principal.
    for (const run of ['agent_x:1', 'agent_y:1', 'agent_z:1']) health.recordTurn(unknown, ownerId, { outcome: 'error', errorClass: undefined, upstreamStatus: 502 }, run);
    same(unknown.connectionId, credentialId, 'PROVIDER_UNAVAILABLE');
    same(healthy.connectionId, credentialId, 'PROVIDER_UNAVAILABLE');
  });

  it('is UNAVAILABLE when the runner has no runtime accounts', async () => {
    const { controls, call } = setup(false);
    await expect(call(owner, 'runtime_account_list')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const mcp = await controls.executeModelTool(owner, 'runtime_account_list', {}).catch((error: unknown) => error);
    expect(JSON.stringify(mcp)).toContain('UNAVAILABLE');
  });
});
