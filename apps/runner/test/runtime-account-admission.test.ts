import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdmissionDecisionSchema, RunnerAgentsConfigSchema, RuntimeAccountFlagsSchema, type AccountConnectionId, type QuotaObservation } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialBroker } from '../src/credential-broker.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { accountAdmissionWiring } from '../src/native-login.js';
import { RuntimeAccountAdmission, type AccountAdmissionRequest, type RuntimeAccountAdmissionOptions } from '../src/runtime-account-admission.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import { RuntimeAccountPoolStore } from '../src/runtime-account-pool-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';

const OWNER_PROJECT = 'prj_account_owner_project_a_000';
const OTHER_PROJECT = 'prj_account_owner_project_b_000';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup(); } catch { /* ignore cleanup error */ }
  }
});

function setup(options: { grants?: boolean; native?: boolean; pools?: boolean } & Partial<Omit<RuntimeAccountAdmissionOptions, 'database' | 'connections' | 'flags'>> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'account-admission-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new StateStore(join(directory, 'state.sqlite'));
  cleanups.push(() => store.close());
  const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
  const models = new ModelProfileStateRepository(store.database, keyring);
  const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
  const member = store.resolvePrincipal({ kind: 'owner', ownerId: 'member' });
  const stranger = store.resolvePrincipal({ kind: 'owner', ownerId: 'stranger' });
  const flags = RuntimeAccountFlagsSchema.parse({
    accountAdmission: true,
    accountGrants: options.grants ?? true,
    accountPools: options.pools ?? false,
    nativeSubscriptionAuth: { codex: options.native ?? true }
  });
  const connections = new RuntimeAccountConnectionStore(store.database, models, {
    grantsEnabled: true,
    projects: { isActiveProject: (principalId, projectId) => principalId === owner && (projectId === OWNER_PROJECT || projectId === OTHER_PROJECT) }
  });
  const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot: join(directory, 'homes'), flags });
  const pools = new RuntimeAccountPoolStore(store.database, connections);
  const admission = new RuntimeAccountAdmission({
    database: store.database, connections, pools, flags,
    quota: options.quota, health: options.health, budget: options.budget, capacity: options.capacity, now: options.now
  });
  const credential = (principalId: string, provider: 'anthropic' | 'openai' = 'anthropic') =>
    models.createCredential(principalId, { label: 'key', provider, apiKey: `sk-${randomBytes(12).toString('hex')}` }).id;
  const apiKey = (principalId = owner) => {
    const credentialId = credential(principalId);
    const connection = connections.connect(principalId, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credentialId, displayLabel: 'Key'
    });
    return { connection, credentialId };
  };
  const organization = () => {
    const credentialId = credential(owner);
    const connection = connections.connect(owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'organization', credentialRef: credentialId, displayLabel: 'Org',
      ownership: { kind: 'organization', organizationId: 'org-1' }
    });
    return { connection, credentialId };
  };
  const native = (active = true) => {
    const connection = connections.connect(owner, {
      provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialRef: null, displayLabel: 'Plan'
    });
    return active ? connections.recordCheck(owner, connection.connectionId, 'active', true) : connection;
  };
  const request = (overrides: Partial<AccountAdmissionRequest> & { connectionId?: string }): AccountAdmissionRequest => {
    const { connectionId, ...rest } = overrides;
    return {
      principalId: owner, runtimeKind: 'claude-code', projectId: null, profileCredentialId: null, profileModel: 'claude-model',
      target: { kind: 'connection', connectionId: connectionId ?? 'acct_missing_connection_000000' }, ...rest
    };
  };
  const commit = (admitted: ReturnType<RuntimeAccountAdmission['admit']>, agentId: string, principalId = owner) => {
    store.database.exec('BEGIN IMMEDIATE');
    try {
      admission.commit(admitted, { ownerId: principalId, workspaceId: 'ws_test', agentId });
      store.database.exec('COMMIT');
    } catch (error) {
      store.database.exec('ROLLBACK');
      throw error;
    }
  };
  const admissionRows = () => store.database.prepare('SELECT agent_id, connection_id, project_id FROM agent_account_admissions ORDER BY agent_id').all();
  return { store, owner, member, stranger, connections, broker, pools, admission, apiKey, organization, native, request, commit, admissionRows, credential };
}

function refusal(run: () => unknown): { code?: string; reason?: string } {
  try {
    run();
  } catch (error) {
    const harness = error as { code?: string; details?: { reason?: string } };
    return { code: harness.code, reason: harness.details?.reason };
  }
  throw new Error('expected a refusal');
}

const observation = (connectionId: AccountConnectionId, overrides: Partial<QuotaObservation> = {}): QuotaObservation => ({
  connectionId, scope: 'account', model: null, windowType: 'rolling', windowSeconds: 18_000, used: 10, remaining: 90, unit: 'percent',
  resetAt: null, source: 'cli-status', observedAt: 1_000, freshness: 'fresh', confidence: 'high', ...overrides
});

describe('runtime account admission', () => {
  it('admits the owner on the credential the profile pays with and pins the attribution', () => {
    const context = setup();
    const { connection, credentialId } = context.apiKey();
    const admitted = context.admission.admit(context.request({ connectionId: connection.connectionId, profileCredentialId: credentialId, projectId: OWNER_PROJECT }));
    expect(AdmissionDecisionSchema.safeParse(admitted.decision).success).toBe(true);
    expect(admitted.decision.attribution).toEqual({ connectionId: connection.connectionId, grantRevision: 1, poolId: null, poolGeneration: null, quotaObservedAt: null });
    expect(admitted.decision.binding).toEqual({ kind: 'credential', credentialId });
    // No quota source exists yet, so the admission is labelled unknown, never refused.
    expect(admitted.decision.quotaUnknown).toBe(true);
    expect(admitted).toMatchObject({ ownerPrincipalId: context.owner, projectId: OWNER_PROJECT });
    // Evaluation alone writes nothing.
    expect(context.admissionRows()).toEqual([]);
    context.commit(admitted, 'agent_one');
    expect(context.admissionRows()).toEqual([{ agent_id: 'agent_one', connection_id: connection.connectionId, project_id: OWNER_PROJECT }]);
  });

  it('refuses an API-key account the run would not pay with, so attribution is never false', () => {
    const context = setup();
    const { connection } = context.apiKey();
    const otherCredential = context.credential(context.owner);
    for (const profileCredentialId of [null, otherCredential]) {
      expect(refusal(() => context.admission.admit(context.request({ connectionId: connection.connectionId, profileCredentialId }))))
        .toEqual({ code: 'INVALID_INPUT', reason: 'REQUEST_INVALID' });
    }
  });

  it('checks a grantee against the grant project and reads any other use as a missing connection', () => {
    const context = setup();
    const { connection } = context.organization();
    context.broker.grant(context.owner, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: OWNER_PROJECT });
    // Granted project: principal and grant pass, then the grantee is refused explicitly, because the
    // gateway cannot pay with a granted credential yet.
    const grantedRequest = context.request({ principalId: context.member, connectionId: connection.connectionId, projectId: OWNER_PROJECT });
    const granted = context.admission.preview(grantedRequest);
    expect(granted.candidates).toEqual([expect.objectContaining({ step: 'compatibility', outcome: 'refused', reason: { owner: 'account', code: 'GRANTEE_NOT_YET_SUPPORTED' } })]);
    expect(refusal(() => context.admission.admit(grantedRequest))).toEqual({ code: 'NOT_SUPPORTED', reason: 'GRANTEE_NOT_YET_SUPPORTED' });
    // Another project, no project, and a never-granted principal are all NOT_FOUND: no decision reveals the connection.
    for (const request of [
      context.request({ principalId: context.member, connectionId: connection.connectionId, projectId: OTHER_PROJECT }),
      context.request({ principalId: context.member, connectionId: connection.connectionId, projectId: null }),
      context.request({ principalId: context.stranger, connectionId: connection.connectionId, projectId: OWNER_PROJECT }),
      context.request({ principalId: context.member, connectionId: 'acct_missing_connection_000000', projectId: OWNER_PROJECT })
    ]) {
      expect(refusal(() => context.admission.admit(request)).code).toBe('NOT_FOUND');
    }
    // A revoked grant reads the same as one never made, and ends the member's runs in that project only.
    const ended: Array<[string, string, { projectId: string } | undefined]> = [];
    context.broker.onConnectionEnded((principalId, connectionId, scope) => { ended.push([principalId, connectionId, scope]); });
    context.broker.revokeGrant(context.owner, connection.connectionId, 2, { granteePrincipalId: context.member, projectId: OWNER_PROJECT });
    expect(refusal(() => context.admission.admit(context.request({ principalId: context.member, connectionId: connection.connectionId, projectId: OWNER_PROJECT }))).code).toBe('NOT_FOUND');
    expect(ended).toEqual([[context.member, connection.connectionId, { projectId: OWNER_PROJECT }]]);
  });

  it('ignores every grant while grants are off', () => {
    const context = setup({ grants: false });
    const { connection } = context.organization();
    context.broker.grant(context.owner, connection.connectionId, 1, { granteePrincipalId: context.member, projectId: OWNER_PROJECT });
    expect(refusal(() => context.admission.admit(context.request({ principalId: context.member, connectionId: connection.connectionId, projectId: OWNER_PROJECT }))).code).toBe('NOT_FOUND');
  });

  it('refuses a revoked or signed-out connection with its account reason', () => {
    const context = setup();
    const signedOut = context.native(false);
    expect(refusal(() => context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: signedOut.connectionId }))))
      .toEqual({ code: 'AUTHORIZATION_REQUIRED', reason: 'AUTH_REQUIRED' });
    const active = context.native();
    context.broker.revoke(context.owner, active.connectionId, active.grantRevision);
    expect(refusal(() => context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: active.connectionId }))))
      .toEqual({ code: 'FORBIDDEN', reason: 'REVOKED' });
  });

  it('refuses a native login at provider eligibility unless the owner enabled it for that runtime', () => {
    const context = setup({ native: false });
    const connection = context.native();
    const preview = context.admission.preview(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId }));
    expect(preview).toMatchObject({ wouldAdmit: null, step: 'provider-eligibility', reason: { owner: 'account', code: 'PROVIDER_UNAVAILABLE' } });
    expect(refusal(() => context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId }))))
      .toEqual({ code: 'FEATURE_DISABLED', reason: 'PROVIDER_UNAVAILABLE' });
  });

  it('refuses a runtime the connection does not serve at compatibility', () => {
    const context = setup();
    const connection = context.native();
    expect(context.admission.preview(context.request({ runtimeKind: 'claude-code', connectionId: connection.connectionId })))
      .toMatchObject({ step: 'provider-eligibility' });
    const { connection: key, credentialId } = context.apiKey();
    expect(context.admission.preview(context.request({ runtimeKind: 'codex', connectionId: key.connectionId, profileCredentialId: credentialId })))
      .toMatchObject({ step: 'compatibility', reason: { code: 'REQUEST_INVALID' } });
  });

  it('applies only documented quota evidence: exhausted refuses, unknown or stale is labelled, a passed reset is unknown', () => {
    const observations = new Map<string, QuotaObservation>();
    const context = setup({ quota: (connectionId) => observations.get(connectionId), now: () => 5_000 });
    const connection = context.native();
    const run = () => context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId }));
    expect(run().decision).toMatchObject({ quotaUnknown: true, attribution: { quotaObservedAt: null } });
    observations.set(connection.connectionId, observation(connection.connectionId));
    expect(run().decision).toMatchObject({ quotaUnknown: false, attribution: { quotaObservedAt: 1_000 } });
    observations.set(connection.connectionId, observation(connection.connectionId, { remaining: 0 }));
    expect(refusal(run)).toEqual({ code: 'LIMIT_EXCEEDED', reason: 'QUOTA_EXHAUSTED' });
    // Stale or past-reset evidence is not evidence: labelled unknown, never treated as exhausted.
    observations.set(connection.connectionId, observation(connection.connectionId, { remaining: 0, freshness: 'stale' }));
    expect(run().decision.quotaUnknown).toBe(true);
    observations.set(connection.connectionId, observation(connection.connectionId, { remaining: 0, resetAt: 4_000 }));
    expect(run().decision.quotaUnknown).toBe(true);
    // Low but non-zero remaining is admitted: the ADR sets no QUOTA_LOW threshold.
    observations.set(connection.connectionId, observation(connection.connectionId, { remaining: 1 }));
    expect(run().decision.quotaUnknown).toBe(false);
  });

  it('relays a consumed budget refusal under the budget owner, after compatibility', () => {
    const context = setup({ budget: () => ({ code: 'MISSION_BUDGET_EXHAUSTED' }) });
    const connection = context.native();
    expect(context.admission.preview(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId })))
      .toMatchObject({ step: 'budget', reason: { owner: 'budget', code: 'MISSION_BUDGET_EXHAUSTED' } });
    expect(refusal(() => context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId }))))
      .toEqual({ code: 'LIMIT_EXCEEDED', reason: 'MISSION_BUDGET_EXHAUSTED' });
  });

  it('refuses a commit whose grant revision changed after evaluation and leaves nothing behind', () => {
    const context = setup();
    const connection = context.native();
    const first = context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId }));
    const stale = context.admission.admit(context.request({ runtimeKind: 'codex', connectionId: connection.connectionId }));
    context.commit(first, 'agent_first');
    context.broker.revoke(context.owner, connection.connectionId, connection.grantRevision);
    expect(refusal(() => { context.commit(stale, 'agent_stale'); })).toEqual({ code: 'FORBIDDEN', reason: 'REVOKED' });
    expect(context.admissionRows()).toEqual([expect.objectContaining({ agent_id: 'agent_first' })]);
    expect(() => { context.admission.commit(first, { ownerId: context.owner, workspaceId: 'ws_test', agentId: 'outside' }); })
      .toThrow(/inside the spawn reservation transaction/u);
  });

  it('commits a still-entitled caller across an unrelated revision bump and defers an undecidable change', () => {
    const context = setup();
    const { connection, credentialId } = context.apiKey();
    const request = context.request({ connectionId: connection.connectionId, profileCredentialId: credentialId });
    const admitted = context.admission.admit(request);
    // Reconnecting onto the same key bumps the revision without changing what the caller may use.
    const bumped = context.connections.reconnect(context.owner, connection.connectionId, 1, { credentialRef: credentialId });
    context.commit(admitted, 'agent_entitled');
    expect(context.store.database.prepare('SELECT grant_revision FROM agent_account_admissions WHERE agent_id = ?').get('agent_entitled'))
      .toEqual({ grant_revision: bumped.grantRevision });
    // Re-pointed at another key: the evaluation no longer matches the profile, so retry, not REVOKED.
    const stale = context.admission.admit(context.request({ connectionId: connection.connectionId, profileCredentialId: credentialId }));
    context.connections.reconnect(context.owner, connection.connectionId, bumped.grantRevision, { credentialRef: context.credential(context.owner) });
    let error: { code?: string; retryable?: boolean } | undefined;
    try { context.commit(stale, 'agent_stale'); } catch (caught) { error = caught as typeof error; }
    expect(error).toMatchObject({ code: 'CONFLICT', retryable: true });
    expect(context.admissionRows()).toEqual([expect.objectContaining({ agent_id: 'agent_entitled' })]);
  });

  it('never substitutes a failing strict pin and otherwise takes the pool order', () => {
    const context = setup({ pools: true });
    const signedOut = context.native(false);
    const active = context.native();
    const constraints = { models: [], protocols: [], capabilities: [], dataPolicy: null };
    const pinned = context.pools.create(context.owner, {
      displayLabel: 'Pinned', allowlist: [signedOut.connectionId, active.connectionId], preference: [], strictPin: signedOut.connectionId,
      selection: 'strict-priority', constraints, billingClass: 'subscription', budgetRef: null
    });
    const pinRequest = context.request({ runtimeKind: 'codex', target: { kind: 'pool', poolId: pinned.poolId } });
    expect(context.admission.preview(pinRequest)).toMatchObject({ wouldAdmit: null, step: 'health-quota', reason: { code: 'AUTH_REQUIRED' } });
    expect(context.admission.preview(pinRequest).candidates).toHaveLength(1);
    expect(refusal(() => context.admission.admit(pinRequest)).reason).toBe('AUTH_REQUIRED');

    const ordered = context.pools.create(context.owner, {
      displayLabel: 'Ordered', allowlist: [active.connectionId, signedOut.connectionId], preference: [signedOut.connectionId], strictPin: null,
      selection: 'manual', constraints, billingClass: 'subscription', budgetRef: null
    });
    const admitted = context.admission.admit(context.request({ runtimeKind: 'codex', target: { kind: 'pool', poolId: ordered.poolId } }));
    expect(admitted.decision.candidates.map((candidate) => [candidate.connectionId, candidate.outcome]))
      .toEqual([[signedOut.connectionId, 'refused'], [active.connectionId, 'eligible']]);
    expect(admitted.decision.attribution).toMatchObject({ connectionId: active.connectionId, poolId: ordered.poolId, poolGeneration: 1 });

    // A pool changed after evaluation refuses the commit.
    context.pools.update(context.owner, ordered.poolId, 1, {
      displayLabel: 'Ordered', allowlist: [active.connectionId], preference: [], strictPin: null,
      selection: 'manual', constraints, billingClass: 'subscription', budgetRef: null
    });
    // A changed pool cannot be decided without a fresh evaluation: retryable, never REVOKED.
    const changed = (() => { try { context.commit(admitted, 'agent_pool'); } catch (error) { return error as { code?: string; retryable?: boolean }; } return undefined; })();
    expect(changed).toMatchObject({ code: 'CONFLICT', retryable: true });

    const constrained = context.pools.create(context.owner, {
      displayLabel: 'Model', allowlist: [active.connectionId], preference: [], strictPin: null,
      selection: 'manual', constraints: { ...constraints, models: ['gpt-other'] }, billingClass: 'subscription', budgetRef: null
    });
    expect(context.admission.preview(context.request({ runtimeKind: 'codex', target: { kind: 'pool', poolId: constrained.poolId } })))
      .toMatchObject({ step: 'compatibility', reason: { code: 'MODEL_UNAVAILABLE' } });
  });

  it('builds nothing and creates no table while the owner has not enabled admission', () => {
    const directory = mkdtempSync(join(tmpdir(), 'account-admission-off-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new StateStore(join(directory, 'state.sqlite'));
    cleanups.push(() => store.close());
    const models = new ModelProfileStateRepository(store.database, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    const connections = new RuntimeAccountConnectionStore(store.database, models);
    const agents = RunnerAgentsConfigSchema.parse({
      image: 'agent:test', gatewayUrl: 'http://model-gateway:3210',
      profiles: [{
        id: 'default', displayName: 'Default', provider: 'test', model: 'test/model', apiMode: 'responses',
        inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
      }]
    });
    expect(agents.runtimeAccountAdmissionEnabled).toBe(false);
    const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot: join(directory, 'homes') });
    // Off: a reader that never admits and never creates the table, and nothing at all without the store.
    const off = accountAdmissionWiring(agents, store.database, connections, broker, { projectOfWorkspace: () => null });
    expect(off?.admissionEnabled).toBe(false);
    expect(off?.admission.activeRuns('owner', 'acct_missing_connection_000000')).toEqual([]);
    expect(() => { off?.admission.assertStillUsable('owner', 'agent_x'); }).not.toThrow();
    expect(store.database.prepare("SELECT name FROM sqlite_master WHERE name = 'agent_account_admissions'").get()).toBeUndefined();
    // Off, no health is kept: no table, and no turn is observed.
    expect(store.database.prepare("SELECT name FROM sqlite_master WHERE name IN ('runtime_account_health', 'runtime_account_quota')").all()).toEqual([]);
    expect(off?.observeTurn).toBeUndefined();
    expect(accountAdmissionWiring(agents, store.database, undefined, undefined, { projectOfWorkspace: () => null })).toBeUndefined();
    const on = accountAdmissionWiring({ ...agents, runtimeAccountAdmissionEnabled: true }, store.database, connections, broker, { projectOfWorkspace: () => null });
    expect(on?.admissionEnabled).toBe(true);
    expect(on?.observeTurn).toBeTypeOf('function');
    expect(store.database.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name IN ('runtime_account_health', 'runtime_account_quota')").get()).toEqual({ count: 2 });
    expect(() => accountAdmissionWiring({ ...agents, runtimeAccountAdmissionEnabled: true }, store.database, undefined, broker, { projectOfWorkspace: () => null }))
      .toThrow(/SECRET_KEYRING or SECRET_KEYRING_FILE/u);
  });

  it('refuses a pool while pools are off', () => {
    const context = setup();
    expect(refusal(() => context.admission.admit(context.request({ target: { kind: 'pool', poolId: 'pool_missing_pool_0000000000' } }))).code).toBe('FEATURE_DISABLED');
  });
});
