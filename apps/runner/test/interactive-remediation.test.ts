import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessError, type CapabilityPreset, type CodingShipAction, type GlobalExecutionPolicy, type RunnerOperation, type RunnerPrincipalSelector } from '@cloud-harness/contracts';
import { CodingActionBroker } from '../src/agent-governance/action-broker.js';
import type { CodingGitCommit, CodingGitPort } from '../src/agent-governance/coding-git.js';
import { CODING_COMMIT_AUTHOR, interactiveBranch, type CodingPublishPort } from '../src/automation-coding.js';
import type { AutomationOperationResult } from '../src/automation-service.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { InteractiveCodingDriver } from '../src/interactive-coding.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, CODING_REPOSITORY, createPolicyService, VERIFY_COMMAND } from './support/coding-policy.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const OTHER_WORKSPACE = `ws_${'o'.repeat(24)}`;
const BASE = 'a'.repeat(40);
const FOREIGN = 'b'.repeat(40);
const COMMITS = ['c', 'd', 'e', 'f', '1', '2', '3'].map((digit) => digit.repeat(40));
const IDENTITY = `${CODING_COMMIT_AUTHOR.name} <${CODING_COMMIT_AUTHOR.email}>`;
const SHIP: CodingShipAction = { verifyCommand: VERIFY_COMMAND, baseBranch: 'main' };
const agentId = (index: number) => `agent_${String(index).repeat(24)}`;

/** The coding policy with the update push admitted: what an owner gets by re-applying ship-pr. */
const UPDATE_POLICY: GlobalExecutionPolicy = {
  ...CODING_GLOBAL_POLICY,
  preset: 'ship-pr',
  allowedActionClasses: [...CODING_GLOBAL_POLICY.allowedActionClasses, 'update_branch'],
  defaults: { ...CODING_GLOBAL_POLICY.defaults, update_branch: { effect: 'allow', delegable: false } }
};

type Call = { operation: RunnerOperation; input: Record<string, unknown> };

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

const text = (output: string): AutomationOperationResult => ({ ok: true, data: { output, exitCode: 0 } });

function setup(options: { policy?: GlobalExecutionPolicy; maxAttempts?: number } = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner);
  policies.saveGlobal(options.policy ?? UPDATE_POLICY);
  const switches = { coding: true, remediation: true, maxAttempts: options.maxAttempts ?? 3 };
  let clock = Date.now();
  const now = () => (clock += 10_000);
  const makeBroker = () => new CodingActionBroker({
    database,
    enabled: () => switches.coding,
    policies: policies.service,
    now,
    presets: { isEnabled: true, boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId) },
    remediation: { enabled: () => switches.remediation, maxAttempts: () => switches.maxAttempts },
    workspaces: {
      generation: () => 1, repositoryCount: () => 1, repository: () => CODING_REPOSITORY,
      project: () => ({ state: 'active', projectId: CODING_PROJECT })
    }
  });
  const broker = makeBroker();
  let agents = 0;
  const admit = (preset: CapabilityPreset, extra: { ship?: CodingShipAction; remediate?: { runId: string }; workspaceId?: string } = {}, using = broker) => {
    agents += 1;
    const agent = agentId(agents);
    database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(agent, OWNER);
    const binding = using.admitInteractive({
      ownerId: OWNER, workspaceId: extra.workspaceId ?? WORKSPACE, workspaceGeneration: 1, agentId: agent, agentGeneration: 1, preset,
      ...(extra.ship ? { ship: extra.ship } : {}), ...(extra.remediate ? { remediate: extra.remediate } : {})
    });
    return { ...binding, agent };
  };
  // The checkout and the remote, as the runner's operations see them.
  const checkout = { head: BASE, parent: BASE, message: '', paths: ['src/a.ts', 'test/a.test.ts'], next: 0 };
  const remote = new Map<string, string>([['refs/heads/main', BASE]]);
  const calls: Call[] = [];
  const pushes: Record<string, unknown>[] = [];
  const faults = { loseNextPushAnswer: false };
  // The pull request as GitHub reports it: its head follows the branch the root run pushed.
  const pull = { state: 'OPEN', branch: '' };
  const handlers: Partial<Record<RunnerOperation, (input: Record<string, unknown>) => AutomationOperationResult>> = {
    exec_run: () => ({ ok: true, data: { output: '', exitCode: 0 } }),
    git_log: () => text(`${checkout.head}\t2026-12-01T00:00:00Z\tdev\tbase`),
    git_commit: (input) => {
      checkout.parent = checkout.head;
      checkout.head = COMMITS[checkout.next] ?? 'f'.repeat(40);
      checkout.next += 1;
      checkout.message = `${String(input.message)}\n`;
      return { ok: true, data: {} };
    },
    git_diff: () => text('diff --git a/src/a.ts b/src/a.ts\n'),
    artifacts_snapshot: () => ({ ok: true, data: { artifactId: 'art_1' } }),
    github_read: (input) => {
      if (input.action === 'pr_list') return text('[]');
      if (input.action === 'pr_view') {
        return text(JSON.stringify({ number: 31, state: pull.state, headRefName: pull.branch, headRefOid: remote.get(`refs/heads/${pull.branch}`) ?? BASE }));
      }
      const oid = remote.get(String(input.ref));
      return text(JSON.stringify(oid === undefined ? { exists: false } : { exists: true, oid }));
    },
    github_action: () => text('https://github.com/acme/widgets/pull/31\n')
  };
  const ownCommit = (): CodingGitCommit => ({
    sha: checkout.head, parents: [checkout.parent], author: IDENTITY, committer: IDENTITY, message: checkout.message, paths: [...checkout.paths], truncated: false
  });
  const git: CodingGitPort = {
    status: async () => ({ ok: true, data: { head: checkout.head, paths: [...checkout.paths], truncated: false } }),
    commit: async () => ({ ok: true, data: ownCommit() }),
    diff: async () => ({ ok: true, data: { text: '', truncated: false } }),
    change: async () => ({ ok: true, data: { head: checkout.head, listing: checkout.paths.join('\0'), truncated: false } })
  };
  // A Git remote with --force-with-lease semantics: create-only or compare-and-swap, never a plain overwrite.
  const publish: CodingPublishPort = async (_owner, input, verifier) => {
    const refusal = await verifier.verify(ownCommit());
    if (refusal !== null) return { ok: false, error: { code: 'FORBIDDEN', retryable: false } };
    const [source, ref] = String(input.refspec).split(':') as [string, string];
    const current = remote.get(ref);
    if (input.forceWithLease !== true) return { ok: false, error: { code: 'FORBIDDEN', retryable: false } };
    if (input.expectedAbsent === true ? current !== undefined : current !== input.expectedRemoteOid) {
      return { ok: false, error: { code: 'CONFLICT', retryable: false } };
    }
    remote.set(ref, source);
    if (input.expectedAbsent === true) pull.branch = ref.replace('refs/heads/', '');
    pushes.push(input);
    calls.push({ operation: 'git_push', input });
    if (faults.loseNextPushAnswer) {
      faults.loseNextPushAnswer = false;
      return { ok: false, error: { code: 'UNAVAILABLE', retryable: true } };
    }
    return { ok: true, data: {} };
  };
  const makeDriver = (using: CodingActionBroker) => new InteractiveCodingDriver({
    database, broker: using, git, publish, now,
    execute: async (_owner, operation, input) => {
      calls.push({ operation, input });
      return handlers[operation]?.(input) ?? { ok: true, data: {} };
    }
  });
  const driver = makeDriver(broker);
  const run = (id: string) => database.prepare('SELECT * FROM interactive_coding_runs WHERE id = ?').get(id) as Record<string, unknown>;
  const lease = (rootRunId: string) => database.prepare('SELECT * FROM interactive_branch_leases WHERE root_run_id = ?').get(rootRunId) as Record<string, unknown> | undefined;
  const ticks = async (count: number, using = driver) => {
    for (let index = 0; index < count; index += 1) await using.tick();
  };
  const agentEnds = (agent: string, status = 'SUCCEEDED') => database.prepare('UPDATE agents SET status = ? WHERE id = ?').run(status, agent);
  const count = (operation: RunnerOperation) => calls.filter((call) => call.operation === operation).length;
  /** A root ship-pr run that pushed its agent/ branch and opened its pull request. */
  const shipped = async () => {
    const root = admit('ship-pr', { ship: SHIP });
    agentEnds(root.agent);
    await ticks(10);
    expect(run(root.workflowId)).toMatchObject({ state: 'COMPLETED', pr_number: 31, commit_sha: COMMITS[0] });
    return { ...root, branch: interactiveBranch(root.workflowId) };
  };
  /** Admits a remediation run of a root run and lets its agent finish. */
  const remediate = async (runId: string, tickCount = 10, using = broker, drive = driver) => {
    const binding = admit('ship-pr', { remediate: { runId } }, using);
    agentEnds(binding.agent);
    await ticks(tickCount, drive);
    return binding;
  };
  const refusal = (action: () => unknown): HarnessError => {
    try {
      action();
    } catch (error) {
      if (error instanceof HarnessError) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };
  return {
    database, broker, policies, admit, checkout, remote, pull, calls, pushes, faults, switches, driver, run, lease, ticks, agentEnds, count,
    shipped, remediate, refusal, makeBroker, makeDriver
  };
}

describe('pull request remediation runs', () => {
  it('updates the root run\'s own branch with a verified compare-and-swap push and advances the lease', async () => {
    const context = setup();
    const root = await context.shipped();
    expect(context.lease(root.workflowId)).toMatchObject({ branch: root.branch, head_sha: COMMITS[0], attempts: 0, holder_run_id: null, closed: 0 });
    const verifiesBefore = context.count('exec_run');
    const fix = await context.remediate(root.workflowId);
    expect(context.run(fix.workflowId)).toMatchObject({
      state: 'COMPLETED', coding_phase: 'DONE', branch: root.branch, base_oid: COMMITS[0], commit_sha: COMMITS[1], pr_number: 31,
      remediates_run_id: root.workflowId, remediation_attempt: 1
    });
    // Verify ran again before the update was committed and pushed.
    expect(context.count('exec_run')).toBe(verifiesBefore + 1);
    // The update moved the branch from the leased commit only: a compare-and-swap, never create-only or a plain force.
    const update = context.pushes.at(-1);
    expect(update).toMatchObject({ refspec: `${COMMITS[1]}:refs/heads/${root.branch}`, forceWithLease: true, expectedRemoteOid: COMMITS[0] });
    expect(update).not.toHaveProperty('expectedAbsent');
    expect(context.remote.get(`refs/heads/${root.branch}`)).toBe(COMMITS[1]);
    // No branch was created and no second pull request was opened.
    expect(context.calls.filter((call) => call.operation === 'git_checkout')).toHaveLength(1);
    expect(context.count('github_action')).toBe(1);
    expect(context.lease(root.workflowId)).toMatchObject({ head_sha: COMMITS[1], attempts: 1, holder_run_id: null, closed: 0 });
    const receipts = context.broker.actions.receipts(OWNER, fix.workflowId).receipts.reverse();
    expect(receipts.filter((receipt) => receipt.origin === 'runner').map((receipt) => [receipt.step, receipt.state])).toEqual([
      ['verify', 'APPLIED'], ['path_check', 'APPLIED'], ['commit', 'APPLIED'], ['update_push', 'APPLIED'], ['path_check', 'APPLIED']
    ]);
    expect(context.broker.governedRun(OWNER, WORKSPACE, fix.agent, 1)).toMatchObject({
      runId: fix.workflowId, state: 'COMPLETED', branch: root.branch, commitSha: COMMITS[1], prNumber: 31,
      remediation: { runId: root.workflowId, attempt: 1, maxAttempts: 3 }
    });
    // A later remediation, named by the earlier remediation run, resolves to the same lease and moves from the new head.
    const second = await context.remediate(fix.workflowId);
    expect(context.run(second.workflowId)).toMatchObject({ state: 'COMPLETED', base_oid: COMMITS[1], commit_sha: COMMITS[2], remediation_attempt: 2 });
    expect(context.pushes.at(-1)).toMatchObject({ expectedRemoteOid: COMMITS[1] });
  });

  it('refuses to update a branch the named run did not create in this workspace', async () => {
    const context = setup();
    const root = await context.shipped();
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: `wfl_${'9'.repeat(32)}` } })).message).toMatch(/^LEASE_NOT_OWNED/u);
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId }, workspaceId: OTHER_WORKSPACE })).message).toMatch(/^LEASE_NOT_OWNED/u);
    // A run that never opened a pull request has no lease either.
    const local = context.admit('safe-coding');
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: local.workflowId } })).message).toMatch(/^LEASE_NOT_OWNED/u);
    expect(context.lease(root.workflowId)).toMatchObject({ attempts: 0, holder_run_id: null });
  });

  it('never pushes when the branch moved since the runner pushed it', async () => {
    const context = setup();
    const root = await context.shipped();
    context.remote.set(`refs/heads/${root.branch}`, FOREIGN);
    const pushesBefore = context.pushes.length;
    const fix = await context.remediate(root.workflowId);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'LEASE_STALE' });
    expect(context.pushes).toHaveLength(pushesBefore);
    expect(context.remote.get(`refs/heads/${root.branch}`)).toBe(FOREIGN);
    // The lease is released, never moved to whatever is on the remote.
    expect(context.lease(root.workflowId)).toMatchObject({ head_sha: COMMITS[0], holder_run_id: null, attempts: 1 });
  });

  it('fails as a stale lease when the branch moves between the base check and the update push', async () => {
    const context = setup();
    const root = await context.shipped();
    const fix = context.admit('ship-pr', { remediate: { runId: root.workflowId } });
    await context.ticks(2);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'RUNNING', base_oid: COMMITS[0] });
    context.remote.set(`refs/heads/${root.branch}`, FOREIGN);
    context.agentEnds(fix.agent);
    await context.ticks(10);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'LEASE_STALE' });
    expect(context.remote.get(`refs/heads/${root.branch}`)).toBe(FOREIGN);
    const receipt = context.broker.actions.receipts(OWNER, fix.workflowId).receipts.find((entry) => entry.step === 'update_push');
    expect(receipt).toMatchObject({ state: 'REJECTED' });
  });

  it('refuses at admission under a preset or a policy without the update class', async () => {
    const context = setup({ policy: { ...CODING_GLOBAL_POLICY, preset: 'ship-pr' } });
    const root = await context.shipped();
    // The policy predates update_branch: updates fail closed until the owner re-applies the preset.
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/^ACTION_DENIED.*update push/u);
    context.policies.saveGlobal(UPDATE_POLICY);
    expect(context.refusal(() => context.admit('safe-coding', { remediate: { runId: root.workflowId } })).message).toMatch(/does not publish/u);
    expect(context.refusal(() => context.admit('research', { remediate: { runId: root.workflowId } })).message).toMatch(/does not publish/u);
    expect(context.lease(root.workflowId)).toMatchObject({ attempts: 0 });
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM interactive_coding_runs WHERE remediates_run_id IS NOT NULL').get()).toEqual({ count: 0 });
  });

  it('refuses the update push once the owner narrows the preset mid-run', async () => {
    const context = setup();
    const root = await context.shipped();
    const fix = context.admit('ship-pr', { remediate: { runId: root.workflowId } });
    await context.ticks(2);
    context.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, preset: 'safe-coding' });
    const pushesBefore = context.pushes.length;
    context.agentEnds(fix.agent);
    await context.ticks(10);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'FAILED' });
    expect(String(context.run(fix.workflowId).error_code)).toMatch(/POLICY_STALE/u);
    expect(context.pushes).toHaveLength(pushesBefore);
    expect(context.remote.get(`refs/heads/${root.branch}`)).toBe(COMMITS[0]);
  });

  it('bounds the remediation attempts of one pull request, across a restart', async () => {
    const context = setup({ maxAttempts: 1 });
    const root = await context.shipped();
    await context.remediate(root.workflowId);
    expect(context.lease(root.workflowId)).toMatchObject({ attempts: 1 });
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/^REMEDIATION_LIMIT/u);
    // The count lives in the runner's database, so a fresh broker (a restarted runner) refuses as well.
    const restarted = context.makeBroker();
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } }, restarted)).message).toMatch(/^REMEDIATION_LIMIT/u);
    // A failed attempt counts too.
    const other = setup({ maxAttempts: 1 });
    const second = await other.shipped();
    other.remote.set(`refs/heads/${second.branch}`, FOREIGN);
    await other.remediate(second.workflowId);
    expect(other.refusal(() => other.admit('ship-pr', { remediate: { runId: second.workflowId } })).message).toMatch(/^REMEDIATION_LIMIT/u);
  });

  it('stops remediation at its kill switch, at admission and for running runs', async () => {
    const context = setup();
    const root = await context.shipped();
    context.switches.remediation = false;
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/^REMEDIATION_DISABLED/u);
    context.switches.remediation = true;
    const fix = context.admit('ship-pr', { remediate: { runId: root.workflowId } });
    await context.ticks(2);
    context.switches.remediation = false;
    const pushesBefore = context.pushes.length;
    context.agentEnds(fix.agent);
    await context.ticks(4);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'REMEDIATION_DISABLED' });
    expect(context.pushes).toHaveLength(pushesBefore);
    expect(context.lease(root.workflowId)).toMatchObject({ holder_run_id: null, head_sha: COMMITS[0] });
    // The coding kill switch refuses remediation too.
    context.switches.remediation = true;
    context.switches.coding = false;
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/DISABLED/u);
  });

  it('lets one remediation run hold the branch at a time', async () => {
    const context = setup();
    const root = await context.shipped();
    const first = context.admit('ship-pr', { remediate: { runId: root.workflowId } });
    expect(context.lease(root.workflowId)).toMatchObject({ holder_run_id: first.workflowId, attempts: 1 });
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/^REMEDIATION_BUSY/u);
    expect(context.lease(root.workflowId)).toMatchObject({ holder_run_id: first.workflowId, attempts: 1 });
  });

  it('pushes once when the answer to the update push is lost', async () => {
    const context = setup();
    const root = await context.shipped();
    context.faults.loseNextPushAnswer = true;
    const pushesBefore = context.pushes.length;
    const fix = await context.remediate(root.workflowId, 14);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'COMPLETED', commit_sha: COMMITS[1] });
    expect(context.pushes).toHaveLength(pushesBefore + 1);
    expect(context.lease(root.workflowId)).toMatchObject({ head_sha: COMMITS[1], holder_run_id: null });
    // Ticking on finds nothing to do.
    await context.ticks(4);
    expect(context.pushes).toHaveLength(pushesBefore + 1);
  });

  it.each(['MERGED', 'CLOSED'])('closes the lease and pushes nothing when GitHub reports the pull request %s', async (state) => {
    const context = setup();
    const root = await context.shipped();
    // Merged or closed outside the runner: the branch is still there at the leased commit.
    context.pull.state = state;
    const pushesBefore = context.pushes.length;
    const fix = await context.remediate(root.workflowId);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'LEASE_STALE', base_oid: null });
    expect(context.pushes).toHaveLength(pushesBefore);
    expect(context.count('git_commit')).toBe(1);
    expect(context.lease(root.workflowId)).toMatchObject({ closed: 1, holder_run_id: null, head_sha: COMMITS[0] });
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/^LEASE_STALE/u);
  });

  it('stops when the pull request head is not the leased commit', async () => {
    const context = setup();
    const root = await context.shipped();
    const fix = context.admit('ship-pr', { remediate: { runId: root.workflowId } });
    // GitHub still reports an older head than the branch: the pull request is not on the leased commit.
    context.pull.branch = 'agent/other';
    context.agentEnds(fix.agent);
    await context.ticks(4);
    expect(context.run(fix.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'LEASE_STALE' });
    // Not merged or closed, so the lease stays open for a later attempt.
    expect(context.lease(root.workflowId)).toMatchObject({ closed: 0, holder_run_id: null });
  });

  it('refuses ship and remediate together', async () => {
    const context = setup();
    const root = await context.shipped();
    expect(context.refusal(() => context.admit('ship-pr', { ship: SHIP, remediate: { runId: root.workflowId } })).message).toMatch(/^CODING_RULE_INVALID/u);
  });

  it('closes the lease once the pull request merged', async () => {
    const context = setup();
    const root = await context.shipped();
    context.database.prepare('UPDATE interactive_branch_leases SET closed = 1 WHERE root_run_id = ?').run(root.workflowId);
    expect(context.refusal(() => context.admit('ship-pr', { remediate: { runId: root.workflowId } })).message).toMatch(/^LEASE_STALE/u);
  });
});
