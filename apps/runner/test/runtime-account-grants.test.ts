import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { AccountConnectionSchema, RuntimeAccountFlagsSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialBroker } from '../src/credential-broker.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import { RuntimeAccountPoolStore, type RuntimeAccountPoolInput } from '../src/runtime-account-pool-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';

const ORG_KEY = 'sk-ant-organization-key-never-log-me';
const PROJECT_A = 'prj_administrator_project_a_000';
const PROJECT_B = 'prj_administrator_project_b_000';
const MEMBER_PROJECT = 'prj_member_owned_project_00000';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup(); } catch { /* ignore cleanup error */ }
  }
});

function setup(options: { grants?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-grants-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new StateStore(join(directory, 'state.sqlite'));
  cleanups.push(() => store.close());
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  const models = new ModelProfileStateRepository(store.database, keyring);
  const admin = store.resolvePrincipal({ kind: 'owner', ownerId: 'admin' });
  const member = store.resolvePrincipal({ kind: 'owner', ownerId: 'member' });
  const stranger = store.resolvePrincipal({ kind: 'owner', ownerId: 'stranger' });
  const audit: Array<{ principalId: string; action: string; subjectId: string; generation: number; details: Record<string, string | number> }> = [];
  const auditControl = { fail: false };
  const logged: Array<Record<string, string | number>> = [];
  // The administrator's own projects; the member owns another one.
  const ownedProjects = new Map<string, string>([[PROJECT_A, admin], [PROJECT_B, admin], [MEMBER_PROJECT, member]]);
  const makeStore = (grantsEnabled: boolean) => new RuntimeAccountConnectionStore(store.database, models, {
    grantsEnabled,
    audit: {
      record: (database, principalId, action, subjectId, generation, details) => {
        if (auditControl.fail) throw new Error(`audit table is unavailable for ${ORG_KEY}`);
        expect(database).toBe(store.database);
        expect(database.isTransaction).toBe(true);
        audit.push({ principalId, action, subjectId, generation, details });
      }
    },
    projects: { isActiveProject: (principalId, projectId) => ownedProjects.get(projectId) === principalId },
    log: (entry) => { logged.push(entry); }
  });
  const connections = makeStore(options.grants ?? true);
  const makeBroker = (connectionStore: RuntimeAccountConnectionStore, grants: boolean) => new CredentialBroker({
    connections: connectionStore, credentials: models, nativeHomeRoot: join(directory, 'homes'), flags: RuntimeAccountFlagsSchema.parse({ accountGrants: grants })
  });
  const broker = makeBroker(connections, options.grants ?? true);
  const ended: Array<[string, string]> = [];
  broker.onConnectionEnded((principalId, connectionId) => { ended.push([principalId, connectionId]); });
  const pools = new RuntimeAccountPoolStore(store.database, connections);
  return { store, models, admin, member, stranger, connections, broker, audit, auditControl, logged, ended, pools, makeStore, makeBroker };
}

type Context = ReturnType<typeof setup>;

function connectOrganization(context: Context, scope: { projectId?: string } = {}) {
  const credential = context.models.createCredential(context.admin, { label: 'Org key', provider: 'anthropic', apiKey: ORG_KEY });
  return context.connections.connect(context.admin, {
    provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'organization', credentialRef: credential.id, displayLabel: 'Org',
    ownership: { kind: 'organization', organizationId: 'org-1', ...scope }
  });
}

function captureError(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected an error');
}

function notFoundShape(error: Error) {
  return { code: (error as { code?: string }).code, message: error.message };
}

describe('runtime account grants', () => {
  it('lets a granted member use an organization connection in the granted project only, decrypted as the administrator', () => {
    const context = setup();
    const connection = connectOrganization(context);
    const granted = context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    expect(granted.grantRevision).toBe(2);

    const resolved = context.broker.resolveGatewayCredential(context.member, connection.connectionId, 'claude-code', { projectId: PROJECT_A });
    expect(resolved).toMatchObject({ connectionId: connection.connectionId, grantRevision: 2, provider: 'anthropic' });
    expect(resolved.secret.reveal()).toBe(ORG_KEY);
    expect(JSON.stringify(resolved)).not.toContain(ORG_KEY);
    expect(inspect(resolved)).not.toContain(ORG_KEY);
    expect(context.connections.listGrants(context.admin, connection.connectionId))
      .toEqual([expect.objectContaining({ granteePrincipalId: context.member, projectId: PROJECT_A })]);
  });

  it('reads an ungranted, cross-project or cross-owner use exactly like a missing connection', () => {
    const context = setup();
    const connection = connectOrganization(context);
    context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    const missing = notFoundShape(captureError(() => context.broker.resolveGatewayCredential(
      context.member, 'acct_no_such_connection_0000000', 'claude-code', { projectId: PROJECT_A })));
    expect(missing.code).toBe('NOT_FOUND');

    const refusals = [
      () => context.broker.resolveGatewayCredential(context.stranger, connection.connectionId, 'claude-code', { projectId: PROJECT_A }),
      () => context.broker.resolveGatewayCredential(context.member, connection.connectionId, 'claude-code', { projectId: PROJECT_B }),
      () => context.broker.resolveGatewayCredential(context.member, connection.connectionId, 'claude-code'),
      // Grantees never administer: every owner-only operation also reads as missing.
      () => context.connections.listGrants(context.member, connection.connectionId),
      () => context.broker.grant(context.member, connection.connectionId, 99, { granteePrincipalId: context.stranger, projectId: PROJECT_A }),
      () => context.broker.revokeGrant(context.member, connection.connectionId, 99, { granteePrincipalId: context.member, projectId: PROJECT_A }),
      () => context.broker.revoke(context.member, connection.connectionId, 99),
      () => context.broker.delete(context.member, connection.connectionId, 99)
    ];
    for (const refusal of refusals) {
      expect(notFoundShape(captureError(refusal))).toEqual(missing);
    }
  });

  it('refuses a preflight by a grantee as NOT_FOUND', async () => {
    const context = setup();
    const connection = connectOrganization(context);
    context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    await expect(context.broker.preflight(context.member, connection.connectionId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('never grants a personal or native-subscription connection', () => {
    const context = setup();
    const credential = context.models.createCredential(context.admin, { label: 'Mine', provider: 'anthropic', apiKey: ORG_KEY });
    const personal = context.connections.connect(context.admin, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credential.id, displayLabel: 'Mine'
    });
    const native = context.connections.connect(context.admin, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Login'
    });
    for (const connection of [personal, native]) {
      expect(captureError(() => context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A })))
        .toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(context.connections.granteesOf(personal.connectionId)).toEqual([]);
  });

  it('keeps a project-scoped organization connection inside its project', () => {
    const context = setup();
    const connection = connectOrganization(context, { projectId: PROJECT_A });
    expect(captureError(() => context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_B })))
      .toMatchObject({ code: 'INVALID_INPUT' });
    // A grant row planted outside the scope still resolves to nothing.
    context.store.database.prepare('INSERT INTO runtime_account_grants (connection_id, grantee_principal_id, project_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)')
      .run(connection.connectionId, context.member, PROJECT_B, context.admin, 1);
    expect(captureError(() => context.broker.resolveGatewayCredential(context.member, connection.connectionId, 'claude-code', { projectId: PROJECT_B })))
      .toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses invalid grant input and a self-grant', () => {
    const context = setup();
    const connection = connectOrganization(context);
    for (const input of [
      { granteePrincipalId: '', projectId: PROJECT_A },
      { granteePrincipalId: context.member, projectId: ' padded ' },
      { granteePrincipalId: context.member, projectId: 'line\nbreak' },
      { granteePrincipalId: context.admin, projectId: PROJECT_A }
    ]) {
      expect(captureError(() => context.broker.grant(context.admin, connection.connectionId, 1, input))).toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(context.connections.get(context.admin, connection.connectionId).grantRevision).toBe(1);
  });

  it('revoking a grant bumps the revision, denies the next use and ends that member\'s running agents', () => {
    const context = setup();
    const connection = connectOrganization(context);
    context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    expect(captureError(() => context.broker.revokeGrant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A })))
      .toMatchObject({ code: 'CONFLICT' });

    const revoked = context.broker.revokeGrant(context.admin, connection.connectionId, 2, { granteePrincipalId: context.member, projectId: PROJECT_A });
    expect(revoked.grantRevision).toBe(3);
    expect(context.ended).toEqual([[context.member, connection.connectionId]]);
    expect(captureError(() => context.broker.resolveGatewayCredential(context.member, connection.connectionId, 'claude-code', { projectId: PROJECT_A })))
      .toMatchObject({ code: 'NOT_FOUND' });
    expect(captureError(() => context.broker.revokeGrant(context.admin, connection.connectionId, 3, { granteePrincipalId: context.member, projectId: PROJECT_A })))
      .toMatchObject({ code: 'NOT_FOUND' });
  });

  it('removing a member drops every grant they hold and ends their agents on each connection', () => {
    const context = setup();
    const first = connectOrganization(context);
    const second = connectOrganization(context);
    context.broker.grant(context.admin, first.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.grant(context.admin, first.connectionId, 2, { granteePrincipalId: context.member, projectId: PROJECT_B });
    context.broker.grant(context.admin, second.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.grant(context.admin, second.connectionId, 2, { granteePrincipalId: context.stranger, projectId: PROJECT_A });

    const affected = context.broker.removeMember(context.admin, context.member);
    expect(affected.map((item) => [item.connectionId, item.grantRevision]).sort())
      .toEqual([[first.connectionId, 4], [second.connectionId, 4]].sort());
    expect(context.ended.sort()).toEqual([[context.member, first.connectionId], [context.member, second.connectionId]].sort());
    for (const projectId of [PROJECT_A, PROJECT_B]) {
      expect(captureError(() => context.broker.resolveGatewayCredential(context.member, first.connectionId, 'claude-code', { projectId })))
        .toMatchObject({ code: 'NOT_FOUND' });
    }
    // Another member's grant is untouched.
    expect(context.broker.resolveGatewayCredential(context.stranger, second.connectionId, 'claude-code', { projectId: PROJECT_A }).connectionId)
      .toBe(second.connectionId);
    expect(context.broker.removeMember(context.admin, context.member)).toEqual([]);
  });

  it('revoking or deleting the connection ends the agents of the administrator and of every grantee', () => {
    const context = setup();
    const revokedConnection = connectOrganization(context);
    context.broker.grant(context.admin, revokedConnection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.revoke(context.admin, revokedConnection.connectionId, 2);
    expect(context.ended).toEqual([[context.admin, revokedConnection.connectionId], [context.member, revokedConnection.connectionId]]);
    expect(captureError(() => context.broker.resolveGatewayCredential(context.member, revokedConnection.connectionId, 'claude-code', { projectId: PROJECT_A })))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(captureError(() => context.broker.grant(context.admin, revokedConnection.connectionId, 3, { granteePrincipalId: context.stranger, projectId: PROJECT_A })))
      .toMatchObject({ code: 'INVALID_INPUT' });

    context.ended.length = 0;
    const deletedConnection = connectOrganization(context);
    context.broker.grant(context.admin, deletedConnection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.delete(context.admin, deletedConnection.connectionId, 2);
    expect(context.ended).toEqual([[context.admin, deletedConnection.connectionId], [context.member, deletedConnection.connectionId]]);
    expect(context.connections.granteesOf(deletedConnection.connectionId)).toEqual([]);
  });

  it('records grant changes in the audit trail without any secret', () => {
    const context = setup();
    const connection = connectOrganization(context);
    context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.grant(context.admin, connection.connectionId, 2, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.revokeGrant(context.admin, connection.connectionId, 2, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.grant(context.admin, connection.connectionId, 3, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.broker.removeMember(context.admin, context.member);
    expect(context.audit.map((event) => [event.action, event.generation])).toEqual([
      ['runtime_account.organization_created', 1],
      ['runtime_account.grant_created', 2],
      ['runtime_account.grant_revoked', 3],
      ['runtime_account.grant_created', 4],
      ['runtime_account.member_removed', 5]
    ]);
    expect(JSON.stringify(context.audit)).not.toContain(ORG_KEY);
    expect(context.audit.every((event) => event.principalId === context.admin && event.subjectId === connection.connectionId)).toBe(true);
  });

  it('leaves records written with grants readable by the previous release, which ignores organization rows neutrally', () => {
    const context = setup();
    const credential = context.models.createCredential(context.admin, { label: 'Mine', provider: 'anthropic', apiKey: ORG_KEY });
    const personal = context.connections.connect(context.admin, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credential.id, displayLabel: 'Mine'
    });
    const organization = connectOrganization(context);
    context.broker.grant(context.admin, organization.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });

    // The previous release's reader: the same schema, accepting only a personal record of the row's owner.
    const previousRelease = (principalId: string, json: string) => {
      const parsed = AccountConnectionSchema.safeParse(JSON.parse(json));
      if (!parsed.success) return undefined;
      const ownership = parsed.data.ownership;
      return ownership.kind === 'personal' && ownership.principalId === principalId ? parsed.data : undefined;
    };
    const rows = context.store.database.prepare('SELECT connection_id, principal_id, record_json FROM runtime_account_connections ORDER BY connection_id')
      .all() as Array<{ connection_id: string; principal_id: string; record_json: string }>;
    const readable = rows.flatMap((row) => previousRelease(row.principal_id, row.record_json) ? [row.connection_id] : []);
    expect(readable).toEqual([personal.connectionId]);
    // The personal connection keeps working exactly as before.
    expect(context.broker.resolveGatewayCredential(context.admin, personal.connectionId, 'claude-code').secret.reveal()).toBe(ORG_KEY);
    // Re-opening the schema over existing tables is a no-op.
    expect(() => new RuntimeAccountConnectionStore(context.store.database, context.models)).not.toThrow();
    expect(context.connections.granteesOf(organization.connectionId)).toEqual([context.member]);
  });

  it('grants only in a well-formed project of the administrator, reading any other project as missing', () => {
    const context = setup();
    const connection = connectOrganization(context);
    expect(captureError(() => context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: 'project-a' })))
      .toMatchObject({ code: 'INVALID_INPUT' });
    for (const projectId of [MEMBER_PROJECT, 'prj_no_such_project_at_all_0000']) {
      expect(captureError(() => context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId })))
        .toMatchObject({ code: 'NOT_FOUND', message: 'project was not found' });
    }
    expect(context.connections.get(context.admin, connection.connectionId).grantRevision).toBe(1);
    expect(context.connections.listGrants(context.admin, connection.connectionId)).toEqual([]);
  });

  it('rolls an access-widening change back when its audit write fails and logs only identifiers', () => {
    const context = setup();
    const connection = connectOrganization(context);
    const credential = context.models.createCredential(context.admin, { label: 'Next', provider: 'anthropic', apiKey: `${ORG_KEY}-next` });
    context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    context.auditControl.fail = true;
    const refusals = [
      () => context.broker.grant(context.admin, connection.connectionId, 2, { granteePrincipalId: context.stranger, projectId: PROJECT_A }),
      () => context.broker.reconnect(context.admin, connection.connectionId, 2, { credentialRef: credential.id }),
      () => context.connections.connect(context.admin, {
        provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'organization', credentialRef: credential.id, displayLabel: 'Org 2',
        ownership: { kind: 'organization', organizationId: 'org-1' }
      })
    ];
    for (const refusal of refusals) {
      const error = captureError(refusal);
      expect(error).toMatchObject({ code: 'UNAVAILABLE' });
      expect(`${error.message} ${inspect(error)}`).not.toContain(ORG_KEY);
    }
    // Nothing changed: the revision, the credential, the grants and the connection list all stand.
    expect(context.connections.get(context.admin, connection.connectionId)).toMatchObject({ grantRevision: 2, credentialRef: connection.credentialRef });
    expect(context.connections.granteesOf(connection.connectionId)).toEqual([context.member]);
    expect(context.connections.list(context.admin).map((item) => item.connectionId)).toEqual([connection.connectionId]);
    expect(context.connections.pendingAuditCount()).toBe(0);
    expect(context.logged.length).toBe(refusals.length);
    expect(JSON.stringify(context.logged)).not.toContain(ORG_KEY);
    expect(context.logged[0]).toEqual({
      level: 'error', time: expect.any(Number), msg: 'runtime account audit write failed',
      action: 'runtime_account.grant_created', connectionId: connection.connectionId, grantRevision: 3
    });
  });

  it('never lets a broken audit store block an access-narrowing change, and keeps the audit pending', () => {
    const context = setup();
    const revokedGrant = connectOrganization(context);
    const removed = connectOrganization(context);
    const revoked = connectOrganization(context);
    const deleted = connectOrganization(context);
    for (const connection of [revokedGrant, removed, revoked, deleted]) {
      context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    }
    context.broker.grant(context.admin, removed.connectionId, 2, { granteePrincipalId: context.stranger, projectId: PROJECT_A });
    context.audit.length = 0;
    context.auditControl.fail = true;

    expect(context.broker.revokeGrant(context.admin, revokedGrant.connectionId, 2, { granteePrincipalId: context.member, projectId: PROJECT_A }).grantRevision).toBe(3);
    expect(context.broker.removeMember(context.admin, context.stranger).map((item) => item.connectionId)).toEqual([removed.connectionId]);
    expect(context.broker.revoke(context.admin, revoked.connectionId, 2).connection.status).toBe('revoked');
    context.broker.delete(context.admin, deleted.connectionId, 2);

    // Every change committed and every affected agent was ended.
    expect(captureError(() => context.broker.resolveGatewayCredential(context.member, revokedGrant.connectionId, 'claude-code', { projectId: PROJECT_A })))
      .toMatchObject({ code: 'NOT_FOUND' });
    expect(context.connections.find(context.admin, deleted.connectionId)).toBeUndefined();
    expect(context.ended).toEqual(expect.arrayContaining([
      [context.member, revokedGrant.connectionId], [context.stranger, removed.connectionId],
      [context.admin, revoked.connectionId], [context.member, revoked.connectionId],
      [context.admin, deleted.connectionId], [context.member, deleted.connectionId]
    ]));
    // The audits wait as pending records, logged with identifiers only.
    expect(context.connections.pendingAuditCount()).toBe(4);
    expect(context.logged.map((entry) => entry.action)).toEqual([
      'runtime_account.grant_revoked', 'runtime_account.member_removed', 'runtime_account.organization_revoked', 'runtime_account.organization_deleted'
    ]);
    expect(JSON.stringify(context.logged)).not.toContain(ORG_KEY);

    context.auditControl.fail = false;
    expect(context.connections.flushPendingAudits()).toBe(0);
    expect(context.audit.map((event) => [event.action, event.subjectId])).toEqual([
      ['runtime_account.grant_revoked', revokedGrant.connectionId],
      ['runtime_account.member_removed', removed.connectionId],
      ['runtime_account.organization_revoked', revoked.connectionId],
      ['runtime_account.organization_deleted', deleted.connectionId]
    ]);
  });

  it('audits creating, revoking and deleting an organization account', () => {
    const context = setup();
    const revoked = connectOrganization(context);
    context.broker.revoke(context.admin, revoked.connectionId, 1);
    const deleted = connectOrganization(context);
    context.broker.delete(context.admin, deleted.connectionId, 1);
    expect(context.audit.map((event) => [event.action, event.subjectId, event.generation])).toEqual([
      ['runtime_account.organization_created', revoked.connectionId, 1],
      ['runtime_account.organization_revoked', revoked.connectionId, 2],
      ['runtime_account.organization_created', deleted.connectionId, 1],
      ['runtime_account.organization_deleted', deleted.connectionId, 1]
    ]);
  });

  it('refuses grant creation and ignores existing grants while the owner flag is off, but still revokes', () => {
    const enabled = setup();
    const connection = connectOrganization(enabled);
    enabled.broker.grant(enabled.admin, connection.connectionId, 1, { granteePrincipalId: enabled.member, projectId: PROJECT_A });
    // The same database, read by a runner restarted with grants off.
    const offStore = enabled.makeStore(false);
    const off = enabled.makeBroker(offStore, false);
    expect(captureError(() => offStore.connect(enabled.admin, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'organization', credentialRef: connection.credentialRef, displayLabel: 'Org',
      ownership: { kind: 'organization', organizationId: 'org-1' }
    }))).toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(captureError(() => off.grant(enabled.admin, connection.connectionId, 2, { granteePrincipalId: enabled.stranger, projectId: PROJECT_A })))
      .toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(captureError(() => off.resolveGatewayCredential(enabled.member, connection.connectionId, 'claude-code', { projectId: PROJECT_A })))
      .toMatchObject({ code: 'NOT_FOUND' });
    expect(off.resolveGatewayCredential(enabled.admin, connection.connectionId, 'claude-code').connectionId).toBe(connection.connectionId);
    expect(off.revokeGrant(enabled.admin, connection.connectionId, 2, { granteePrincipalId: enabled.member, projectId: PROJECT_A }).grantRevision).toBe(3);
  });
});

describe('runtime account reconnect', () => {
  it('re-points an API-key connection at a new key of the same owner and provider and bumps the revision', () => {
    const context = setup();
    const connection = connectOrganization(context);
    context.connections.recordCheck(context.admin, connection.connectionId, 'auth_required', false);
    const replacement = context.models.createCredential(context.admin, { label: 'New', provider: 'anthropic', apiKey: `${ORG_KEY}-2` });
    const other = context.models.createCredential(context.admin, { label: 'OpenAI', provider: 'openai', apiKey: `${ORG_KEY}-3` });
    expect(captureError(() => context.broker.reconnect(context.admin, connection.connectionId, 1, { credentialRef: other.id }))).toMatchObject({ code: 'INVALID_INPUT' });
    const foreign = context.models.createCredential(context.member, { label: 'Theirs', provider: 'anthropic', apiKey: `${ORG_KEY}-4` });
    expect(captureError(() => context.broker.reconnect(context.admin, connection.connectionId, 1, { credentialRef: foreign.id }))).toMatchObject({ code: 'INVALID_INPUT' });
    expect(captureError(() => context.broker.reconnect(context.member, connection.connectionId, 1, { credentialRef: replacement.id }))).toMatchObject({ code: 'NOT_FOUND' });

    const reconnected = context.broker.reconnect(context.admin, connection.connectionId, 1, { credentialRef: replacement.id });
    expect(reconnected).toMatchObject({ status: 'active', grantRevision: 2, credentialRef: replacement.id, lastVerifiedAt: null });
    expect(context.broker.resolveGatewayCredential(context.admin, connection.connectionId, 'claude-code').secret.reveal()).toBe(`${ORG_KEY}-2`);
    expect(context.audit.at(-1)).toMatchObject({ action: 'runtime_account.reconnected', generation: 2, details: {} });
    expect(JSON.stringify(context.audit)).not.toContain(ORG_KEY);
  });

  it('returns a native connection to auth_required and refuses a revoked one', () => {
    const context = setup();
    const native = context.connections.connect(context.admin, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Login'
    });
    context.connections.recordCheck(context.admin, native.connectionId, 'active', true);
    expect(context.broker.reconnect(context.admin, native.connectionId, 1, { credentialRef: null }))
      .toMatchObject({ status: 'auth_required', grantRevision: 2, lastVerifiedAt: null });
    context.broker.revoke(context.admin, native.connectionId, 2);
    expect(captureError(() => context.broker.reconnect(context.admin, native.connectionId, 3, { credentialRef: null }))).toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('runtime account pools', () => {
  function poolInput(allowlist: string[], overrides: Partial<RuntimeAccountPoolInput> = {}): RuntimeAccountPoolInput {
    return {
      displayLabel: 'Primary', allowlist, preference: allowlist, strictPin: null, selection: 'strict-priority',
      constraints: { models: [], protocols: [], capabilities: [], dataPolicy: null }, billingClass: 'organization', budgetRef: null, ...overrides
    };
  }

  it('stores owner-scoped pools with a generation every change bumps', () => {
    const context = setup();
    const first = connectOrganization(context);
    const second = connectOrganization(context);
    const pool = context.pools.create(context.admin, poolInput([first.connectionId, second.connectionId]));
    expect(pool).toMatchObject({ generation: 1, ownership: { kind: 'personal', principalId: context.admin } });
    expect(captureError(() => context.pools.update(context.admin, pool.poolId, 2, poolInput([first.connectionId])))).toMatchObject({ code: 'CONFLICT' });
    const updated = context.pools.update(context.admin, pool.poolId, 1, poolInput([first.connectionId], { strictPin: first.connectionId }));
    expect(updated).toMatchObject({ generation: 2, allowlist: [first.connectionId], strictPin: first.connectionId, createdAt: pool.createdAt });
    expect(context.pools.list(context.admin).map((item) => item.poolId)).toEqual([pool.poolId]);
    context.pools.delete(context.admin, pool.poolId, 2);
    expect(context.pools.list(context.admin)).toEqual([]);
  });

  it('pools only the owner\'s own connections and hides other owners\' pools', () => {
    const context = setup();
    const connection = connectOrganization(context);
    context.broker.grant(context.admin, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: PROJECT_A });
    // A grantee cannot pool a connection it merely holds a grant on.
    expect(captureError(() => context.pools.create(context.member, poolInput([connection.connectionId])))).toMatchObject({ code: 'INVALID_INPUT' });
    expect(captureError(() => context.pools.create(context.admin, poolInput([connection.connectionId], { preference: ['acct_not_on_the_allowlist_000000'] }))))
      .toMatchObject({ code: 'INVALID_INPUT' });
    const pool = context.pools.create(context.admin, poolInput([connection.connectionId]));
    for (const run of [
      () => context.pools.get(context.member, pool.poolId),
      () => context.pools.update(context.member, pool.poolId, 1, poolInput([connection.connectionId])),
      () => context.pools.delete(context.member, pool.poolId, 1)
    ]) {
      expect(captureError(run)).toMatchObject({ code: 'NOT_FOUND' });
    }
  });

  it('skips a pool row this release cannot read without rewriting it', () => {
    const context = setup();
    const connection = connectOrganization(context);
    const pool = context.pools.create(context.admin, poolInput([connection.connectionId]));
    context.store.database.prepare('INSERT INTO runtime_account_pools (pool_id, principal_id, record_json, updated_at) VALUES (?, ?, ?, ?)')
      .run('pool_future_record_from_newer_release', context.admin, JSON.stringify({ ...pool, poolId: 'pool_future_record_from_newer_release', selection: 'round-robin' }), 1);
    expect(context.pools.list(context.admin).map((item) => item.poolId)).toEqual([pool.poolId]);
    const count = context.store.database.prepare('SELECT count(*) AS count FROM runtime_account_pools').get() as { count: number };
    expect(count.count).toBe(2);
  });
});
