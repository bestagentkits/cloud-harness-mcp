import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MetadataRunnerRequest, RunnerAgentsConfig, RunnerConfig } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../src/artifact-store.js';
import { DashboardControlService } from '../src/dashboard-control-service.js';
import { MetadataStore } from '../src/metadata-store.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { runtimeAccountConnectionsWiring } from '../src/native-login.js';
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

function setup(bind = true) {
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
    image: 'agent:test', runtimeAccountGrantsEnabled: true, codexNativeLoginEnabled: false, claudeCodeNativeLoginEnabled: false, nativeLoginHomeRoot: join(root, 'homes')
  } as RunnerAgentsConfig;
  const connections = runtimeAccountConnectionsWiring(agents, principals.database, models, {
    audit: { record: (_database, _principalId, action, subjectId) => { audit.push({ action, subjectId }); } }
  });
  if (bind) {
    const service = runtimeAccountServiceWiring(agents, connections, models, undefined, 'instance');
    cleanups.push(async () => await service.close());
    controls.useRuntimeAccounts(service);
  }
  const call = async (principal: typeof owner, operation: MetadataRunnerRequest['operation'], input: Record<string, unknown> = {}) =>
    (await controls.execute({ version: 2, principal, operation, input } as MetadataRunnerRequest)).data as Record<string, unknown>;
  const ownerId = principals.resolvePrincipal(owner);
  const credentialId = models.createCredential(ownerId, { provider: 'openai', label: 'Key', apiKey: API_KEY }).id;
  return { controls, call, credentialId, connections, audit, ownerId, models };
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

  it('is UNAVAILABLE when the runner has no runtime accounts', async () => {
    const { controls, call } = setup(false);
    await expect(call(owner, 'runtime_account_list')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const mcp = await controls.executeModelTool(owner, 'runtime_account_list', {}).catch((error: unknown) => error);
    expect(JSON.stringify(mcp)).toContain('UNAVAILABLE');
  });
});
