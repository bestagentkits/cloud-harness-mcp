import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_DETAIL_LIMITS,
  ApprovalAgentActionDetailSchema,
  ApprovalFeedRunnerRequestSchema,
  type GlobalExecutionPolicy,
  type RunnerPrincipalSelector,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { CodingActionBroker, type AgentToolRequest } from '../src/agent-governance/action-broker.js';
import { AgentApprovalService } from '../src/agent-governance/approval-service.js';
import type { AgentApprovalRecord } from '../src/agent-governance/approval-store.js';
import { AgentPolicyService } from '../src/agent-governance/policy-service.js';
import { ApprovalRememberService, rememberChangeFor } from '../src/approval-feed/approval-remember.js';
import { ApprovalFeedService } from '../src/approval-feed/feed-service.js';
import { agentActionDetail, agentActionSource } from '../src/approval-feed/feed-sources.js';
import { editDiffSummary, lineCount } from '../src/agent-governance/edit-diff-summary.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { initializeNotificationSchema } from '../src/notifications/notification-schema.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, VERIFY_COMMAND } from './support/coding-policy.js';
import { disableNotifications, enableNotifications } from './support/notification-fixtures.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const T0 = Date.parse('2026-12-01T00:00:00Z');

const databases: DatabaseSync[] = [];
beforeEach(() => enableNotifications([]));
afterEach(() => {
  disableNotifications();
  for (const database of databases.splice(0)) database.close();
});

const withTest = (test: GlobalExecutionPolicy['defaults']['test'], extra: Partial<GlobalExecutionPolicy> = {}): GlobalExecutionPolicy => ({
  ...CODING_GLOBAL_POLICY,
  preset: 'safe-coding',
  allowedActionClasses: [...CODING_GLOBAL_POLICY.allowedActionClasses, 'package_install'],
  defaults: { ...CODING_GLOBAL_POLICY.defaults, test, package_install: { effect: 'require_approval', delegable: false } },
  ...extra
});

/** The test default needs approval but the owner delegated it to project rules. */
const DELEGATED = withTest({ effect: 'require_approval', delegable: true });
/** The test default needs approval and is not delegable. */
const NOT_DELEGATED = withTest({ effect: 'require_approval', delegable: false });
/** Tests are allowed globally; a project may still require approval for them. */
const ALLOWED = withTest({ effect: 'allow', delegable: false });
/** Tests always need approval, whatever a project says. */
const GLOBAL_MANDATORY = withTest({ effect: 'allow', delegable: false }, { mandatoryApproval: ['test'] });

type Audit = { action: string; subjectId: string; details: Record<string, string | number | boolean> };

function setup(global: GlobalExecutionPolicy, project?: Record<string, unknown>) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  initializeNotificationSchema(database);
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const audits: Audit[] = [];
  const resolvePrincipal = (selector: RunnerPrincipalSelector) => (selector.kind === 'owner' ? selector.ownerId : 'external');
  const policies = new AgentPolicyService({
    database, enabled: true, resolvePrincipal,
    projectState: (_principalId, projectId) => (projectId === CODING_PROJECT ? 'active' : 'unknown'),
    activeProjectIds: () => new Set([CODING_PROJECT]),
    audit: (_database, _principal, action, _type, subjectId, _generation, details) => { audits.push({ action, subjectId, details }); }
  });
  const policy = <T>(operation: string, input: Record<string, unknown>): T => {
    const response = policies.execute({ version: 1, principal: owner, operation, input });
    if (!response.ok) throw new Error(`${operation} failed: ${response.error.code} ${response.error.message}`);
    return response.data as T;
  };
  const save = (scope: 'global' | 'project', document: unknown) => {
    const target = scope === 'project' ? { projectId: CODING_PROJECT } : {};
    const current = policy<{ head: { version: number } | null }>('policy_get', { scope, ...target });
    const { weakeningDigest } = policy<{ weakeningDigest: string | null }>('policy_validate', { scope, document, ...target });
    policy('policy_put', { scope, document, ...target, expectedVersion: current.head?.version ?? 0, ...(weakeningDigest ? { confirmWeakening: true, weakeningDigest } : {}) });
  };
  save('global', global);
  if (project) save('project', project);
  const clock = { now: T0 };
  const broker = new CodingActionBroker({
    database,
    enabled: () => true,
    policies,
    presets: { isEnabled: true, boundPreset: (principalId, projectId) => policies.boundPreset(principalId, projectId) },
    workspaces: { generation: () => 1, repositoryCount: () => 1, repository: () => 'acme/widgets', project: () => ({ state: 'active', projectId: CODING_PROJECT }) },
    now: () => clock.now
  });
  const approvals = new AgentApprovalService({
    database, enabled: () => true, ttlSeconds: () => 3_600, resolvePrincipal,
    workflows: { wait: () => false, resume: () => false, fail: () => false },
    workspaceGeneration: () => 1,
    audit: (_database, _principal, action, _type, subjectId) => { audits.push({ action, subjectId, details: {} }); },
    now: () => clock.now
  });
  broker.useAgentApprovals({
    enabled: () => approvals.enabled,
    lift: (principalId, rootAgentId, stepKey, digest) => approvals.liftForAgent(principalId, rootAgentId, stepKey, digest),
    request: (input) => {
      const record = approvals.requestForAgent(input);
      return record ? { approvalId: record.approvalId } : null;
    }
  });
  const remember = new ApprovalRememberService({
    policies,
    approvals: {
      get: (approvalId) => approvals.store.get(approvalId),
      approve: (principalId, approvalId, digest) => approvals.decideFromFeed(principalId, approvalId, 'approve', digest),
      consume: (approvalId) => approvals.consumeAgentApproval(approvalId)
    },
    runs: broker
  });
  const feed = new ApprovalFeedService({
    resolvePrincipal,
    sources: [agentActionSource({
      list: (principalId, limit) => approvals.store.list(principalId, { limit }),
      get: (approvalId) => approvals.store.get(approvalId),
      decide: (principalId, approvalId, decision, digest) => approvals.decideFromFeed(principalId, approvalId, decision, digest),
      rememberable: (record) => remember.rememberable(record)
    })],
    remember,
    now: () => clock.now
  });
  const agentId = `agent_${'a'.repeat(24)}`;
  database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(agentId, OWNER);
  broker.admitInteractive({ ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, preset: 'safe-coding' });
  const tool = (toolInput: Record<string, unknown>): AgentToolRequest => ({
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, rootAgentId: agentId,
    requestId: `req-${Math.random()}`, operation: 'exec_run', toolInput,
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }, signal: new AbortController().signal
  });
  const ok = vi.fn(async (): Promise<RunnerResponse> => ({ ok: true, message: 'done', data: { exitCode: 0 }, truncated: false }));
  /** Holds the verify command and returns its pending approval. */
  const hold = async (): Promise<AgentApprovalRecord> => {
    const held = await broker.executeAgentTool(tool({ command: VERIFY_COMMAND }), ok);
    const approvalId = (held.data as { approvalId?: string } | undefined)?.approvalId;
    if (!approvalId) throw new Error(`no approval was requested: ${held.message}`);
    return approvals.store.get(approvalId)!;
  };
  const run = (request: Record<string, unknown>) => feed.execute({ version: 1, principal: owner, ...request });
  const projectHead = () => policy<{ head: { version: number; document: Record<string, unknown> } | null }>('policy_get', { scope: 'project', projectId: CODING_PROJECT }).head;
  return { database, policies, approvals, broker, feed, remember, audits, tool, ok, hold, run, projectHead, save, clock };
}

type Context = ReturnType<typeof setup>;
type Preview = { weakeningDigest: string; expectedVersion: number; changes: Array<{ path: string; after: string | null }>; weakenings: string[]; scopeWarning: string };

function preview(context: Context, approvalId: string): Preview {
  const response = context.run({ operation: 'approval_remember_preview', input: { approvalId } });
  if (!response.ok) throw new Error(`preview failed: ${response.error.code} ${response.error.message}`);
  return response.data as Preview;
}

function rememberDecide(context: Context, record: AgentApprovalRecord, confirmation: { expectedVersion: number; weakeningDigest: string }) {
  const remember = { expectedVersion: confirmation.expectedVersion, weakeningDigest: confirmation.weakeningDigest };
  return context.run({ operation: 'approval_feed_decide', input: { approvalId: record.approvalId, decision: 'approve', digest: record.descriptorDigest, remember } });
}

describe('Approve & Remember', () => {
  it('allows the class in the project when the global default is delegable, and decides the approval in the same write', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    expect(record.gate.reasonCode).toBe('RULE_REQUIRE_APPROVAL');
    expect(context.run({ operation: 'approval_feed_get', input: { approvalId: record.approvalId } })).toMatchObject({ ok: true, data: { item: { rememberable: true } } });
    const shown = preview(context, record.approvalId);
    expect(shown.expectedVersion).toBe(0);
    expect(shown.changes.map((change) => change.path)).toContain('rules.test');
    expect(shown.weakenings.length).toBeGreaterThan(0);
    expect(shown.scopeWarning).toMatch(/Every test action/u);

    const decided = rememberDecide(context, record, { expectedVersion: shown.expectedVersion, weakeningDigest: shown.weakeningDigest });
    expect(decided).toMatchObject({ ok: true, data: { item: { approvalId: record.approvalId, state: 'CONSUMED' }, rememberedRevisionId: expect.stringMatching(/^apr_[a-f0-9]{32}$/u) } });
    expect(context.projectHead()).toMatchObject({ version: 1, document: { rules: { test: 'allow' } } });
    const audit = context.audits.find((entry) => entry.action === 'agent_policy.updated' && entry.details.rememberedFrom === record.approvalId);
    expect(audit).toMatchObject({ subjectId: CODING_PROJECT, details: { scope: 'project', weakened: true } });
    expect(context.audits.map((entry) => entry.action)).toContain('agent.approval.approved');

    // The approval was used up by the remember itself: the rule replaces it, so it can never lift a call.
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('CONSUMED');
    // The run was moved to the remembered revision, so the rule does not stop it as a policy edit would:
    // the retried call and later identical calls run under the rule.
    const retried = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), context.ok);
    expect(retried.ok).toBe(true);
    expect((await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), context.ok)).ok).toBe(true);
    expect(context.ok).toHaveBeenCalledTimes(2);
  });

  it('still stops the run on a policy edit the remember did not make', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    context.save('project', { version: 1, hardDeny: ['package_install'] });
    const shown = preview(context, record.approvalId);
    expect(rememberDecide(context, record, shown)).toMatchObject({ ok: true });
    const refused = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), context.ok);
    expect(refused).toMatchObject({ ok: false, data: { reasonCode: 'POLICY_STALE' } });
    expect(context.ok).not.toHaveBeenCalled();
  });

  it('removes the class from the project mandatory approvals and keeps the project hard denies', async () => {
    const context = setup(ALLOWED, { version: 1, hardDeny: ['package_install'], mandatoryApproval: ['test', 'publish_branch'] });
    const record = await context.hold();
    expect(record.gate.reasonCode).toBe('PROJECT_MANDATORY_APPROVAL');
    const shown = preview(context, record.approvalId);
    expect(shown.expectedVersion).toBe(1);
    expect(shown.scopeWarning).toMatch(/no longer require approval for every test action/u);
    expect(rememberDecide(context, record, { expectedVersion: shown.expectedVersion, weakeningDigest: shown.weakeningDigest })).toMatchObject({ ok: true, data: { item: { state: 'CONSUMED' } } });
    expect(context.projectHead()?.document).toMatchObject({ hardDeny: ['package_install'], mandatoryApproval: ['publish_branch'] });
  });

  it('never remembers a global mandatory approval or a non-delegable default', async () => {
    for (const global of [GLOBAL_MANDATORY, NOT_DELEGATED]) {
      const context = setup(global);
      const record = await context.hold();
      expect(context.run({ operation: 'approval_feed_get', input: { approvalId: record.approvalId } })).toMatchObject({ ok: true, data: { item: { rememberable: false } } });
      expect(context.run({ operation: 'approval_remember_preview', input: { approvalId: record.approvalId } })).toMatchObject({ ok: false, error: { code: 'REMEMBER_NOT_ALLOWED' } });
      expect(rememberDecide(context, record, { expectedVersion: 0, weakeningDigest: 'a'.repeat(64) })).toMatchObject({ ok: false, error: { code: 'REMEMBER_NOT_ALLOWED' } });
      expect(context.approvals.store.get(record.approvalId)?.state).toBe('PENDING');
      expect(context.projectHead()).toBeNull();
    }
  });

  it('computes nothing for a deny, a platform rule or an advisor escalation', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    for (const gate of [
      { ...record.gate, decision: 'DENY' as const, reasonCode: 'GLOBAL_HARD_DENY' as const },
      { ...record.gate, reasonCode: 'MANDATORY_APPROVAL' as const },
      { ...record.gate, reasonCode: 'PLATFORM_PROTECTED_PATH' as const },
      { ...record.gate, reasonCode: 'ADVISOR_ESCALATED' as const },
      { ...record.gate, policy: { ...record.gate.policy, projectId: null } }
    ]) {
      expect(rememberChangeFor({ ...record, gate })).toBeNull();
    }
  });

  it('refuses a stale policy head and a changed weakening list, leaving the approval pending and the policy unchanged', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    const shown = preview(context, record.approvalId);
    // The owner edits the project policy elsewhere after the preview.
    context.save('project', { version: 1, hardDeny: ['package_install'] });
    expect(rememberDecide(context, record, shown)).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(rememberDecide(context, record, { expectedVersion: 1, weakeningDigest: shown.weakeningDigest })).toMatchObject({ ok: false, error: { code: 'CONFIRMATION_REQUIRED' } });
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('PENDING');
    expect(context.projectHead()).toMatchObject({ version: 1, document: { hardDeny: ['package_install'] } });
    expect(context.projectHead()?.document.rules).toBeUndefined();
  });

  it('rolls the policy write back when the approval decision is refused', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    const shown = preview(context, record.approvalId);
    // A digest that is not the approval's own fails the decision after the policy was written.
    const response = context.run({
      operation: 'approval_feed_decide',
      input: { approvalId: record.approvalId, decision: 'approve', digest: 'f'.repeat(64), remember: { expectedVersion: shown.expectedVersion, weakeningDigest: shown.weakeningDigest } }
    });
    expect(response).toMatchObject({ ok: false, error: { code: 'APPROVAL_STALE' } });
    expect(context.projectHead()).toBeNull();
    // The policy write and its audit share the savepoint that was rolled back.
    expect(context.database.prepare("SELECT COUNT(*) AS count FROM agent_policy_revisions WHERE scope = 'project'").get()).toEqual({ count: 0 });
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('PENDING');
  });

  it('leaves the approval pending when the policy write fails', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    const shown = preview(context, record.approvalId);
    const write = vi.spyOn(context.policies.store, 'put').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => rememberDecide(context, record, shown)).toThrow('disk full');
    write.mockRestore();
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('PENDING');
    expect(context.projectHead()).toBeNull();
  });

  it('accepts no client-supplied patch and only remembers an approve', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    const shown = preview(context, record.approvalId);
    const withPatch = ApprovalFeedRunnerRequestSchema.safeParse({
      version: 1, principal: owner, operation: 'approval_feed_decide',
      input: { approvalId: record.approvalId, decision: 'approve', digest: record.descriptorDigest, remember: { ...shown, document: { version: 1, rules: { test: 'allow' } } } }
    });
    expect(withPatch.success).toBe(false);
    const denied = context.run({ operation: 'approval_feed_decide', input: { approvalId: record.approvalId, decision: 'deny', digest: record.descriptorDigest, remember: { expectedVersion: shown.expectedVersion, weakeningDigest: shown.weakeningDigest } } });
    expect(denied).toMatchObject({ ok: false, error: { code: 'REMEMBER_NOT_ALLOWED' } });
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('PENDING');
  });

  it('refuses another principal\'s approval as not found', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    const other = context.feed.execute({ version: 1, principal: { kind: 'owner', ownerId: 'someone-else' }, operation: 'approval_remember_preview', input: { approvalId: record.approvalId } });
    expect(other).toMatchObject({ ok: false, error: { code: 'APPROVAL_NOT_FOUND' } });
  });

  it('pins a project recipe the gate held, for exactly the detected argv and manifest', async () => {
    const context = setup(DELEGATED);
    const record = await context.hold();
    const manifestDigest = 'e'.repeat(64);
    context.policies.recipes.observe(OWNER, 'acme/widgets', [{ name: 'test', argv: ['npm', 'run', 'test'], source: 'package.json', manifestDigest }]);
    const recipeRecord: AgentApprovalRecord = {
      ...record,
      descriptor: { ...record.descriptor, command: ['npm', 'run', 'test'], recipe: { name: 'test', manifestDigest } },
      gate: { ...record.gate, reasonCode: 'RECIPE_APPROVAL_REQUIRED' }
    };
    const change = rememberChangeFor(recipeRecord);
    expect(change).toEqual({ kind: 'recipe_pin', repository: 'acme/widgets', name: 'test', argv: ['npm', 'run', 'test'], manifestDigest });
    const shown = context.policies.previewRemember(OWNER, change!);
    expect(shown).toMatchObject({ expectedVersion: 0, projectId: null, changes: [{ path: 'recipes.test', before: null }] });
    const decide = vi.fn(() => 'decided');
    expect(() => context.policies.applyRemember(OWNER, change!, { expectedVersion: 0, weakeningDigest: 'a'.repeat(64) }, record.approvalId, decide)).toThrow();
    expect(context.policies.recipes.pin(OWNER, 'acme/widgets', 'test')).toBeNull();
    expect(context.policies.applyRemember(OWNER, change!, { expectedVersion: 0, weakeningDigest: shown.weakeningDigest }, record.approvalId, decide))
      .toEqual({ revisionId: null, result: 'decided' });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(context.policies.recipes.pin(OWNER, 'acme/widgets', 'test')).toEqual({ name: 'test', argv: ['npm', 'run', 'test'], manifestDigest });
    expect(context.audits.find((entry) => entry.action === 'task_recipe.approved')?.details.rememberedFrom).toBe(record.approvalId);
    // A recipe whose manifest changed since the approval was requested is not pinned from it.
    expect(() => context.policies.previewRemember(OWNER, { ...change!, manifestDigest: 'd'.repeat(64) } as NonNullable<typeof change>))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  });
  it('never remembers a coding workflow approval', async () => {
    const context = setup(DELEGATED);
    const agentRecord = await context.hold();
    const workflowRecord: AgentApprovalRecord = { ...agentRecord, subjectKind: 'workflow', workflowId: `wf_${'f'.repeat(32)}` };
    expect(context.remember.rememberable(workflowRecord)).toBe(false);
    const workflowRemember = new ApprovalRememberService({
      policies: context.policies,
      approvals: { get: () => workflowRecord, approve: vi.fn(), consume: vi.fn(() => true) }
    });
    const item = { approvalId: workflowRecord.approvalId } as Parameters<typeof workflowRemember.preview>[1];
    expect(() => workflowRemember.preview(OWNER, item)).toThrow(expect.objectContaining({ code: 'REMEMBER_NOT_ALLOWED', message: expect.stringMatching(/workflow approvals cannot be remembered/u) }));
    expect(() => workflowRemember.decide(OWNER, item, workflowRecord.descriptorDigest, { expectedVersion: 0, weakeningDigest: 'a'.repeat(64) }))
      .toThrow(expect.objectContaining({ code: 'REMEMBER_NOT_ALLOWED' }));
    expect(context.projectHead()).toBeNull();
  });

  it('delivers a decision made inside a transaction only after it committed, and drops one that was rolled back', async () => {
    const context = setup(DELEGATED);
    const delivered: string[] = [];
    context.approvals.onAgentDecision((record) => delivered.push(`${record.approvalId}:${record.state}`));
    const rolledBack = await context.hold();
    context.database.exec('BEGIN');
    context.approvals.decideFromFeed(OWNER, rolledBack.approvalId, 'approve', rolledBack.descriptorDigest);
    context.database.exec('ROLLBACK');
    context.approvals.flushDeferredNotifications();
    expect(delivered).toEqual([]);
    expect(context.approvals.store.get(rolledBack.approvalId)?.state).toBe('PENDING');

    context.database.exec('BEGIN');
    context.approvals.decideFromFeed(OWNER, rolledBack.approvalId, 'deny', rolledBack.descriptorDigest);
    context.approvals.flushDeferredNotifications();
    expect(delivered).toEqual([]);
    context.database.exec('COMMIT');
    context.approvals.flushDeferredNotifications();
    expect(delivered).toEqual([`${rolledBack.approvalId}:DENIED`]);
  });
});

describe('agent approval deadlines', () => {
  it('never lifts a held call with an approval after its deadline, even one approved in time', async () => {
    const context = setup(NOT_DELEGATED);
    const record = await context.hold();
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId: record.approvalId, decision: 'approve', digest: record.descriptorDigest } })).toMatchObject({ ok: true });
    context.clock.now = record.expiresAt;
    const late = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), context.ok);
    expect(late.ok).toBe(false);
    expect(context.ok).not.toHaveBeenCalled();
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('APPROVED');
    expect(context.approvals.store.consumeLive(record.approvalId, context.clock.now)).toBe(false);

    // Within the deadline the same approval lifts the identical call once.
    context.clock.now = record.expiresAt - 1;
    expect((await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), context.ok)).ok).toBe(true);
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('CONSUMED');
  });

  it('settles an approval that was never used before its deadline instead of leaving it APPROVED', async () => {
    const context = setup(NOT_DELEGATED);
    const record = await context.hold();
    expect(context.run({ operation: 'approval_feed_decide', input: { approvalId: record.approvalId, decision: 'approve', digest: record.descriptorDigest } })).toMatchObject({ ok: true });
    context.approvals.sweep();
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('APPROVED');
    context.clock.now = record.expiresAt;
    context.approvals.sweep();
    expect(context.approvals.store.get(record.approvalId)?.state).toBe('EXPIRED');
    expect(context.audits.some((entry) => entry.action === 'agent.approval.expired' && entry.subjectId === record.approvalId)).toBe(true);
  });
});

describe('owner-only detail of an agent approval', () => {
  it('adds the redacted argv, paths, payload hash and edit counts to the owner\'s get only', async () => {
    const context = setup(NOT_DELEGATED);
    const record = await context.hold();
    const got = context.run({ operation: 'approval_feed_get', input: { approvalId: record.approvalId } });
    expect(got).toMatchObject({
      ok: true,
      data: {
        item: { approvalId: record.approvalId },
        detail: { kind: 'agent_action', actionClass: 'test', repository: 'acme/widgets', command: VERIFY_COMMAND.split(' '), commandTokenCount: 2, payloadHash: record.contentDigest, diff: null }
      }
    });
    expect(record.contentDigest).toMatch(/^[a-f0-9]{64}$/u);
    // Lists never carry it, and neither does a principal other than the owner.
    const listed = context.run({ operation: 'approval_feed_list', input: {} });
    expect(JSON.stringify(listed)).not.toContain('"detail"');
    expect(JSON.stringify(listed)).not.toContain('test/run.mjs');
    const external = context.feed.execute({ version: 1, principal: { kind: 'external', issuer: 'https://issuer.example', subject: 'someone' }, operation: 'approval_feed_get', input: { approvalId: record.approvalId } });
    expect(JSON.stringify(external)).not.toContain('"detail"');
  });

  it('redacts credential-shaped argv tokens and bounds every list and string', () => {
    const base = { descriptor: { version: 1, actionClass: 'test', repository: 'acme/widgets', platformEffects: [] } } as unknown as AgentApprovalRecord;
    const many = Array.from({ length: 40 }, (_, index) => `arg${index}`);
    const record = {
      ...base,
      subjectKind: 'agent',
      contentDigest: 'b'.repeat(64),
      diff: { artifactId: null, files: 2, additions: 12, deletions: 3 },
      descriptor: {
        ...base.descriptor,
        command: ['curl', '-H', 'Authorization: Bearer abcdefghijklmnop', '--api-token', 'plain-secret-value', 'https://user:hunter2@example.com/x',
          'API_KEY=supersecretvalue', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'x'.repeat(500), ...many],
        paths: Array.from({ length: 60 }, (_, index) => `src/${'d'.repeat(400)}/${index}.ts`)
      }
    } as unknown as AgentApprovalRecord;
    const detail = agentActionDetail(record);
    expect(() => ApprovalAgentActionDetailSchema.parse(detail)).not.toThrow();
    const shown = JSON.stringify(detail);
    for (const secret of ['abcdefghijklmnop', 'plain-secret-value', 'hunter2', 'supersecretvalue', 'ghp_abcdefghijklmnopqrstuvwxyz0123']) expect(shown).not.toContain(secret);
    expect(detail.command.slice(0, 5)).toEqual(['curl', '-H', 'Authorization: Bearer [REDACTED]', '--api-token', '[REDACTED]']);
    expect(detail.command[5]).toBe('https://[REDACTED]@example.com/x');
    expect(detail.command).toHaveLength(APPROVAL_DETAIL_LIMITS.maxCommandTokens);
    expect(detail.commandTokenCount).toBe(49);
    expect(detail.command.every((token) => token.length <= APPROVAL_DETAIL_LIMITS.maxTokenChars)).toBe(true);
    expect(detail.paths).toHaveLength(APPROVAL_DETAIL_LIMITS.maxPaths);
    expect(detail.pathCount).toBe(60);
    expect(detail.paths.every((path) => path.length <= APPROVAL_DETAIL_LIMITS.maxPathChars)).toBe(true);
    expect(detail.diff).toEqual({ files: 2, additions: 12, deletions: 3 });
    expect(detail.payloadHash).toBe('b'.repeat(64));
  });

  it('redacts credentials passed through value flags, attached values and other authorization schemes', () => {
    const base = { descriptor: { version: 1, actionClass: 'test', repository: 'acme/widgets', platformEffects: [] } } as unknown as AgentApprovalRecord;
    const record = {
      ...base, subjectKind: 'agent', contentDigest: null, diff: { artifactId: null, files: null, additions: null, deletions: null },
      descriptor: {
        ...base.descriptor,
        command: ['curl', '-u', 'admin:hunter2', '--user', 'ops:letmein1', '--user=root:swordfish', 'mysql', '-pdbpass99',
          'sshpass', '-p', 'sshpass77', '-H', 'Authorization: token gho0123456789abcdef', 'git', '-c', 'http.extraHeader=Authorization: Digest qwertyuiop12']
      }
    } as unknown as AgentApprovalRecord;
    const detail = agentActionDetail(record);
    const shown = JSON.stringify(detail);
    for (const secret of ['hunter2', 'letmein1', 'swordfish', 'dbpass99', 'sshpass77', 'gho0123456789abcdef', 'qwertyuiop12']) expect(shown).not.toContain(secret);
    expect(detail.command).toEqual(['curl', '-u', '[REDACTED]', '--user', '[REDACTED]', '--user=[REDACTED]', 'mysql', '-p[REDACTED]',
      'sshpass', '-p', '[REDACTED]', '-H', 'Authorization: token [REDACTED]', 'git', '-c', 'http.extraHeader=Authorization: Digest [REDACTED]']);
  });

  it('counts the lines of a held edit without keeping its content', () => {
    expect(lineCount('')).toBe(0);
    expect(lineCount('a')).toBe(1);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(editDiffSummary('files_write', { path: 'src/a.ts', content: 'one\ntwo\nthree' })).toEqual({ artifactId: null, files: 1, additions: 3, deletions: null });
    expect(editDiffSummary('files_apply_patch', { path: 'src/a.ts', oldText: 'a\nb\n', newText: 'c\n' })).toEqual({ artifactId: null, files: 1, additions: 1, deletions: 2 });
    expect(editDiffSummary('files_write_batch', { files: [{ path: 'a', content: 'x\ny' }, { path: 'b', content: 'z' }] })).toEqual({ artifactId: null, files: 2, additions: 3, deletions: null });
    expect(editDiffSummary('exec_run', { command: 'ls' })).toEqual({ artifactId: null, files: null, additions: null, deletions: null });
  });
});
