import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { CapabilityPreset, CodingShipAction, GlobalExecutionPolicy, RunnerOperation, RunnerPrincipalSelector } from '@cloud-harness/contracts';
import { CodingActionBroker } from '../src/agent-governance/action-broker.js';
import type { CodingGitCommit, CodingGitPort } from '../src/agent-governance/coding-git.js';
import { CODING_COMMIT_AUTHOR, interactiveBranch, interactiveCommitMessage, type CodingPublishPort } from '../src/automation-coding.js';
import type { AutomationOperationResult } from '../src/automation-service.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { InteractiveCodingDriver } from '../src/interactive-coding.js';
import { MAX_MERGE_WAITS, mergeReadiness, type MergeExpectation, type MergeFacts } from '../src/interactive-merge.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, CODING_REPOSITORY, createPolicyService, VERIFY_COMMAND } from './support/coding-policy.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const AGENT = `agent_${'a'.repeat(24)}`;
const BASE = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const MERGE_SHA = 'd'.repeat(40);
const IDENTITY = `${CODING_COMMIT_AUTHOR.name} <${CODING_COMMIT_AUTHOR.email}>`;
const SHIP: CodingShipAction = { verifyCommand: VERIFY_COMMAND, baseBranch: 'main' };
const BRANCH = 'agent/preset-abc';
const ACTIONS_APP = 15368;

/** A global policy that admits the full-autonomy preset, merge included. */
const AUTONOMY_POLICY: GlobalExecutionPolicy = {
  ...CODING_GLOBAL_POLICY,
  allowedActionClasses: [...CODING_GLOBAL_POLICY.allowedActionClasses, 'merge'],
  defaults: { ...CODING_GLOBAL_POLICY.defaults, merge: { effect: 'allow', delegable: false } },
  preset: 'full-autonomy'
};

// ---------------------------------------------------------------- the readiness check

function readyFacts(): MergeFacts {
  return {
    pr: {
      state: 'OPEN', isDraft: false, headRefName: BRANCH, baseRefName: 'main', headRefOid: COMMIT,
      reviewDecision: 'APPROVED', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      // GraphQL spells the App that opened the pull request `app/<slug>`; REST spells it `<slug>[bot]`.
      author: { login: 'app/cloud-harness', is_bot: true }
    },
    reviews: {
      reviews: [{ author: 'octocat', state: 'APPROVED', commitId: COMMIT }],
      latestByReviewer: { octocat: 'APPROVED' }, changesRequestedBy: [], approvedBy: ['octocat']
    },
    protection: {
      branch: 'main', protected: true, ruleTypes: ['required_status_checks'], requiredChecks: ['build', 'lint'],
      checkSources: [{ context: 'build', appIds: [ACTIONS_APP] }, { context: 'lint', appIds: [null] }]
    },
    checkRuns: { totalCount: 1, checkRuns: [{ name: 'build', status: 'completed', conclusion: 'success', headSha: COMMIT, app: 'github-actions', appId: ACTIONS_APP }] },
    statuses: { sha: COMMIT, state: 'success', statuses: [{ context: 'lint', state: 'success' }] }
  };
}

const EXPECTED: MergeExpectation = { branch: BRANCH, baseBranch: 'main', commitSha: COMMIT, requireApprovingReview: true };

function withFacts(change: (facts: Record<string, Record<string, unknown>>) => void): MergeFacts {
  const facts = structuredClone(readyFacts()) as unknown as Record<string, Record<string, unknown>>;
  change(facts);
  return facts as unknown as MergeFacts;
}

describe('merge readiness', () => {
  it('is ready only with an open, approved, mergeable pull request whose every required check is green on its head commit', () => {
    expect(mergeReadiness(readyFacts(), EXPECTED)).toEqual({ kind: 'ready' });
  });

  it.each<[string, (facts: Record<string, Record<string, unknown>>) => void, string]>([
    ['a closed pull request', (facts) => { facts.pr!.state = 'CLOSED'; }, 'MERGE_PR_NOT_OPEN'],
    ['an already merged pull request', (facts) => { facts.pr!.state = 'MERGED'; }, 'MERGE_PR_NOT_OPEN'],
    ['a draft', (facts) => { facts.pr!.isDraft = true; }, 'MERGE_PR_DRAFT'],
    ['another head branch', (facts) => { facts.pr!.headRefName = 'agent/other'; }, 'MERGE_PR_MISMATCH'],
    ['another base branch', (facts) => { facts.pr!.baseRefName = 'release'; }, 'MERGE_PR_MISMATCH'],
    ['a head that moved past the verified commit', (facts) => { facts.pr!.headRefOid = 'e'.repeat(40); }, 'MERGE_HEAD_MOVED'],
    ['a requested-changes review decision', (facts) => { facts.pr!.reviewDecision = 'CHANGES_REQUESTED'; }, 'MERGE_CHANGES_REQUESTED'],
    ['a reviewer still requesting changes', (facts) => { facts.reviews!.changesRequestedBy = ['octocat']; }, 'MERGE_CHANGES_REQUESTED'],
    ['a conflict', (facts) => { facts.pr!.mergeable = 'CONFLICTING'; }, 'MERGE_CONFLICT'],
    ['a dirty merge state', (facts) => { facts.pr!.mergeStateStatus = 'DIRTY'; }, 'MERGE_CONFLICT'],
    ['a branch behind its base', (facts) => { facts.pr!.mergeStateStatus = 'BEHIND'; }, 'MERGE_BRANCH_BEHIND'],
    ['an unprotected base branch', (facts) => { facts.protection!.protected = false; }, 'MERGE_BASE_UNPROTECTED'],
    ['a protected base that requires no check', (facts) => { facts.protection!.requiredChecks = []; facts.protection!.checkSources = []; }, 'MERGE_BASE_UNPROTECTED'],
    ['a required check reported by another App', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.appId = 999; }, 'MERGE_CHECK_SOURCE_MISMATCH'],
    ['a second check run from another App beside the bound one', (facts) => {
      (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>).push({ name: 'build', status: 'completed', conclusion: 'success', headSha: COMMIT, appId: 999 });
    }, 'MERGE_CHECK_SOURCE_MISMATCH'],
    ['a commit status posted under an App-bound check', (facts) => { (facts.statuses!.statuses as Array<Record<string, unknown>>).push({ context: 'build', state: 'success', creator: 'mallory' }); }, 'MERGE_CHECK_SOURCE_MISMATCH'],
    ['a check run without its App', (facts) => { delete (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.appId; }, 'MERGE_CHECK_SOURCE_MISMATCH'],
    ['a protection answer without check sources', (facts) => { delete facts.protection!.checkSources; }, 'MERGE_STATE_UNKNOWN'],
    ['a malformed check source', (facts) => { facts.protection!.checkSources = [{ context: 'build', appIds: [-1] }]; }, 'MERGE_STATE_UNKNOWN'],
    ['an unreadable pull request author', (facts) => { delete facts.pr!.author; }, 'MERGE_STATE_UNKNOWN'],
    ['unreadable review entries', (facts) => { facts.reviews!.reviews = ['approved']; }, 'MERGE_STATE_UNKNOWN'],
    ['a failed required check', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.conclusion = 'failure'; }, 'MERGE_CHECKS_FAILED'],
    ['a neutral required check', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.conclusion = 'neutral'; }, 'MERGE_CHECKS_FAILED'],
    ['a skipped required check', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.conclusion = 'skipped'; }, 'MERGE_CHECKS_FAILED'],
    ['a failing required status', (facts) => { (facts.statuses!.statuses as Array<Record<string, unknown>>)[0]!.state = 'error'; }, 'MERGE_CHECKS_FAILED'],
    ['a check run of another commit', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.headSha = 'e'.repeat(40); }, 'MERGE_STATE_UNKNOWN'],
    ['statuses of another commit', (facts) => { facts.statuses!.sha = 'e'.repeat(40); }, 'MERGE_STATE_UNKNOWN'],
    ['an unreadable pull request', (facts) => { facts.pr = { state: 'OPEN' }; }, 'MERGE_STATE_UNKNOWN'],
    ['an unknown review decision', (facts) => { facts.pr!.reviewDecision = 'DISMISSED_MAYBE'; }, 'MERGE_STATE_UNKNOWN'],
    ['unreadable reviews', (facts) => { facts.reviews = {}; }, 'MERGE_STATE_UNKNOWN'],
    ['an unknown mergeability', (facts) => { facts.pr!.mergeable = 'PERHAPS'; }, 'MERGE_STATE_UNKNOWN'],
    ['an unknown merge state', (facts) => { facts.pr!.mergeStateStatus = 'NEW_STATE'; }, 'MERGE_STATE_UNKNOWN'],
    ['an unreadable protection answer', (facts) => { facts.protection = { protected: 'yes' }; }, 'MERGE_STATE_UNKNOWN'],
    ['an unknown check run status', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.status = 'exploded'; }, 'MERGE_STATE_UNKNOWN']
  ])('refuses %s', (_name, change, code) => {
    expect(mergeReadiness(withFacts(change), EXPECTED)).toEqual({ kind: 'refuse', code });
  });

  it('waits for a required check that is still running or has not reported, and for GitHub to settle mergeability', () => {
    expect(mergeReadiness(withFacts((facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.status = 'in_progress'; }), EXPECTED))
      .toEqual({ kind: 'wait', reason: 'MERGE_CHECKS_PENDING' });
    expect(mergeReadiness(withFacts((facts) => { facts.checkRuns!.checkRuns = []; }), EXPECTED)).toEqual({ kind: 'wait', reason: 'MERGE_CHECKS_PENDING' });
    expect(mergeReadiness(withFacts((facts) => { facts.pr!.mergeable = 'UNKNOWN'; }), EXPECTED)).toEqual({ kind: 'wait', reason: 'MERGE_STATE_PENDING' });
    expect(mergeReadiness(withFacts((facts) => { facts.pr!.mergeStateStatus = 'BLOCKED'; }), EXPECTED)).toEqual({ kind: 'wait', reason: 'MERGE_STATE_PENDING' });
  });

  it('needs every App a required check is bound to, and accepts any source for an unbound check', () => {
    const twoApps = withFacts((facts) => { facts.protection!.checkSources = [{ context: 'build', appIds: [ACTIONS_APP, 77] }, { context: 'lint', appIds: [null] }]; });
    expect(mergeReadiness(twoApps, EXPECTED)).toEqual({ kind: 'wait', reason: 'MERGE_CHECKS_PENDING' });
    (twoApps.checkRuns as { checkRuns: unknown[] }).checkRuns.push({ name: 'build', status: 'completed', conclusion: 'success', headSha: COMMIT, appId: 77 });
    expect(mergeReadiness(twoApps, EXPECTED)).toEqual({ kind: 'ready' });
    const anySource = withFacts((facts) => { facts.protection!.checkSources = [{ context: 'build', appIds: [null] }, { context: 'lint', appIds: [null] }]; (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.appId = 999; });
    expect(mergeReadiness(anySource, EXPECTED)).toEqual({ kind: 'ready' });
  });

  it('waits for an approving review from another identity on the head commit when the project requires one', () => {
    const waiting = { kind: 'wait', reason: 'MERGE_REVIEW_REQUIRED' };
    const reviewedBy = (author: string, commitId = COMMIT, latest = 'APPROVED') => withFacts((facts) => {
      facts.reviews = { reviews: [{ author, state: 'APPROVED', commitId }], latestByReviewer: { [author]: latest }, changesRequestedBy: [], approvedBy: [] };
    });
    expect(mergeReadiness(withFacts((facts) => { facts.reviews = { reviews: [], latestByReviewer: {}, changesRequestedBy: [], approvedBy: [] }; }), EXPECTED)).toEqual(waiting);
    // The App that opened the pull request (and would merge it) cannot approve its own change, however GitHub spells it.
    expect(mergeReadiness(reviewedBy('cloud-harness[bot]'), EXPECTED)).toEqual(waiting);
    expect(mergeReadiness(reviewedBy('Cloud-Harness'), EXPECTED)).toEqual(waiting);
    // Another bot is not a human review either.
    expect(mergeReadiness(reviewedBy('approver-bot[bot]'), EXPECTED)).toEqual(waiting);
    // An approval of another commit, or one its author dismissed since, does not approve this head.
    expect(mergeReadiness(reviewedBy('octocat', 'e'.repeat(40)), EXPECTED)).toEqual(waiting);
    expect(mergeReadiness(reviewedBy('octocat', COMMIT, 'DISMISSED'), EXPECTED)).toEqual(waiting);
    expect(mergeReadiness(reviewedBy('octocat'), EXPECTED)).toEqual({ kind: 'ready' });
    // With the setting off, no review is needed.
    const unreviewed = withFacts((facts) => { facts.reviews = { reviews: [], latestByReviewer: {}, changesRequestedBy: [], approvedBy: [] }; delete facts.pr!.author; });
    expect(mergeReadiness(unreviewed, { ...EXPECTED, requireApprovingReview: false })).toEqual({ kind: 'ready' });
  });

  it('counts a context reported both ways as green only when both are green', () => {
    const facts = withFacts((value) => {
      (value.statuses!.statuses as Array<Record<string, unknown>>).push({ context: 'lint', state: 'failure' });
    });
    expect(mergeReadiness(facts, EXPECTED)).toEqual({ kind: 'refuse', code: 'MERGE_CHECKS_FAILED' });
  });
});

// ---------------------------------------------------------------- the driver

type Call = { operation: RunnerOperation; input: Record<string, unknown> };

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

const text = (output: string): AutomationOperationResult => ({ ok: true, data: { output, exitCode: 0 } });
const json = (value: unknown) => text(JSON.stringify(value));

type SetupOptions = {
  policy?: GlobalExecutionPolicy;
  project?: Record<string, unknown> | null;
  facts?: (branch: string) => MergeFacts;
  protection?: boolean;
  merge?: () => AutomationOperationResult;
};

function setup(options: SetupOptions = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner);
  policies.saveGlobal(options.policy ?? AUTONOMY_POLICY);
  const project = options.project === undefined ? { version: 1, autoMerge: { method: 'squash' } } : options.project;
  if (project) policies.saveProject(project);
  let clock = Date.now();
  const now = () => (clock += 10_000);
  const broker = new CodingActionBroker({
    database,
    enabled: () => true,
    policies: policies.service,
    now,
    presets: {
      isEnabled: true,
      boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId),
      autoMerge: (principalId, projectId) => policies.service.autoMerge(principalId, projectId)
    },
    workspaces: {
      generation: () => 1, repositoryCount: () => 1, repository: () => CODING_REPOSITORY,
      project: () => ({ state: 'active', projectId: CODING_PROJECT })
    }
  });
  const admit = (preset: CapabilityPreset) => {
    database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(AGENT, OWNER);
    return broker.admitInteractive({ ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId: AGENT, agentGeneration: 1, preset, ship: SHIP });
  };
  const checkout = { head: BASE, paths: ['src/a.ts'], message: '' };
  const calls: Call[] = [];
  const state = { branch: '' };
  const facts = () => {
    const value = options.facts?.(state.branch) ?? readyFactsFor(state.branch);
    return value;
  };
  const handlers: Partial<Record<RunnerOperation, (input: Record<string, unknown>) => AutomationOperationResult>> = {
    exec_run: () => ({ ok: true, data: { output: '', exitCode: 0 } }),
    git_log: () => text(`${checkout.head}\t2026-12-01T00:00:00Z\tdev\tbase`),
    git_commit: () => {
      checkout.head = COMMIT;
      return { ok: true, data: {} };
    },
    git_diff: () => text('diff --git a/src/a.ts b/src/a.ts\n'),
    artifacts_snapshot: () => ({ ok: true, data: { artifactId: 'art_1' } }),
    github_read: (input) => {
      if (input.action === 'pr_list') return text('[]');
      if (input.action === 'pr_view') return json(facts().pr);
      if (input.action === 'pr_reviews') return json(facts().reviews);
      if (input.action === 'check_runs_list') return json(facts().checkRuns);
      if (input.action === 'commit_status_get') return json(facts().statuses);
      if (input.ref === 'refs/heads/main') return json({ exists: true, oid: BASE });
      return json({ exists: false });
    },
    github_action: (input) => {
      if (input.action === 'pr_merge') {
        return options.merge?.() ?? json({ number: 31, state: 'MERGED', merged: true, mergeCommit: { oid: MERGE_SHA }, isInMergeQueue: false });
      }
      return text('https://github.com/acme/widgets/pull/31\n');
    }
  };
  const ownCommit = (): CodingGitCommit => ({
    sha: COMMIT, parents: [BASE], author: IDENTITY, committer: IDENTITY, message: checkout.message, paths: [...checkout.paths], truncated: false
  });
  const git: CodingGitPort = {
    status: async () => ({ ok: true, data: { head: checkout.head, paths: [...checkout.paths], truncated: false } }),
    commit: async () => ({ ok: true, data: ownCommit() }),
    diff: async () => ({ ok: true, data: { text: '', truncated: false } }),
    change: async () => ({ ok: true, data: { head: checkout.head, listing: checkout.paths.join('\0'), truncated: false } })
  };
  const publish: CodingPublishPort = async (_owner, input, verifier) => {
    const refusal = await verifier.verify(ownCommit());
    if (refusal !== null) return { ok: false, error: { code: 'FORBIDDEN', retryable: false } };
    calls.push({ operation: 'git_push', input });
    return { ok: true, data: {} };
  };
  const driver = new InteractiveCodingDriver({
    database, broker, git, publish, now,
    execute: async (_owner, operation, input) => {
      calls.push({ operation, input });
      return handlers[operation]?.(input) ?? { ok: true, data: {} };
    },
    ...(options.protection === false ? {} : {
      branchProtection: async (_owner: string, _workspace: string, branch: string) => {
        calls.push({ operation: 'github_read', input: { action: 'branch_protection_get', branch } });
        return json(facts().protection);
      }
    })
  });
  const run = (id: string) => database.prepare('SELECT * FROM interactive_coding_runs WHERE id = ?').get(id) as Record<string, unknown>;
  const ticks = async (count: number) => {
    for (let index = 0; index < count; index += 1) await driver.tick();
  };
  /** Starts a run, lets its agent succeed and drives it to its pull request. */
  const ship = async (preset: CapabilityPreset = 'full-autonomy') => {
    const binding = admit(preset);
    state.branch = interactiveBranch(binding.workflowId);
    checkout.message = `${interactiveCommitMessage(binding.workflowId)}\n`;
    await ticks(2);
    database.prepare("UPDATE agents SET status = 'SUCCEEDED' WHERE id = ?").run(AGENT);
    await ticks(8);
    return binding;
  };
  /** Makes the run due again, as the poll delay would. */
  const due = (id: string) => database.prepare('UPDATE interactive_coding_runs SET next_attempt_at = 0 WHERE id = ?').run(id);
  const merges = () => calls.filter((call) => call.operation === 'github_action' && call.input.action === 'pr_merge');
  const lease = (id: string) => database.prepare('SELECT holder_run_id, closed FROM interactive_branch_leases WHERE root_run_id = ?').get(id) as Record<string, unknown> | undefined;
  return { database, broker, policies, calls, run, ticks, ship, due, merges, lease };
}

function readyFactsFor(branch: string): MergeFacts {
  const facts = readyFacts();
  (facts.pr as Record<string, unknown>).headRefName = branch;
  return facts;
}

const runnerReceipts = (context: ReturnType<typeof setup>, workflowId: string) =>
  context.broker.actions.receipts(OWNER, workflowId).receipts.reverse().filter((receipt) => receipt.origin === 'runner').map((receipt) => [receipt.step, receipt.state, (receipt.outcome as { errorCode?: string }).errorCode ?? null]);

describe('interactive full-autonomy runs', () => {
  it('merges the pull request pinned to the verified head commit under the project opt-in, and reports the merge', async () => {
    const context = setup();
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE', pr_number: 31, merge_commit_sha: MERGE_SHA });
    expect(context.merges()).toHaveLength(1);
    expect(context.merges()[0]!.input).toMatchObject({ action: 'pr_merge', prNumber: 31, method: 'squash', matchHeadCommit: COMMIT });
    // The protection of the base branch was read through the runner, never through the agent.
    expect(context.calls.some((call) => call.input.action === 'branch_protection_get' && call.input.branch === 'main')).toBe(true);
    const receipts = runnerReceipts(context, binding.workflowId);
    expect(receipts.at(-1)).toEqual(['merge', 'APPLIED', null]);
    expect(context.broker.governedRun(OWNER, WORKSPACE, AGENT, 1)).toMatchObject({ preset: 'full-autonomy', state: 'COMPLETED', phase: 'DONE', mergeCommitSha: MERGE_SHA });
    // The merged pull request's branch lease closes, so no remediation run can push to it.
    expect(context.lease(binding.workflowId)).toEqual({ holder_run_id: null, closed: 1 });
  });

  it('tells the reviewer in the pull request body whether the run may merge it itself', async () => {
    const body = (context: ReturnType<typeof setup>) => String(context.calls.find((call) => call.input.action === 'pr_create')?.input.body);
    const autonomous = setup();
    await autonomous.ship();
    expect(body(autonomous)).toContain('This run may merge it itself once the merge gate passes');
    const shipOnly = setup();
    await shipOnly.ship('ship-pr');
    expect(body(shipOnly)).toContain('this run never merges');
    expect(body(shipOnly)).not.toContain('may merge it itself');
  });

  it('never merges without the project auto-merge opt-in, which the gate refuses', async () => {
    const context = setup({ project: null });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'ACTION_DENIED:AUTO_MERGE_NOT_ENABLED', pr_number: 31 });
    expect(context.merges()).toHaveLength(0);
    const decision = context.broker.actions.receipts(OWNER, binding.workflowId).receipts.find((receipt) => receipt.step === 'merge');
    expect(decision).toMatchObject({ decision: 'DENY' });
    // The pull request stays open, so its lease is released for a remediation run but not closed.
    expect(context.lease(binding.workflowId)).toEqual({ holder_run_id: null, closed: 0 });
  });

  it('never merges once the owner withdraws the opt-in after the run started', async () => {
    const context = setup({ facts: (branch) => withFacts((facts) => { facts.pr!.headRefName = branch; facts.pr!.mergeable = 'UNKNOWN'; }) });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'RUNNING', coding_phase: 'MERGE' });
    context.policies.saveProject({ version: 1 });
    context.due(binding.workflowId);
    await context.ticks(1);
    // The pinned revision no longer matches, so the gate refuses before it even reaches the opt-in.
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED' });
    expect(String(context.run(binding.workflowId).error_code)).toMatch(/^ACTION_DENIED:(?:POLICY_STALE|AUTO_MERGE_NOT_ENABLED)$/u);
    expect(context.merges()).toHaveLength(0);
  });

  it('never merges a ship-pr run, even with the opt-in', async () => {
    const context = setup();
    const binding = await context.ship('ship-pr');
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE', merge_commit_sha: null });
    expect(context.merges()).toHaveLength(0);
    expect(runnerReceipts(context, binding.workflowId).some(([step]) => step === 'merge')).toBe(false);
  });

  it('never merges when the base branch protection cannot be read', async () => {
    const context = setup({ protection: false });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'RUNNING', coding_phase: 'MERGE' });
    expect(Number(context.run(binding.workflowId).step_failures)).toBeGreaterThan(0);
    expect(context.merges()).toHaveLength(0);
  });

  it.each<[string, (facts: Record<string, Record<string, unknown>>) => void, string]>([
    ['an unprotected base', (facts) => { facts.protection!.protected = false; }, 'MERGE_BASE_UNPROTECTED'],
    ['a failed required check', (facts) => { (facts.checkRuns!.checkRuns as Array<Record<string, unknown>>)[0]!.conclusion = 'failure'; }, 'MERGE_CHECKS_FAILED'],
    ['a requested change', (facts) => { facts.reviews!.changesRequestedBy = ['octocat']; }, 'MERGE_CHANGES_REQUESTED'],
    ['a moved head', (facts) => { facts.pr!.headRefOid = 'e'.repeat(40); }, 'MERGE_HEAD_MOVED'],
    ['an unknown state', (facts) => { facts.pr!.mergeStateStatus = 'SOMETHING_NEW'; }, 'MERGE_STATE_UNKNOWN']
  ])('stops without merging on %s and leaves the pull request open', async (_name, change, code) => {
    const context = setup({ facts: (branch) => withFacts((facts) => { facts.pr!.headRefName = branch; change(facts); }) });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: code, pr_number: 31, merge_commit_sha: null });
    expect(context.merges()).toHaveLength(0);
    expect(runnerReceipts(context, binding.workflowId).at(-1)).toEqual(['merge', 'REJECTED', code]);
  });

  it('waits for pending checks up to its bound, then stops without merging', async () => {
    const context = setup({ facts: (branch) => withFacts((facts) => { facts.pr!.headRefName = branch; facts.checkRuns!.checkRuns = []; }) });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'RUNNING', coding_phase: 'MERGE' });
    expect(Number(context.run(binding.workflowId).step_failures)).toBeGreaterThan(0);
    context.database.prepare('UPDATE interactive_coding_runs SET step_failures = ? WHERE id = ?').run(MAX_MERGE_WAITS - 1, binding.workflowId);
    context.due(binding.workflowId);
    await context.ticks(1);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'MERGE_CHECKS_PENDING' });
    expect(context.merges()).toHaveLength(0);
  });

  it('waits for an approving review up to its bound, then stops with MERGE_REVIEW_REQUIRED', async () => {
    const unreviewed = (branch: string) => withFacts((facts) => {
      facts.pr!.headRefName = branch;
      facts.reviews = { reviews: [], latestByReviewer: {}, changesRequestedBy: [], approvedBy: [] };
    });
    const context = setup({ facts: unreviewed });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'RUNNING', coding_phase: 'MERGE' });
    context.database.prepare('UPDATE interactive_coding_runs SET step_failures = ? WHERE id = ?').run(MAX_MERGE_WAITS - 1, binding.workflowId);
    context.due(binding.workflowId);
    await context.ticks(1);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'MERGE_REVIEW_REQUIRED', merge_commit_sha: null });
    expect(context.merges()).toHaveLength(0);
  });

  it('merges without a review only when the project turned the review requirement off', async () => {
    const context = setup({
      project: { version: 1, autoMerge: { method: 'rebase', requireApprovingReview: false } },
      facts: (branch) => withFacts((facts) => { facts.pr!.headRefName = branch; facts.reviews = { reviews: [], latestByReviewer: {}, changesRequestedBy: [], approvedBy: [] }; })
    });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE', merge_commit_sha: MERGE_SHA });
    expect(context.merges()[0]!.input).toMatchObject({ method: 'rebase' });
  });

  it('stops when GitHub refuses the merge, and treats an unconfirmed merge as unknown rather than done', async () => {
    const refused = setup({ merge: () => ({ ok: false, error: { code: 'CONFLICT', retryable: false } }) });
    const first = await refused.ship();
    expect(refused.run(first.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'MERGE_FAILED' });
    const unconfirmed = setup({ merge: () => json({ number: 31, state: 'OPEN', merged: false, isInMergeQueue: false }) });
    const second = await unconfirmed.ship();
    expect(unconfirmed.run(second.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'MERGE_FAILED', merge_commit_sha: null });
    expect(runnerReceipts(unconfirmed, second.workflowId).at(-1)).toEqual(['merge', 'BLOCKED', 'EFFECT_UNKNOWN']);
  });

  it('reports a pull request that entered the merge queue as MERGE_QUEUED, without a merge commit', async () => {
    const context = setup({ merge: () => json({ number: 31, state: 'OPEN', merged: false, isInMergeQueue: true }) });
    const binding = await context.ship();
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE', error_code: 'MERGE_QUEUED', merge_commit_sha: null });
    expect(context.merges()).toHaveLength(1);
    expect(runnerReceipts(context, binding.workflowId).at(-1)).toEqual(['merge', 'APPLIED', 'MERGE_QUEUED']);
    expect(context.broker.governedRun(OWNER, WORKSPACE, AGENT, 1)).toMatchObject({ state: 'COMPLETED', phase: 'DONE', errorCode: 'MERGE_QUEUED', mergeCommitSha: null });
    // An update push would drop the queued pull request from the merge queue: its lease closes.
    expect(context.lease(binding.workflowId)).toEqual({ holder_run_id: null, closed: 1 });
  });

  it('retries a merge whose answer was lost without merging twice, recognising its own merge', async () => {
    let attempts = 0;
    let merged = false;
    const context = setup({
      merge: () => {
        attempts += 1;
        merged = true;
        return { ok: false, error: { code: 'UNAVAILABLE', retryable: true } };
      },
      facts: (branch) => withFacts((facts) => { facts.pr!.headRefName = branch; if (merged) facts.pr!.state = 'MERGED'; })
    });
    const binding = await context.ship();
    context.due(binding.workflowId);
    await context.ticks(2);
    expect(attempts).toBe(1);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE' });
  });
});
