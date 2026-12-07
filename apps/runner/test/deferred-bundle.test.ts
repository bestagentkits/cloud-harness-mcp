import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodingShipAction, GlobalExecutionPolicy, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
import { CodingActionBroker, type AgentToolRequest } from '../src/agent-governance/action-broker.js';
import { AgentApprovalService } from '../src/agent-governance/approval-service.js';
import {
  BUNDLE_LIMITS,
  bundleDigest,
  bundlePath,
  DeferredBundleService,
  hasOpenBundle,
  lineChanges,
  sha256Text
} from '../src/agent-governance/deferred-bundle.js';
import { ApprovalRememberService } from '../src/approval-feed/approval-remember.js';
import { agentActionSource } from '../src/approval-feed/feed-sources.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { InteractiveCodingDriver } from '../src/interactive-coding.js';
import { initializeNotificationSchema } from '../src/notifications/notification-schema.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, createPolicyService, VERIFY_COMMAND } from './support/coding-policy.js';
import { disableNotifications, enableNotifications } from './support/notification-fixtures.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const AGENT = `agent_${'a'.repeat(24)}`;
const T0 = Date.parse('2026-12-01T00:00:00Z');

/** Edits and tests need the owner's approval under the safe-coding preset; reads are allowed. */
const EDITS_NEED_APPROVAL: GlobalExecutionPolicy = {
  ...CODING_GLOBAL_POLICY,
  preset: 'safe-coding',
  defaults: {
    ...CODING_GLOBAL_POLICY.defaults,
    edit: { effect: 'require_approval', delegable: false },
    test: { effect: 'require_approval', delegable: false }
  }
};

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const databases: DatabaseSync[] = [];
beforeEach(() => enableNotifications([]));
afterEach(() => {
  disableNotifications();
  for (const database of databases.splice(0)) database.close();
});

/** An in-memory checkout behind the executor: the only place a write can land. */
function checkout(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial));
  const writes: Array<{ operation: string; input: Record<string, unknown> }> = [];
  const read = (input: Record<string, unknown>): RunnerResponse => {
    const content = files.get(String(input.path));
    if (content === undefined) {
      const message = `ENOENT: no such file or directory, ${String(input.path)}`;
      return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
    }
    return { ok: true, message: 'read', data: { content, sha256: sha(content), eof: true, binary: false }, truncated: false };
  };
  const writeBatch = (input: Record<string, unknown>): RunnerResponse => {
    writes.push({ operation: 'files_write_batch', input });
    const batch = input.files as Array<{ path: string; content: string; expectedSha256?: string; createOnly?: boolean }>;
    for (const file of batch) {
      const current = files.get(file.path);
      // As the worker does: a create-only entry whose path exists refuses the whole batch.
      if (file.createOnly === true && current !== undefined) {
        const message = `file ${file.path} already exists and createOnly refuses to replace it`;
        return { ok: false, message, error: { code: 'CONFLICT', message, retryable: false }, truncated: false };
      }
      if (file.expectedSha256 !== undefined && (current === undefined || sha(current) !== file.expectedSha256)) {
        return { ok: false, message: 'file changed since it was read', error: { code: 'CONFLICT', message: 'file changed since it was read', retryable: false }, truncated: false };
      }
    }
    for (const file of batch) files.set(file.path, file.content);
    const results = batch.map((file) => ({ path: file.path, ...(file.createOnly === true ? { createOnly: true } : {}) }));
    return { ok: true, message: 'written', data: { totalFiles: batch.length, files: results }, truncated: false };
  };
  const execute = async (operation: string, input: Record<string, unknown>): Promise<RunnerResponse> => {
    if (operation === 'files_read') return read(input);
    if (operation === 'files_write_batch') return writeBatch(input);
    writes.push({ operation, input });
    if (operation === 'files_write' || operation === 'files_apply_patch') files.set(String(input.path), String(input.content ?? ''));
    return { ok: true, message: 'done', data: { exitCode: 0 }, truncated: false };
  };
  return { files, writes, execute };
}

function setup(options: { deferEnabled?: boolean; initial?: Record<string, string>; ship?: CodingShipAction } = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  initializeNotificationSchema(database);
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner);
  policies.saveGlobal(options.ship ? { ...EDITS_NEED_APPROVAL, preset: 'ship-pr' } : EDITS_NEED_APPROVAL);
  const clock = { now: T0 };
  let approvalsEnabled = true;
  let deferEnabled = options.deferEnabled ?? true;
  let workspaceGeneration = 1;
  /** Every trace span the broker emits; spans carry identifiers only. */
  const spans: unknown[] = [];
  const broker = new CodingActionBroker({
    database,
    enabled: () => true,
    traces: { action: (key, event) => { spans.push({ key, event }); return null; } },
    policies: policies.service,
    presets: { isEnabled: true, boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId) },
    workspaces: { generation: () => workspaceGeneration, repositoryCount: () => 1, repository: () => 'acme/widgets', project: () => ({ state: 'active', projectId: CODING_PROJECT }) },
    now: () => clock.now
  });
  const audits: string[] = [];
  const auditDetails: Array<{ action: string; details: unknown }> = [];
  const approvals = new AgentApprovalService({
    database,
    enabled: () => approvalsEnabled,
    ttlSeconds: () => 3_600,
    resolvePrincipal: (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'),
    workflows: { wait: () => false, resume: () => false, fail: () => false },
    workspaceGeneration: () => workspaceGeneration,
    audit: (_database, _principal, action, _type, _id, _generation, details) => {
      audits.push(action);
      auditDetails.push({ action, details });
    },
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
  const disk = checkout(options.initial ?? { 'src/app.ts': 'export const a = 1;\n' });
  const bundles = new DeferredBundleService({
    database,
    broker,
    enabled: () => deferEnabled,
    approvals: {
      enabled: () => approvals.enabled,
      get: (approvalId) => approvals.store.get(approvalId),
      request: (input, hold) => approvals.requestBundle(input, hold),
      consume: (approvalId) => approvals.consumeBundle(approvalId),
      stale: (approvalId, reason) => { approvals.staleBundle(approvalId, reason); },
      cancel: (approvalId) => { approvals.expireAgentApproval(approvalId, 'AGENT_CANCELLED'); }
    },
    execute: async (_owner, operation, input) => await disk.execute(operation, input),
    workspaceGeneration: () => workspaceGeneration,
    now: () => clock.now
  });
  broker.useAgentDeferrals({ stage: async (request) => await bundles.stage(request) });
  const engineCalls: string[] = [];
  const driver = new InteractiveCodingDriver({
    database, broker, bundles, now: () => clock.now,
    execute: async (_owner, operation) => {
      engineCalls.push(operation);
      return { ok: true, data: {} };
    }
  });
  const remember = new ApprovalRememberService({
    policies: policies.service,
    approvals: {
      get: (approvalId) => approvals.store.get(approvalId),
      approve: (principalId, approvalId, digest) => approvals.decideFromFeed(principalId, approvalId, 'approve', digest),
      consume: (approvalId) => approvals.consumeAgentApproval(approvalId)
    },
    runs: broker
  });
  const feed = agentActionSource({
    list: (principalId, limit) => approvals.store.list(principalId, { limit }),
    get: (approvalId) => approvals.store.get(approvalId),
    decide: (principalId, approvalId, decision, digest) => approvals.decideFromFeed(principalId, approvalId, decision, digest),
    rememberable: (record) => remember.rememberable(record),
    bundle: (record) => bundles.detail(record)
  });
  database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(AGENT, OWNER);
  const binding = broker.admitInteractive({
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId: AGENT, agentGeneration: 1,
    ...(options.ship ? { preset: 'ship-pr', ship: options.ship } : { preset: 'safe-coding' })
  });
  /** The agent's proxy executor: every call that reaches it is recorded, reads are served from the checkout. */
  const inner = vi.fn(async (request: AgentToolRequest) => await disk.execute(request.operation, request.toolInput));
  const call = async (operation: AgentToolRequest['operation'], toolInput: Record<string, unknown>) => await broker.executeAgentTool({
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId: AGENT, agentGeneration: 1, rootAgentId: AGENT,
    requestId: `req-${Math.random()}`, operation, toolInput: { workspaceId: WORKSPACE, ...toolInput },
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }, signal: new AbortController().signal
  }, inner);
  const run = () => database.prepare('SELECT state, approval_id, error_code, coding_phase FROM interactive_coding_runs WHERE id = ?')
    .get(binding.workflowId) as { state: string; approval_id: string | null; error_code: string | null; coding_phase: string };
  const agentEnds = (status = 'SUCCEEDED') => database.prepare('UPDATE agents SET status = ? WHERE id = ?').run(status, AGENT);
  const pendingBundle = () => approvals.store.get(run().approval_id!)!;
  /** Agent finishes, driver asks the owner for the bundle. */
  const finish = async () => {
    agentEnds();
    await driver.tick();
    return pendingBundle();
  };
  const approve = (approvalId: string) => feed.decide!(OWNER, approvalId, 'approve', approvals.store.get(approvalId)!.descriptorDigest, clock.now);
  const innerOperations = () => inner.mock.calls.map(([request]) => request.operation);
  return {
    database, broker, approvals, bundles, driver, feed, policies, clock, audits, auditDetails, spans, disk, binding, inner, call, run, agentEnds, finish, approve,
    innerOperations, engineCalls, pendingBundle,
    setApprovalsEnabled: (value: boolean) => { approvalsEnabled = value; },
    setDeferEnabled: (value: boolean) => { deferEnabled = value; },
    setWorkspaceGeneration: (value: number) => { workspaceGeneration = value; }
  };
}

const dataOf = (result: RunnerResponse) => result.data as Record<string, unknown>;

describe('review bundles: staging held edits', () => {
  it('stages a held edit in runner state and lets the agent continue; nothing reaches the executor or the checkout', async () => {
    const context = setup();
    const result = await context.call('files_write', { path: 'src/app.ts', content: 'export const a = 2;\n' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/^ACTION_DEFERRED:/u);
    expect(dataOf(result)).toMatchObject({ deferred: true, bundleEntryCount: 1, decision: 'REQUIRE_APPROVAL' });
    expect(dataOf(result).approvalId).toBeUndefined();
    // A patch on top of the staged content and a new file in one batch stage too.
    expect((await context.call('files_apply_patch', { path: 'src/app.ts', oldText: '2', newText: '3' })).message).toMatch(/^ACTION_DEFERRED:/u);
    const batch = await context.call('files_write_batch', { files: [{ path: 'src/new.ts', content: 'new\n' }] });
    expect(dataOf(batch)).toMatchObject({ bundleEntryCount: 2 });

    // The executor only served reads; the checkout is untouched.
    expect(new Set(context.innerOperations())).toEqual(new Set(['files_read']));
    expect(context.disk.writes).toEqual([]);
    expect(context.disk.files.get('src/app.ts')).toBe('export const a = 1;\n');
    expect(context.disk.files.has('src/new.ts')).toBe(false);
    // The bytes live only in the runner's state database, keyed by the runner-held run id.
    const staged = context.bundles.store.list(context.binding.workflowId);
    expect(staged.map((entry) => [entry.path, entry.content, entry.baseSha256])).toEqual([
      ['src/app.ts', 'export const a = 3;\n', sha('export const a = 1;\n')],
      ['src/new.ts', 'new\n', null]
    ]);
    // No per-call approval was opened and the run keeps going.
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM agent_action_approvals').get()).toEqual({ count: 0 });
    expect(context.run().state).toBe('RUNNING');
    expect(hasOpenBundle(context.database, OWNER, WORKSPACE)).toBe(true);
  });

  it('keeps the agent\'s createOnly when staging: a file on disk is a conflict and nothing is staged', async () => {
    const context = setup();
    const refused = await context.call('files_write_batch', { files: [
      { path: 'src/fresh.ts', content: 'fresh\n', createOnly: true },
      { path: 'src/app.ts', content: 'replaced\n', createOnly: true }
    ] });
    expect(refused.error?.code).toBe('CONFLICT');
    expect(refused.error?.message).toContain('src/app.ts already exists');
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    expect(context.disk.writes).toEqual([]);
  });

  it('keeps the agent\'s createOnly when staging: a path the run already staged is a conflict', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/new.ts', content: 'first\n' });
    const refused = await context.call('files_write_batch', { files: [{ path: 'src/new.ts', content: 'second\n', createOnly: true }] });
    expect(refused.error?.code).toBe('CONFLICT');
    expect(context.bundles.store.list(context.binding.workflowId).map((entry) => [entry.path, entry.content])).toEqual([['src/new.ts', 'first\n']]);
    // An absent path that nothing staged is still created create-only at apply.
    const accepted = await context.call('files_write_batch', { files: [{ path: 'src/other.ts', content: 'other\n', createOnly: true }] });
    expect(accepted.message).toMatch(/^ACTION_DEFERRED:/u);
    expect(context.bundles.store.list(context.binding.workflowId).map((entry) => entry.path)).toEqual(['src/new.ts', 'src/other.ts']);
  });

  it('applies the tool fences to staged content: a stale expectedSha256 or an ambiguous patch is a conflict', async () => {
    const context = setup({ initial: { 'src/app.ts': 'x\nx\n' } });
    const conflict = await context.call('files_write', { path: 'src/app.ts', content: 'y', expectedSha256: 'f'.repeat(64) });
    expect(conflict.error?.code).toBe('CONFLICT');
    const ambiguous = await context.call('files_apply_patch', { path: 'src/app.ts', oldText: 'x', newText: 'z' });
    expect(ambiguous.error?.code).toBe('CONFLICT');
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    // The fence follows the staged bytes, as the agent would see them after its own earlier edit.
    await context.call('files_write', { path: 'src/app.ts', content: 'one\n' });
    expect((await context.call('files_write', { path: 'src/app.ts', content: 'two\n', expectedSha256: sha('one\n') })).message).toMatch(/^ACTION_DEFERRED:/u);
  });

  it('never defers a hard deny or a command', async () => {
    const context = setup();
    // A CI definition under a capability preset is a hard deny.
    const denied = await context.call('files_write', { path: '.github/workflows/ci.yml', content: 'on: push\n' });
    expect(denied.message).toMatch(/^ACTION_DENIED:/u);
    // A class the policy hard-denies is refused, not staged.
    context.policies.saveGlobal({ ...EDITS_NEED_APPROVAL, hardDeny: ['edit'], allowedActionClasses: EDITS_NEED_APPROVAL.allowedActionClasses.filter((name) => name !== 'edit') });
    const hard = await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    expect(hard.message).toMatch(/^ACTION_DENIED:/u);
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);

    // A held command is asked for per call (and parks the agent), never staged.
    const fresh = setup();
    const command = await fresh.call('exec_run', { command: VERIFY_COMMAND });
    expect(command.message).toMatch(/^ACTION_REQUIRES_APPROVAL:/u);
    expect(dataOf(command).approvalId).toMatch(/^apv_/u);
    expect(fresh.bundles.hasEntries(fresh.binding.workflowId)).toBe(false);
    expect(fresh.innerOperations()).toEqual([]);
  });

  it('asks per call again with the defer kill switch off or approvals off', async () => {
    const off = setup({ deferEnabled: false });
    const held = await off.call('files_write', { path: 'src/app.ts', content: 'x' });
    expect(held.message).toMatch(/^ACTION_REQUIRES_APPROVAL:/u);
    expect(dataOf(held).approvalId).toMatch(/^apv_/u);
    expect(off.bundles.hasEntries(off.binding.workflowId)).toBe(false);

    const noApprovals = setup();
    noApprovals.setApprovalsEnabled(false);
    const refused = await noApprovals.call('files_write', { path: 'src/app.ts', content: 'x' });
    expect(refused.message).toMatch(/^ACTION_REQUIRES_APPROVAL:/u);
    expect(dataOf(refused).approvalId).toBeUndefined();
    expect(noApprovals.bundles.hasEntries(noApprovals.binding.workflowId)).toBe(false);
  });

  it('bounds a bundle and refuses paths that leave the checkout', async () => {
    expect(bundlePath('../etc/passwd')).toBeNull();
    expect(bundlePath('/abs')).toBeNull();
    expect(bundlePath('./src//a.ts')).toBe('src/a.ts');
    const context = setup({ initial: {} });
    const files = Array.from({ length: BUNDLE_LIMITS.maxEntries }, (_, index) => ({ path: `src/f${index}.ts`, content: 'x' }));
    expect(dataOf(await context.call('files_write_batch', { files }))).toMatchObject({ bundleEntryCount: BUNDLE_LIMITS.maxEntries });
    // One more distinct path exceeds the bound: the ordinary per-call ask applies instead, and the checkout
    // is not even read for it.
    const reads = context.inner.mock.calls.length;
    const over = await context.call('files_write', { path: 'src/over.ts', content: 'x' });
    expect(over.message).toMatch(/^ACTION_REQUIRES_APPROVAL:/u);
    expect(context.inner.mock.calls.length).toBe(reads);
    expect(context.bundles.store.list(context.binding.workflowId)).toHaveLength(BUNDLE_LIMITS.maxEntries);
  });
});

describe('review bundles: the owner decides once at finalize', () => {
  it('shows one bundle item with a bounded diff summary, then applies exactly the approved bytes once', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'export const a = 2;\nexport const b = 3;\n' });
    await context.call('files_write', { path: 'src/new.ts', content: 'one\ntwo\n' });
    const record = await context.finish();
    expect(context.run()).toMatchObject({ state: 'WAITING_FOR_HUMAN', approval_id: record.approvalId });
    expect(record).toMatchObject({ state: 'PENDING', subjectKind: 'agent', stepKey: `bundle:${context.binding.workflowId}` });
    const entries = context.bundles.store.list(context.binding.workflowId);
    expect(record.descriptorDigest).toBe(bundleDigest(context.binding.workflowId, entries));
    expect(record.contentDigest).toBe(record.descriptorDigest);
    expect(context.audits).toContain('agent.approval.requested');

    const items = context.feed.list(OWNER, context.clock.now);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'agent_action', state: 'PENDING', decidable: true, rememberable: false, digest: record.descriptorDigest,
      title: 'Review bundle: 2 deferred edits (+4 -1)'
    });
    expect(items[0]!.summary).toMatch(/staged 2 held edits outside the checkout in acme\/widgets/u);
    const detail = context.feed.detail!(OWNER, record.approvalId)!;
    expect(detail.bundle).toEqual({
      entryCount: 2,
      entries: [
        {
          path: 'src/app.ts', created: false, additions: 2, deletions: 1,
          preview: { state: 'shown', truncated: false, text: '@@ -1,1 +1,2 @@\n-export const a = 1;\n+export const a = 2;\n+export const b = 3;' }
        },
        {
          path: 'src/new.ts', created: true, additions: 2, deletions: 0,
          preview: { state: 'shown', truncated: false, text: '@@ -0,0 +1,2 @@\n+one\n+two' }
        }
      ]
    });
    // Another principal sees nothing.
    expect(context.feed.detail!('someone-else', record.approvalId)).toBeNull();

    context.approve(record.approvalId);
    await context.driver.tick(); // resumes the run
    await context.driver.tick(); // applies the bundle and completes
    expect(context.disk.writes).toHaveLength(1);
    expect(context.disk.writes[0]!.input).toMatchObject({
      workspaceId: WORKSPACE, atomic: true,
      files: [
        { path: 'src/app.ts', content: 'export const a = 2;\nexport const b = 3;\n', expectedSha256: sha('export const a = 1;\n') },
        { path: 'src/new.ts', content: 'one\ntwo\n' }
      ]
    });
    expect(context.disk.files.get('src/app.ts')).toBe('export const a = 2;\nexport const b = 3;\n');
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('CONSUMED');
    expect(context.run()).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE' });
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    // Every applied entry has an APPLIED runner receipt naming the bundle approval.
    const receipts = context.database.prepare("SELECT state, origin FROM coding_actions WHERE idempotency_key LIKE 'bundle:%'").all();
    expect(receipts).toEqual([{ state: 'APPLIED', origin: 'runner' }, { state: 'APPLIED', origin: 'runner' }]);

    // Single use: a second approve is refused and nothing is written again.
    expect(() => context.approve(record.approvalId)).toThrow(/already decided/u);
    await context.driver.tick();
    expect(context.disk.writes).toHaveLength(1);
  });

  it('discards the entries and fails the run on a deny', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    const record = await context.finish();
    context.feed.decide!(OWNER, record.approvalId, 'deny', record.descriptorDigest, context.clock.now);
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_DENIED' });
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    expect(context.disk.writes).toEqual([]);
    expect(hasOpenBundle(context.database, OWNER, WORKSPACE)).toBe(false);
  });

  it('refuses the agent: no agent call lifts a bundle approval, and only the owner principal can decide', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    const record = await context.finish();
    expect(() => context.approvals.decideFromFeed('external', record.approvalId, 'approve', record.descriptorDigest)).toThrow(/not found/u);
    expect(() => context.feed.decide!('external', record.approvalId, 'approve', record.descriptorDigest, context.clock.now)).toThrow(/not found/u);
    context.approve(record.approvalId);
    // The agent's step key never matches the bundle's, so an identical agent call is not lifted by it.
    expect(context.approvals.liftForAgent(OWNER, AGENT, record.stepKey, record.descriptorDigest)).toBeNull();
    const retried = await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    expect(retried.ok).toBe(false);
    expect(context.disk.writes).toEqual([]);
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('APPROVED');
  });

  it('applies nothing and reports APPROVAL_STALE when a file moved under the bundle', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    const record = await context.finish();
    context.approve(record.approvalId);
    context.disk.files.set('src/app.ts', 'changed by someone else');
    await context.driver.tick();
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.disk.writes).toEqual([]);
    expect(context.disk.files.get('src/app.ts')).toBe('changed by someone else');
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('EXPIRED');
    expect(context.audits).toContain('agent.approval.stale');
  });

  it('writes a created entry create-only, so a file that appears after the drift check stays and nothing is written', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'edited' });
    await context.call('files_write', { path: 'src/new.ts', content: 'created by the agent' });
    const record = await context.finish();
    context.approve(record.approvalId);
    // Another writer creates the new path after apply observed it absent and before the batch lands.
    const original = context.disk.execute;
    context.disk.execute = async (operation, input) => {
      if (operation === 'files_write_batch') context.disk.files.set('src/new.ts', 'created by the owner');
      return await original(operation, input);
    };
    await context.driver.tick();
    await context.driver.tick();
    expect(context.disk.writes).toHaveLength(1);
    expect(context.disk.writes[0]!.input.files).toEqual([
      { path: 'src/app.ts', content: 'edited', expectedSha256: sha('export const a = 1;\n') },
      { path: 'src/new.ts', content: 'created by the agent', createOnly: true }
    ]);
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.disk.files.get('src/new.ts')).toBe('created by the owner');
    expect(context.disk.files.get('src/app.ts')).toBe('export const a = 1;\n');
  });

  it('fails closed as APPROVAL_STALE when the executor does not confirm a create-only write', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/new.ts', content: 'created by the agent' });
    const record = await context.finish();
    context.approve(record.approvalId);
    // A worker older than createOnly ignores the flag, writes anyway and echoes nothing.
    const original = context.disk.execute;
    context.disk.execute = async (operation, input) => {
      if (operation !== 'files_write_batch') return await original(operation, input);
      context.disk.writes.push({ operation, input });
      for (const file of input.files as Array<{ path: string; content: string }>) context.disk.files.set(file.path, file.content);
      return { ok: true, message: 'written', data: { files: (input.files as Array<{ path: string }>).map((file) => ({ path: file.path, status: 'created' })) }, truncated: false };
    };
    await context.driver.tick();
    await context.driver.tick();
    expect(context.disk.writes).toHaveLength(1);
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'CONSUMED_CREATE_ONLY_UNVERIFIED' }) });
    expect(context.database.prepare("SELECT state, outcome_json FROM coding_actions WHERE idempotency_key LIKE 'bundle:%'").all())
      .toEqual([{ state: 'APPLIED', outcome_json: expect.stringContaining('CREATE_ONLY_UNVERIFIED') }]);
  });

  it('applies nothing when the staged bytes no longer match the approved digest', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    const record = await context.finish();
    context.approve(record.approvalId);
    context.database.prepare("UPDATE agent_deferred_entries SET content = 'tampered', content_sha256 = ?").run(sha256Text('tampered'));
    await context.driver.tick();
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.disk.writes).toEqual([]);
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('EXPIRED');
  });

  it('applies nothing when the live gate now denies an entry', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    const record = await context.finish();
    context.approve(record.approvalId);
    context.policies.saveGlobal({ ...EDITS_NEED_APPROVAL, hardDeny: ['edit'], allowedActionClasses: EDITS_NEED_APPROVAL.allowedActionClasses.filter((name) => name !== 'edit') });
    await context.driver.tick();
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.disk.writes).toEqual([]);
  });

  it('fails the run as APPROVALS_DISABLED when approvals are off at finalize, and expires a bundle that is no longer decidable', async () => {
    const off = setup();
    await off.call('files_write', { path: 'src/app.ts', content: 'x' });
    off.setApprovalsEnabled(false);
    off.agentEnds();
    await off.driver.tick();
    expect(off.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVALS_DISABLED' });
    expect(off.bundles.hasEntries(off.binding.workflowId)).toBe(false);

    const expiring = setup();
    await expiring.call('files_write', { path: 'src/app.ts', content: 'x' });
    const record = await expiring.finish();
    expiring.clock.now += 3_600_001;
    expiring.approvals.sweep();
    expect(expiring.approvals.store.get(record.approvalId)!.state).toBe('EXPIRED');
    await expiring.driver.tick();
    expect(expiring.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_EXPIRED' });
    expect(expiring.disk.writes).toEqual([]);
  });

  it('withdraws a pending bundle and drops its bytes when the run ends without it', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    const record = await context.finish();
    expect(context.broker.failInteractiveRun(OWNER, WORKSPACE, AGENT, 1, 'AGENT_CANCELLED')).toBe(true);
    await context.driver.tick();
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('EXPIRED');
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    expect(hasOpenBundle(context.database, OWNER, WORKSPACE)).toBe(false);
  });

  it('completes a run with nothing staged without asking the owner', async () => {
    const context = setup();
    context.agentEnds();
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'COMPLETED' });
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM agent_action_approvals').get()).toEqual({ count: 0 });
  });
});

describe('review bundle digest and diff counts', () => {
  it('binds every path, base and content hash and gate decision regardless of order', () => {
    const a = { path: 'a', baseSha256: null, contentSha256: sha('1'), gateFingerprint: sha('g1'), gateReason: 'POLICY_REQUIRES_APPROVAL' };
    const b = { path: 'b', baseSha256: sha('0'), contentSha256: sha('2'), gateFingerprint: sha('g2'), gateReason: 'POLICY_REQUIRES_APPROVAL' };
    expect(bundleDigest('run', [a, b])).not.toBe(bundleDigest('run', [a, { ...b, gateFingerprint: sha('g3') }]));
    expect(bundleDigest('run', [a, b])).not.toBe(bundleDigest('run', [a, { ...b, gateReason: 'OTHER' }]));
    expect(bundleDigest('run', [a, b])).toBe(bundleDigest('run', [b, a]));
    expect(bundleDigest('run', [a, b])).not.toBe(bundleDigest('run', [a, { ...b, contentSha256: sha('3') }]));
    expect(bundleDigest('run', [a, b])).not.toBe(bundleDigest('run', [a, { ...b, baseSha256: null }]));
    expect(bundleDigest('run', [a, b])).not.toBe(bundleDigest('other', [a, b]));
    expect(bundleDigest('run', [a, b])).not.toBe(bundleDigest('run', [a]));
  });

  it('counts added and removed lines without content', () => {
    expect(lineChanges('a\nb\n', 'a\nc\n')).toEqual({ additions: 1, deletions: 1 });
    expect(lineChanges(null, 'a\nb\n')).toMatchObject({ deletions: null });
    expect(lineChanges('', 'x')).toEqual({ additions: 1, deletions: 0 });
  });
});

type Context = ReturnType<typeof setup>;

const RETRY_MS = 5_000;

/** The owner approves the pending bundle and the driver resumes the run. */
async function approveAndResume(context: Context) {
  const record = await context.finish();
  context.approve(record.approvalId);
  await context.driver.tick();
  return record;
}

/** Rebinds a stored gate column and re-signs the approval over it, as if the owner had approved that gate. */
function rebindGate(context: Context, approvalId: string, column: 'gate_fingerprint' | 'gate_reason', value: string) {
  context.database.prepare(`UPDATE agent_deferred_entries SET ${column} = ?`).run(value);
  const digest = bundleDigest(context.binding.workflowId, context.bundles.store.list(context.binding.workflowId));
  context.database.prepare('UPDATE agent_action_approvals SET descriptor_digest = ?, content_digest = ? WHERE approval_id = ?').run(digest, digest, approvalId);
}

/** Holds the first read of `path` until released, so another call can stage meanwhile. */
function holdRead(context: Context, path: string) {
  const original = context.inner.getMockImplementation()!;
  let held = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  context.inner.mockImplementation(async (request) => {
    if (!held && request.operation === 'files_read' && request.toolInput.path === path) {
      held = true;
      await gate;
    }
    return await original(request);
  });
  return { held: () => held, release: () => release() };
}

/** Every row of every table except the staged entries, as text. */
function stateOutsideBundle(context: Context): string {
  const tables = context.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'agent_deferred_entries'").all() as { name: string }[];
  return tables.map(({ name }) => JSON.stringify(context.database.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
}

describe('review bundles: gate binding at request and apply', () => {
  it('binds each entry\'s live gate decision into the digest and records the strictest as the gate', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'two\n' });
    await context.call('files_write', { path: 'src/new.ts', content: 'new\n' });
    const record = await context.finish();
    const entries = context.bundles.store.list(context.binding.workflowId);
    for (const entry of entries) {
      expect(entry.gateFingerprint).toMatch(/^[a-f0-9]{64}$/u);
      expect(entry.gateReason).toEqual(expect.any(String));
    }
    expect(record.descriptorDigest).toBe(bundleDigest(context.binding.workflowId, entries));
    expect(record.gate.decision).toBe('REQUIRE_APPROVAL');
  });

  it('lifts an entry only for the gate fingerprint and reason code the owner approved', async () => {
    for (const [column, value] of [['gate_fingerprint', 'f'.repeat(64)], ['gate_reason', 'SOMETHING_ELSE']] as const) {
      const context = setup();
      await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
      const record = await approveAndResume(context);
      rebindGate(context, record.approvalId, column, value);
      await context.driver.tick();
      expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
      expect(context.disk.writes).toEqual([]);
      expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'GATE_CHANGED' }) });
    }
  });
});

describe('review bundles: an ALLOW at apply', () => {
  it('applies an entry the live gate now allows, but not one held for another reason', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    const record = await approveAndResume(context);
    const decide = context.policies.service.decide.bind(context.policies.service);
    vi.spyOn(context.policies.service, 'decide').mockImplementation(async (...args) => ({ ...await decide(...args), decision: 'ALLOW', reasonCode: 'POLICY_ALLOWED' }));
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'COMPLETED' });
    expect(context.disk.files.get('src/app.ts')).toBe('staged');
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('CONSUMED');

    const held = setup();
    await held.call('files_write', { path: 'src/app.ts', content: 'staged' });
    await approveAndResume(held);
    const heldDecide = held.policies.service.decide.bind(held.policies.service);
    vi.spyOn(held.policies.service, 'decide').mockImplementation(async (...args) => ({ ...await heldDecide(...args), reasonCode: 'ANOTHER_HOLD' }));
    await held.driver.tick();
    expect(held.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(held.disk.writes).toEqual([]);
  });
});

describe('review bundles: ship runs', () => {
  it('parks a held edit of a run that ships and asks for it, instead of staging it', async () => {
    const context = setup({ ship: { verifyCommand: VERIFY_COMMAND, baseBranch: 'main' } });
    expect(context.binding.coding).not.toBeNull();
    const held = await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    expect(held.message).toMatch(/^ACTION_REQUIRES_APPROVAL:/u);
    const approvalId = dataOf(held).approvalId as string;
    expect(approvalId).toMatch(/^apv_/u);
    expect(context.approvals.store.get(approvalId)!.stepKey).toMatch(/^agent:/u);
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    expect(context.disk.writes).toEqual([]);
  });
});

describe('review bundles: failure handling at apply', () => {
  it('fails as APPROVALS_DISABLED when approvals are turned off after the approve, spending nothing', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    const record = await approveAndResume(context);
    context.setApprovalsEnabled(false);
    expect(context.approvals.consumeBundle(record.approvalId)).toBe(false);
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVALS_DISABLED' });
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('APPROVED');
    expect(context.disk.writes).toEqual([]);
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
  });

  it('applies nothing when the workspace generation changed after the approve', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    await approveAndResume(context);
    context.setWorkspaceGeneration(2);
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.disk.writes).toEqual([]);
    expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'WORKSPACE_CHANGED' }) });
  });

  it('reports an approval that lapsed before it was spent as APPROVAL_EXPIRED', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    const record = await approveAndResume(context);
    // The deadline passes between the owner's approve and the apply; nothing swept it yet.
    context.database.prepare('UPDATE agent_action_approvals SET expires_at = ? WHERE approval_id = ?').run(context.clock.now - 1, record.approvalId);
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_EXPIRED' });
    expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'NOT_LIVE' }) });
    expect(context.disk.writes).toEqual([]);
  });

  it('finishes a write that landed before the call failed on a later pass, writing nothing twice', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    const record = await approveAndResume(context);
    const original = context.disk.execute;
    context.disk.execute = async (operation, input) => {
      const result = await original(operation, input);
      if (operation === 'files_write_batch') throw new Error('connection reset');
      return result;
    };
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'RUNNING' });
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('CONSUMED');
    expect(context.database.prepare("SELECT state FROM coding_actions WHERE idempotency_key LIKE 'bundle:%'").all()).toEqual([{ state: 'UNKNOWN' }]);

    // The consumed bundle is entered again: the file already holds the staged bytes, so nothing is written.
    context.disk.execute = original;
    context.clock.now += RETRY_MS;
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'COMPLETED' });
    expect(context.disk.writes).toHaveLength(1);
    expect(context.disk.files.get('src/app.ts')).toBe('staged');
    expect(context.database.prepare("SELECT state FROM coding_actions WHERE idempotency_key LIKE 'bundle:%'").all()).toEqual([{ state: 'APPLIED' }]);
  });

  it('audits a consumed bundle that drifted after an interrupted write with a distinct reason', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    await approveAndResume(context);
    const original = context.disk.execute;
    context.disk.execute = async (operation, input) => {
      if (operation === 'files_write_batch') throw new Error('connection reset');
      return await original(operation, input);
    };
    await context.driver.tick();
    context.disk.execute = original;
    context.disk.files.set('src/app.ts', 'moved meanwhile');
    context.clock.now += RETRY_MS;
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_STALE' });
    expect(context.disk.files.get('src/app.ts')).toBe('moved meanwhile');
    expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'CONSUMED_BASE_MOVED' }) });
  });

  it('stops as EFFECT_UNKNOWN after repeated writes with an unknown outcome', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    await approveAndResume(context);
    const original = context.disk.execute;
    context.disk.execute = async (operation, input) => {
      if (operation === 'files_write_batch') throw new Error('connection reset');
      return await original(operation, input);
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await context.driver.tick();
      context.clock.now += RETRY_MS;
    }
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'EFFECT_UNKNOWN' });
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
    expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'CONSUMED_RETRIES_EXHAUSTED' }) });
  });

  it('stops as BUNDLE_APPLY_FAILED after repeated failures before the approval is spent, and revokes it at once', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    const record = await approveAndResume(context);
    vi.spyOn(context.broker, 'begin').mockRejectedValue(new Error('receipt store unavailable'));
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await context.driver.tick();
      context.clock.now += RETRY_MS;
    }
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'BUNDLE_APPLY_FAILED' });
    expect(context.approvals.store.get(record.approvalId)!.state).toBe('EXPIRED');
    expect(context.auditDetails).toContainEqual({ action: 'agent.approval.stale', details: expect.objectContaining({ reason: 'RETRIES_EXHAUSTED' }) });
    expect(context.disk.writes).toEqual([]);
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
  });

  it('stops as BUNDLE_REQUEST_FAILED after repeated failures to ask for the bundle', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'staged' });
    vi.spyOn(context.broker, 'evaluate').mockRejectedValue(new Error('advisor unavailable'));
    context.agentEnds();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await context.driver.tick();
      context.clock.now += RETRY_MS;
    }
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'BUNDLE_REQUEST_FAILED' });
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM agent_action_approvals').get()).toEqual({ count: 0 });
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
  });

  it('fails closed without asking when the stored bundle breaks its bounds', async () => {
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: 'x' });
    const insert = context.database.prepare(`INSERT INTO agent_deferred_entries (run_id, owner_id, workspace_id, seq, path, base_sha256, base_content,
      content, content_sha256, action_id, decision_json, created_at, updated_at)
      SELECT run_id, owner_id, workspace_id, seq + ?, ?, NULL, NULL, content, content_sha256, action_id, decision_json, created_at, updated_at
      FROM agent_deferred_entries WHERE path = 'src/app.ts'`);
    for (let index = 0; index < BUNDLE_LIMITS.maxEntries; index += 1) insert.run(index + 1, `src/extra${index}.ts`);
    context.agentEnds();
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'BUNDLE_REQUEST_FAILED' });
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM agent_action_approvals').get()).toEqual({ count: 0 });
    expect(context.bundles.hasEntries(context.binding.workflowId)).toBe(false);
  });
});

describe('review bundles: concurrent staging', () => {
  it('never loses an edit when two calls stage a new path at the same time', async () => {
    const context = setup({ initial: {} });
    const read = holdRead(context, 'src/race.ts');
    const first = context.call('files_write', { path: 'src/race.ts', content: 'first' });
    await vi.waitFor(() => expect(read.held()).toBe(true));
    expect((await context.call('files_write', { path: 'src/race.ts', content: 'second' })).message).toMatch(/^ACTION_DEFERRED:/u);
    read.release();
    expect((await first).error?.code).toBe('CONFLICT');
    expect(context.bundles.store.list(context.binding.workflowId).map((entry) => entry.content)).toEqual(['second']);
  });

  it('never overwrites a staged entry that changed while the call read the checkout', async () => {
    const context = setup({ initial: {} });
    await context.call('files_write', { path: 'src/app.ts', content: 'zero' });
    const read = holdRead(context, 'src/race.ts');
    const first = context.call('files_write_batch', { files: [{ path: 'src/app.ts', content: 'first' }, { path: 'src/race.ts', content: 'r' }] });
    await vi.waitFor(() => expect(read.held()).toBe(true));
    expect((await context.call('files_write', { path: 'src/app.ts', content: 'second' })).message).toMatch(/^ACTION_DEFERRED:/u);
    read.release();
    expect((await first).error?.code).toBe('CONFLICT');
    expect(context.bundles.store.list(context.binding.workflowId).map((entry) => [entry.path, entry.content])).toEqual([['src/app.ts', 'second']]);
  });

  it('checks the bounds again where the rows are written', async () => {
    const context = setup({ initial: {} });
    const files = Array.from({ length: BUNDLE_LIMITS.maxEntries - 1 }, (_, index) => ({ path: `src/f${index}.ts`, content: 'x' }));
    await context.call('files_write_batch', { files });
    const read = holdRead(context, 'src/late.ts');
    const first = context.call('files_write', { path: 'src/late.ts', content: 'x' });
    await vi.waitFor(() => expect(read.held()).toBe(true));
    expect((await context.call('files_write', { path: 'src/early.ts', content: 'x' })).message).toMatch(/^ACTION_DEFERRED:/u);
    read.release();
    // The late call no longer fits: it is asked for per call instead of staged.
    expect((await first).message).toMatch(/^ACTION_REQUIRES_APPROVAL:/u);
    expect(context.bundles.store.list(context.binding.workflowId)).toHaveLength(BUNDLE_LIMITS.maxEntries);
  });
});

describe('review bundles: staged content stays in the bundle table', () => {
  it('keeps staged bytes out of events, notifications, audits, receipts and trace spans', async () => {
    const marker = 'STAGED-CONTENT-MARKER-7f3a';
    const context = setup();
    await context.call('files_write', { path: 'src/app.ts', content: `export const secret = '${marker}';\n` });
    await context.call('files_write_batch', { files: [{ path: 'src/new.ts', content: `${marker}\n` }] });
    const record = await context.finish();
    expect(stateOutsideBundle(context)).not.toContain(marker);
    context.approve(record.approvalId);
    await context.driver.tick();
    await context.driver.tick();
    expect(context.run()).toMatchObject({ state: 'COMPLETED' });
    expect(stateOutsideBundle(context)).not.toContain(marker);
    expect(context.spans.length).toBeGreaterThan(0);
    expect(JSON.stringify(context.spans)).not.toContain(marker);
    expect(JSON.stringify(context.auditDetails)).not.toContain(marker);
  });
});
