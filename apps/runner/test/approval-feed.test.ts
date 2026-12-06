import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentActionDescriptorSchema,
  ApprovalItemSchema,
  type AgentActionDescriptorInput,
  type ApprovalItem,
  type GlobalExecutionPolicy,
  type RunnerPrincipalSelector
} from '@cloud-harness/contracts';
import { CodingActionStore } from '../src/agent-governance/action-store.js';
import { AgentApprovalService, type ApprovalWorkflowPort } from '../src/agent-governance/approval-service.js';
import { initializeAgentApprovalSchema } from '../src/agent-governance/approval-schema.js';
import { AgentApprovalStore } from '../src/agent-governance/approval-store.js';
import { ActivationRequestStore, activationSubjectState, recordActivationRequest, resolveActivationRequests } from '../src/approval-feed/activation-requests.js';
import { ApprovalFeedService } from '../src/approval-feed/feed-service.js';
import {
  activationSource,
  agentActionSource,
  packagePlanSource,
  privilegeGrantSource,
  reauthorizationSource,
  riskOf,
  type PackagePlanPort
} from '../src/approval-feed/feed-sources.js';
import { reauthorizationItemId } from '../src/approval-feed/reauthorization.js';
import type { PackagePlanRecord } from '../src/package-store.js';
import { StateStore } from '../src/state-store.js';
import { initializeNotificationSchema } from '../src/notifications/notification-schema.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, CODING_REPOSITORY, createPolicyService, insertCodingWorkflow } from './support/coding-policy.js';
import { disableNotifications, enableNotifications } from './support/notification-fixtures.js';

const OWNER = 'owner';
const STRANGER = 'stranger';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const stranger: RunnerPrincipalSelector = { kind: 'owner', ownerId: STRANGER };
const resolve = (selector: RunnerPrincipalSelector) => (selector.kind === 'owner' ? selector.ownerId : 'external');
const WORKFLOW = `wfl_${'e'.repeat(32)}`;
const WORKSPACE = `ws_${'w'.repeat(24)}`;
/** A secret-looking command; no item may ever carry it. */
const SECRET_COMMAND = 'sudo env API_TOKEN=sk-live-feedsecret0123456789 apt-get install curl';
const PLAN_DIGEST = 'd'.repeat(64);

const PUSH_NEEDS_APPROVAL: GlobalExecutionPolicy = {
  ...CODING_GLOBAL_POLICY,
  defaults: { ...CODING_GLOBAL_POLICY.defaults, publish_branch: { effect: 'require_approval', delegable: false } }
};
const PUSH: AgentActionDescriptorInput = { version: 1, actionClass: 'publish_branch', repository: CODING_REPOSITORY, branch: 'agent/7-eeeeeeee' };

const roots: string[] = [];
const closers: (() => void)[] = [];
beforeEach(() => enableNotifications([]));
afterEach(() => {
  disableNotifications();
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function packagePort(): PackagePlanPort & { plans: Map<string, PackagePlanRecord> } {
  const plans = new Map<string, PackagePlanRecord>();
  const plan = (id: string, ownerId: string, createdAt: number): PackagePlanRecord => ({
    id, ownerId, scope: 'workspace', workspaceId: WORKSPACE, ecosystem: 'npm', packageName: 'left-pad', version: '1.3.0',
    requestedSpec: 'left-pad@1.3.0', bindingId: null, bindingGeneration: 0, digest: PLAN_DIGEST, body: {} as PackagePlanRecord['body'], lockText: '',
    status: 'PENDING_APPROVAL', approvalMode: 'owner' as PackagePlanRecord['approvalMode'], createdAt, expiresAt: createdAt + 3_600_000,
    decidedAt: null, decidedBy: null, consumedAt: null, applyId: null
  });
  plans.set(`pkp_${'a'.repeat(24)}`, plan(`pkp_${'a'.repeat(24)}`, OWNER, Date.now() - 2_000));
  plans.set(`pkp_${'b'.repeat(24)}`, plan(`pkp_${'b'.repeat(24)}`, STRANGER, Date.now() - 2_000));
  const decide = (ownerId: string, id: string, status: 'APPROVED' | 'REJECTED') => {
    const current = plans.get(id);
    if (!current || current.ownerId !== ownerId) throw Object.assign(new Error('package plan not found'), { code: 'NOT_FOUND' });
    if (current.status !== 'PENDING_APPROVAL') throw Object.assign(new Error('package plan already decided'), { code: 'CONFLICT' });
    const next = { ...current, status, decidedAt: Date.now(), decidedBy: ownerId };
    plans.set(id, next);
    return next;
  };
  return {
    plans,
    enabled: () => true,
    list: (ownerId) => [...plans.values()].filter((entry) => entry.ownerId === ownerId),
    get: (ownerId, id) => { const entry = plans.get(id); return entry?.ownerId === ownerId ? entry : undefined; },
    approve: (ownerId, id) => decide(ownerId, id, 'APPROVED'),
    reject: (ownerId, id) => decide(ownerId, id, 'REJECTED')
  };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-approval-feed-'));
  roots.push(root);
  const store = new StateStore(join(root, 'state.db'));
  closers.push(() => store.close());
  const database = store.database;
  initializeNotificationSchema(database);
  const policies = createPolicyService(database, resolve, owner);
  policies.saveGlobal(PUSH_NEEDS_APPROVAL);
  insertCodingWorkflow(database, { id: WORKFLOW, ownerId: OWNER, workspaceId: WORKSPACE, codingPhase: 'PUSH', agentId: 'agent_1', agentGeneration: 1 });
  const workflows: ApprovalWorkflowPort = {
    wait: (id, approvalId, generation, at) => Number(database.prepare(`UPDATE automation_workflows SET state = 'WAITING_FOR_HUMAN', approval_id = ?,
      approval_generation = ?, waiting_since = ? WHERE id = ? AND state = 'RUNNING'`).run(approvalId, generation, at, id).changes) === 1,
    resume: (id, approvalId) => Number(database.prepare(`UPDATE automation_workflows SET state = 'RUNNING', waiting_since = NULL
      WHERE id = ? AND state = 'WAITING_FOR_HUMAN' AND approval_id = ?`).run(id, approvalId).changes) === 1,
    fail: (id, code) => Number(database.prepare(`UPDATE automation_workflows SET state = 'FAILED', error_code = ? WHERE id = ? AND state = 'WAITING_FOR_HUMAN'`)
      .run(code, id).changes) === 1
  };
  const approvals = new AgentApprovalService({
    database, enabled: () => true, ttlSeconds: () => 3_600, resolvePrincipal: resolve, workflows, workspaceGeneration: () => 1
  });
  const decision = policies.service.evaluate(OWNER, CODING_PROJECT, AgentActionDescriptorSchema.parse(PUSH), { usage: {} });
  const record = new CodingActionStore(database).record({
    principalId: OWNER, workflowId: WORKFLOW, workspaceId: WORKSPACE, agentId: 'agent_1', agentGeneration: 1, idempotencyKey: `automation:${WORKFLOW}:push`,
    origin: 'runner', step: 'push', descriptor: AgentActionDescriptorSchema.parse(PUSH), projectId: CODING_PROJECT, decision, state: 'REJECTED'
  }).record;
  const agentApproval = approvals.request({
    principalId: OWNER, workflowId: WORKFLOW, record, decision, generation: 1, repository: CODING_REPOSITORY,
    diff: { artifactId: null, files: 1, additions: 1, deletions: 0 }, contentDigest: 'c'.repeat(64), expiresAt: Date.now() + 3_600_000, trace: null
  })!;

  const grant = store.createPrivilegeGrant({ ownerId: OWNER, workspaceId: WORKSPACE, command: SECRET_COMMAND });
  const strangerGrant = store.createPrivilegeGrant({ ownerId: STRANGER, workspaceId: WORKSPACE, command: SECRET_COMMAND });
  const packages = packagePort();

  // Activation and reauthorization sources read their own tables; a minimal stand-in is enough for them.
  database.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_grants (principal_id TEXT, server_id TEXT, state TEXT, updated_at INTEGER, ciphertext TEXT);
    CREATE TABLE IF NOT EXISTS github_user_authorizations (principal_id TEXT, status TEXT, updated_at INTEGER, ciphertext TEXT);`);
  database.prepare("INSERT INTO mcp_oauth_grants VALUES (?, 'linear', 'reauthorization_required', ?, ?)").run(OWNER, Date.now() - 5_000, SECRET_COMMAND);
  database.prepare("INSERT INTO mcp_oauth_grants VALUES (?, 'healthy', 'connected', ?, ?)").run(OWNER, Date.now() - 5_000, SECRET_COMMAND);
  database.prepare("INSERT INTO github_user_authorizations VALUES (?, 'revoked', ?, ?)").run(OWNER, Date.now() - 6_000, SECRET_COMMAND);
  const subjects = new Map<string, 'disabled' | 'enabled' | 'missing'>();
  const activation = recordActivationRequest(database, { principalId: OWNER, subjectType: 'model_profile', subjectId: 'coding', subjectName: 'Coding' }, Date.now() - 4_000);
  subjects.set('coding', 'disabled');

  const feed = new ApprovalFeedService({
    resolvePrincipal: resolve,
    sources: [
      privilegeGrantSource({
        list: (principalId, limit) => store.listPrivilegeGrants(principalId, undefined, limit),
        get: (grantId) => store.getPrivilegeGrant(grantId),
        approve: (principalId, grantId) => store.approvePrivilegeGrant(principalId, grantId),
        reject: (principalId, grantId) => store.rejectPrivilegeGrant(principalId, grantId)
      }),
      packagePlanSource(packages),
      agentActionSource({
        list: (principalId, limit) => approvals.store.list(principalId, { limit }),
        get: (approvalId) => approvals.store.get(approvalId),
        decide: (principalId, approvalId, choice, digest) => approvals.decideFromFeed(principalId, approvalId, choice, digest),
        rememberable: () => false
      }),
      activationSource(database, (_principal, _type, id) => subjects.get(id) ?? 'missing'),
      reauthorizationSource(database)
    ]
  });
  const run = (request: Record<string, unknown>, principal: RunnerPrincipalSelector = owner) => feed.execute({ version: 1, principal, ...request });
  const list = (input: Record<string, unknown> = {}, principal: RunnerPrincipalSelector = owner) => {
    const response = run({ operation: 'approval_feed_list', input }, principal);
    if (!response.ok) throw new Error(response.error.code);
    return response.data as { items: ApprovalItem[]; nextCursor: string | null };
  };
  return { store, database, approvals, agentApproval, decision, grant, strangerGrant, packages, activation, subjects, feed, run, list, workflows };
}

describe('approval feed', () => {
  it('merges every source of one principal into redacted items, open ones first', () => {
    const context = setup();
    const { items, nextCursor } = context.list();
    expect(nextCursor).toBeNull();
    expect(items.map((item) => item.kind).sort()).toEqual(['activation', 'agent_action', 'package_plan', 'privilege_grant', 'reauthorization', 'reauthorization']);
    for (const item of items) expect(() => ApprovalItemSchema.parse(item)).not.toThrow();
    expect(items.every((item) => item.state === 'PENDING')).toBe(true);
    // Newest first within the open items.
    const created = items.map((item) => item.createdAt);
    expect([...created].sort().reverse()).toEqual(created);

    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain('sk-live-feedsecret');
    expect(serialized).not.toContain('apt-get');
    const privilege = items.find((item) => item.kind === 'privilege_grant')!;
    expect(privilege).toMatchObject({ approvalId: context.grant.id, decidable: true, digest: context.grant.commandSha256, workspaceId: WORKSPACE });
    expect(privilege.summary).toContain(context.grant.commandSha256.slice(0, 12));
    expect(items.find((item) => item.kind === 'agent_action')).toMatchObject({
      approvalId: context.agentApproval.approvalId, decidable: true, digest: context.decision.inputFingerprint, subject: { type: 'workflow', id: WORKFLOW }
    });
    expect(items.filter((item) => item.kind === 'reauthorization').map((item) => item.dashboardUrl).sort())
      .toEqual(['/dashboard/integrations/github', '/dashboard/mcp-servers']);
    expect(items.find((item) => item.kind === 'activation')).toMatchObject({ decidable: false, digest: null, dashboardUrl: '/dashboard/models' });
  });

  it('never shows or confirms another principal\'s items', () => {
    const context = setup();
    const theirs = context.list({}, stranger).items;
    expect(theirs.map((item) => item.approvalId).sort()).toEqual([context.strangerGrant.id, `pkp_${'b'.repeat(24)}`].sort());
    for (const id of [context.grant.id, context.agentApproval.approvalId, context.activation.requestId, `pkp_${'a'.repeat(24)}`,
      reauthorizationItemId(OWNER, { type: 'github_user' })]) {
      expect(context.run({ operation: 'approval_feed_get', input: { approvalId: id } }, stranger)).toMatchObject({ ok: false, error: { code: 'APPROVAL_NOT_FOUND' } });
    }
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId: context.grant.id, decision: 'approve', digest: context.grant.commandSha256 } }, stranger))
      .toMatchObject({ ok: false, error: { code: 'APPROVAL_NOT_FOUND' } });
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId: context.agentApproval.approvalId, decision: 'approve', digest: context.decision.inputFingerprint } }, stranger))
      .toMatchObject({ ok: false, error: { code: 'APPROVAL_NOT_FOUND' } });
    expect(context.store.getPrivilegeGrant(context.grant.id)?.status).toBe('PENDING');
    expect(context.approvals.store.get(context.agentApproval.approvalId)?.state).toBe('PENDING');
  });

  it('pages with a stable cursor and filters by kind and state', () => {
    const context = setup();
    const all = context.list().items.map((item) => item.approvalId);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: ApprovalItem[]; nextCursor: string | null } = context.list({ limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((item) => item.approvalId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all);
    expect(context.list({ kind: 'privilege_grant' }).items.map((item) => item.approvalId)).toEqual([context.grant.id]);
    expect(context.list({ state: 'APPROVED' }).items).toEqual([]);
    expect(context.run({ operation: 'approval_feed_list', input: { cursor: 'not-a-feed-cursor' } })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(context.run({ operation: 'approval_feed_list', input: { limit: 101 } })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('decides a privilege grant only for the command digest the owner reviewed, once', () => {
    const context = setup();
    const decide = (digest: string, decision = 'approve') =>
      context.run({ operation: 'approval_feed_decide', input: { approvalId: context.grant.id, decision, digest } });
    expect(decide('f'.repeat(64))).toMatchObject({ ok: false, error: { code: 'APPROVAL_STALE' } });
    expect(context.store.getPrivilegeGrant(context.grant.id)?.status).toBe('PENDING');
    expect(decide(context.grant.commandSha256)).toMatchObject({ ok: true, data: { item: { state: 'APPROVED', decidable: false }, rememberedRevisionId: null } });
    expect(context.store.getPrivilegeGrant(context.grant.id)?.status).toBe('APPROVED');
    expect(decide(context.grant.commandSha256, 'deny')).toMatchObject({ ok: false, error: { code: 'APPROVAL_ALREADY_DECIDED' } });
  });

  it('decides package plans and agent actions through their own digest-bound decisions', () => {
    const context = setup();
    const planId = `pkp_${'a'.repeat(24)}`;
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId: planId, decision: 'approve', digest: 'e'.repeat(64) } }))
      .toMatchObject({ ok: false, error: { code: 'APPROVAL_STALE' } });
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId: planId, decision: 'deny', digest: PLAN_DIGEST } }))
      .toMatchObject({ ok: true, data: { item: { state: 'DENIED' } } });

    const approvalId = context.agentApproval.approvalId;
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId, decision: 'approve', digest: 'e'.repeat(64) } }))
      .toMatchObject({ ok: false, error: { code: 'APPROVAL_STALE' } });
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId, decision: 'approve', digest: context.decision.inputFingerprint } }))
      .toMatchObject({ ok: true, data: { item: { approvalId, state: 'APPROVED' } } });
    expect(context.database.prepare('SELECT state FROM automation_workflows WHERE id = ?').get(WORKFLOW)).toEqual({ state: 'RUNNING' });
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId, decision: 'deny', digest: context.decision.inputFingerprint } }))
      .toMatchObject({ ok: false, error: { code: 'APPROVAL_ALREADY_DECIDED' } });
  });

  it('refuses to decide link-only items and refuses remember without a rule source', () => {
    const context = setup();
    for (const approvalId of [context.activation.requestId, reauthorizationItemId(OWNER, { type: 'mcp', serverId: 'linear' })]) {
      expect(context.run({ operation: 'approval_feed_decide', input: { approvalId, decision: 'approve', digest: 'a'.repeat(64) } }))
        .toMatchObject({ ok: false, error: { code: 'APPROVAL_NOT_DECIDABLE' } });
    }
    expect(context.run({ operation: 'approval_remember_preview', input: { approvalId: context.agentApproval.approvalId } }))
      .toMatchObject({ ok: false, error: { code: 'REMEMBER_NOT_ALLOWED' } });
    expect(context.run({ operation: 'approval_feed_decide', input: {
      approvalId: context.agentApproval.approvalId, decision: 'approve', digest: context.decision.inputFingerprint,
      remember: { expectedVersion: 0, weakeningDigest: 'a'.repeat(64) }
    } })).toMatchObject({ ok: false, error: { code: 'REMEMBER_NOT_ALLOWED' } });
    expect(context.approvals.store.get(context.agentApproval.approvalId)?.state).toBe('PENDING');
  });

  it('resolves an activation request once its subject is enabled or deleted', () => {
    const context = setup();
    const get = () => context.run({ operation: 'approval_feed_get', input: { approvalId: context.activation.requestId } });
    expect(get()).toMatchObject({ ok: true, data: { item: { state: 'PENDING' } } });
    context.subjects.set('coding', 'enabled');
    expect(get()).toMatchObject({ ok: true, data: { item: { state: 'RESOLVED' } } });
    expect(new ActivationRequestStore(context.database).get(context.activation.requestId)?.resolvedAt).not.toBeNull();
  });
});

describe('owner activation requests', () => {
  it('reuses an open request, closes it on resolve and purges it after retention', () => {
    const database = new DatabaseSync(':memory:');
    closers.push(() => database.close());
    const input = { principalId: OWNER, subjectType: 'automation_rule' as const, subjectId: 'arl_1', subjectName: 'x'.repeat(300) };
    const first = recordActivationRequest(database, input, 1_000);
    expect(first.requestId).toMatch(/^oar_[a-f0-9]{32}$/u);
    expect(first.subjectName).toHaveLength(120);
    expect(recordActivationRequest(database, input, 2_000).requestId).toBe(first.requestId);
    expect(resolveActivationRequests(database, input, 3_000)).toEqual([expect.objectContaining({ requestId: first.requestId, resolvedAt: 3_000 })]);
    expect(resolveActivationRequests(database, input, 4_000)).toEqual([]);
    const store = new ActivationRequestStore(database);
    expect(store.purgeResolved(2_000)).toBe(0);
    expect(store.purgeResolved(5_000)).toBe(1);
  });

  it('reads the subject state from the subject\'s own table', () => {
    const database = new DatabaseSync(':memory:');
    closers.push(() => database.close());
    expect(activationSubjectState(database, OWNER, 'model_profile', 'coding')).toBe('missing');
    database.exec(`CREATE TABLE agent_model_profiles (id TEXT, principal_id TEXT, status TEXT);
      CREATE TABLE automation_rules (id TEXT, owner_id TEXT, enabled INTEGER);`);
    database.prepare("INSERT INTO agent_model_profiles VALUES ('coding', ?, 'DISABLED')").run(OWNER);
    database.prepare("INSERT INTO automation_rules VALUES ('arl_1', ?, 1)").run(OWNER);
    expect(activationSubjectState(database, OWNER, 'model_profile', 'coding')).toBe('disabled');
    expect(activationSubjectState(database, STRANGER, 'model_profile', 'coding')).toBe('missing');
    expect(activationSubjectState(database, OWNER, 'automation_rule', 'arl_1')).toBe('enabled');
  });
});

describe('agent approval subjects', () => {
  it('keeps legacy workflow rows when the table gains agent subjects, and enforces the subject shape', () => {
    const database = new DatabaseSync(':memory:');
    closers.push(() => database.close());
    database.exec(`CREATE TABLE agent_action_approvals (
      approval_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, workflow_id TEXT NOT NULL, action_id TEXT NOT NULL, step TEXT NOT NULL,
      step_key TEXT NOT NULL, descriptor_digest TEXT NOT NULL, descriptor_json TEXT NOT NULL, decision_json TEXT NOT NULL,
      policy_revision_json TEXT NOT NULL, advisor_decision_id TEXT, generation INTEGER NOT NULL, diff_json TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, consumed_at INTEGER, created_at INTEGER NOT NULL)`);
    database.prepare(`INSERT INTO agent_action_approvals (approval_id, principal_id, workflow_id, action_id, step, step_key, descriptor_digest,
      descriptor_json, decision_json, policy_revision_json, generation, state, expires_at, created_at)
      VALUES ('apv_legacy', ?, ?, 'act_1', 'push', 'k', ?, '{}', '{}', '{}', 1, 'PENDING', 10, 1)`).run(OWNER, WORKFLOW, 'a'.repeat(64));
    initializeAgentApprovalSchema(database);
    initializeAgentApprovalSchema(database);
    expect(database.prepare('SELECT approval_id, workflow_id, subject_kind, content_digest FROM agent_action_approvals').all())
      .toEqual([{ approval_id: 'apv_legacy', workflow_id: WORKFLOW, subject_kind: 'workflow', content_digest: null }]);
    const insert = (id: string, workflowId: string | null, kind: string, agentId: string | null) => database.prepare(`INSERT INTO agent_action_approvals
      (approval_id, principal_id, workflow_id, subject_kind, agent_root_id, agent_id, agent_generation, workspace_id, action_id, step, step_key,
      descriptor_digest, descriptor_json, decision_json, policy_revision_json, generation, state, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'act', 'tool', 'k', ?, '{}', '{}', '{}', 1, 'PENDING', 10, 1)`)
      .run(id, OWNER, workflowId, kind, agentId, agentId, WORKSPACE, 'a'.repeat(64));
    expect(() => insert('apv_agent', null, 'agent', 'agent_1')).not.toThrow();
    expect(() => insert('apv_no_agent', null, 'agent', null)).toThrow(/CHECK/u);
    expect(() => insert('apv_both', WORKFLOW, 'agent', 'agent_1')).toThrow(/CHECK/u);
    expect(() => insert('apv_no_workflow', null, 'workflow', null)).toThrow(/CHECK/u);
    // The workflow channel and its sweeper see workflow rows only.
    const store = new AgentApprovalStore(database);
    expect(store.list(OWNER, { subjectKind: 'workflow', limit: 10 }).map((record) => record.approvalId)).toEqual(['apv_legacy']);
    expect(store.list(OWNER, { subjectKind: 'agent', limit: 10 })).toEqual([expect.objectContaining({ approvalId: 'apv_agent', workflowId: null, agentId: 'agent_1' })]);
  });

  it('maps the advisor risk score to a coarse level', () => {
    const gate = (risk: number | null, confidence: number | null) => ({ advisor: { risk, confidence } }) as unknown as Parameters<typeof riskOf>[0];
    expect(riskOf(gate(null, null))).toBeNull();
    expect(riskOf(gate(0.1, 0.9))).toEqual({ level: 'low', confidence: 0.9 });
    expect(riskOf(gate(0.3, null))).toEqual({ level: 'medium', confidence: null });
    expect(riskOf(gate(0.6, 0.5))).toEqual({ level: 'high', confidence: 0.5 });
    expect(riskOf(gate(0.9, 2))).toEqual({ level: 'critical', confidence: null });
  });
});
