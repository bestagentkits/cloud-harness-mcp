import type { CodingPhase, RunnerOperation } from '@cloud-harness/contracts';
import type { CodingActionBroker, CodingBinding } from './agent-governance/action-broker.js';
import type { CodingActionRecord } from './agent-governance/action-store.js';
import { refusalCode } from './automation-coding.js';
import type { AutomationOperationResult } from './automation-service.js';

/** Delay before a run whose pull request is not ready yet (checks pending, mergeability unknown) is looked at again. */
export const MERGE_POLL_MS = 30_000;
/** Looks at a pull request that is not ready yet before the run stops without merging (about one hour). */
export const MAX_MERGE_WAITS = 120;
/** Bound on the gate decision of the merge. */
const GATE_TIMEOUT_MS = 60_000;
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const RETRYABLE_CODES = new Set(['UNAVAILABLE', 'TIMEOUT', 'GITHUB_RATE_LIMITED', 'INTERNAL', 'UNKNOWN_REMOTE_STATE']);

/** Why a pull request is not merged. Each is final: nothing the run does later can turn it into a merge. */
export const MERGE_REFUSAL_CODES = [
  'MERGE_PR_NOT_OPEN', 'MERGE_PR_DRAFT', 'MERGE_PR_MISMATCH', 'MERGE_HEAD_MOVED', 'MERGE_CHANGES_REQUESTED', 'MERGE_CONFLICT',
  'MERGE_BRANCH_BEHIND', 'MERGE_BASE_UNPROTECTED', 'MERGE_CHECKS_FAILED', 'MERGE_STATE_UNKNOWN'
] as const;
export type MergeRefusalCode = (typeof MERGE_REFUSAL_CODES)[number];
/**
 * The outcome code of a run that completed without a merge commit: the pull request entered the base
 * branch's merge queue, which runs the required checks again and may still drop it. It is not a merge.
 */
export const MERGE_QUEUED = 'MERGE_QUEUED';
export type MergeOutcomeCode = typeof MERGE_QUEUED;

export type MergeVerdict =
  | { kind: 'ready' }
  /** Not ready yet, and it may become ready on its own (a check still running, mergeability being computed). */
  | { kind: 'wait'; reason: 'MERGE_CHECKS_PENDING' | 'MERGE_STATE_PENDING' }
  | { kind: 'refuse'; code: MergeRefusalCode };

/** What the runner read from GitHub about the pull request, its base branch and its head commit. */
export type MergeFacts = {
  /** `github_read pr_view` output. */
  pr: unknown;
  /** `github_read pr_reviews` output. */
  reviews: unknown;
  /** The runner-internal branch protection read of the base branch. */
  protection: unknown;
  /** `github_read check_runs_list` output for the head commit. */
  checkRuns: unknown;
  /** `github_read commit_status_get` output for the head commit. */
  statuses: unknown;
};

export type MergeExpectation = { branch: string; baseBranch: string; commitSha: string };

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value as string[] : undefined;

const refuse = (code: MergeRefusalCode): MergeVerdict => ({ kind: 'refuse', code });
const UNKNOWN = refuse('MERGE_STATE_UNKNOWN');

/** GitHub's review decisions that block nothing on their own; CHANGES_REQUESTED refuses, anything else is unknown. */
const REVIEW_DECISIONS = new Set(['APPROVED', 'REVIEW_REQUIRED', '']);
/** Merge states that let a merge go ahead once every required check is green. */
const MERGEABLE_STATES = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE']);
/** Merge states that may change on their own, such as a review still required or GitHub still computing. */
const PENDING_STATES = new Set(['BLOCKED', 'UNKNOWN']);
const CHECK_RUN_STATUSES = new Set(['queued', 'in_progress', 'completed', 'waiting', 'requested', 'pending']);
const STATUS_STATES = new Set(['success', 'pending', 'failure', 'error']);

/**
 * Whether a `full-autonomy` run may merge its pull request now. It fails closed: anything it cannot
 * read or does not recognise refuses (MERGE_STATE_UNKNOWN); the pull request must be open, not a draft,
 * still on the run's branch, base and exact commit, without a requested change and without conflicts;
 * the base branch must be protected and require at least one status check; and every required check must
 * be green on that exact commit. Green means a completed check run that succeeded or a successful commit
 * status: a neutral, skipped, cancelled or stale result is not green. A check still running waits.
 */
export function mergeReadiness(facts: MergeFacts, expected: MergeExpectation): MergeVerdict {
  const pr = record(facts.pr);
  if (!pr || typeof pr.state !== 'string' || typeof pr.isDraft !== 'boolean') return UNKNOWN;
  if (pr.state !== 'OPEN') return refuse('MERGE_PR_NOT_OPEN');
  if (pr.isDraft) return refuse('MERGE_PR_DRAFT');
  if (pr.headRefName !== expected.branch || pr.baseRefName !== expected.baseBranch) return refuse('MERGE_PR_MISMATCH');
  if (typeof pr.headRefOid !== 'string' || !SHA.test(pr.headRefOid)) return UNKNOWN;
  if (pr.headRefOid !== expected.commitSha) return refuse('MERGE_HEAD_MOVED');
  const decision = pr.reviewDecision ?? '';
  if (decision === 'CHANGES_REQUESTED') return refuse('MERGE_CHANGES_REQUESTED');
  if (typeof decision !== 'string' || !REVIEW_DECISIONS.has(decision)) return UNKNOWN;
  const reviews = record(facts.reviews);
  const changesRequestedBy = strings(reviews?.changesRequestedBy);
  if (!changesRequestedBy) return UNKNOWN;
  if (changesRequestedBy.length > 0) return refuse('MERGE_CHANGES_REQUESTED');
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return refuse('MERGE_CONFLICT');
  if (pr.mergeStateStatus === 'BEHIND') return refuse('MERGE_BRANCH_BEHIND');
  if (pr.mergeStateStatus === 'DRAFT') return refuse('MERGE_PR_DRAFT');
  if (pr.mergeable !== 'MERGEABLE' && pr.mergeable !== 'UNKNOWN') return UNKNOWN;
  if (typeof pr.mergeStateStatus !== 'string' || (!MERGEABLE_STATES.has(pr.mergeStateStatus) && !PENDING_STATES.has(pr.mergeStateStatus))) return UNKNOWN;

  const protection = record(facts.protection);
  const required = strings(protection?.requiredChecks);
  if (!protection || typeof protection.protected !== 'boolean' || !required) return UNKNOWN;
  // Without a protected base that requires checks, "every required check is green" would hold for nothing.
  if (!protection.protected || required.length === 0) return refuse('MERGE_BASE_UNPROTECTED');

  const checks = checkResults(facts.checkRuns, facts.statuses, expected.commitSha);
  if (!checks) return UNKNOWN;
  let pending = false;
  for (const context of required) {
    const state = checks.get(context) ?? 'missing';
    if (state === 'failed') return refuse('MERGE_CHECKS_FAILED');
    if (state !== 'green') pending = true;
  }
  if (pending) return { kind: 'wait', reason: 'MERGE_CHECKS_PENDING' };
  if (pr.mergeable !== 'MERGEABLE' || !MERGEABLE_STATES.has(pr.mergeStateStatus)) return { kind: 'wait', reason: 'MERGE_STATE_PENDING' };
  return { kind: 'ready' };
}

type CheckState = 'green' | 'pending' | 'failed';

/**
 * The state of each check context on the head commit, from its check runs and commit statuses. A context
 * with both is green only when both are. Null when either listing is malformed or names another commit.
 */
function checkResults(checkRuns: unknown, statuses: unknown, commitSha: string): Map<string, CheckState> | null {
  const runs = record(checkRuns);
  const status = record(statuses);
  if (!runs || !Array.isArray(runs.checkRuns) || !status || !Array.isArray(status.statuses)) return null;
  if (typeof status.sha === 'string' && status.sha !== commitSha) return null;
  const states = new Map<string, CheckState>();
  const merge = (context: string, state: CheckState) => {
    const previous = states.get(context);
    if (previous === 'failed' || state === 'failed') states.set(context, 'failed');
    else if (previous === 'pending' || state === 'pending') states.set(context, 'pending');
    else states.set(context, 'green');
  };
  for (const entry of runs.checkRuns as unknown[]) {
    const run = record(entry);
    if (!run || typeof run.name !== 'string' || typeof run.status !== 'string' || !CHECK_RUN_STATUSES.has(run.status)) return null;
    if (run.headSha !== commitSha) return null;
    if (run.status !== 'completed') merge(run.name, 'pending');
    else merge(run.name, run.conclusion === 'success' ? 'green' : 'failed');
  }
  for (const entry of status.statuses as unknown[]) {
    const item = record(entry);
    if (!item || typeof item.context !== 'string' || typeof item.state !== 'string' || !STATUS_STATES.has(item.state)) return null;
    merge(item.context, item.state === 'success' ? 'green' : item.state === 'pending' ? 'pending' : 'failed');
  }
  return states;
}

export type MergeRunRow = {
  id: string; owner_id: string; branch: string | null; commit_sha: string | null; pr_number: number | null; step_failures: number;
};

export type InteractiveMergeHost = {
  call(ownerId: string, operation: RunnerOperation, input: Record<string, unknown>): Promise<AutomationOperationResult>;
  /** The runner-internal protection read of a base branch; without it nothing merges (MERGE_STATE_UNKNOWN). */
  branchProtection?: ((ownerId: string, workspaceId: string, branch: string) => Promise<AutomationOperationResult>) | undefined;
  update(id: string, fields: Record<string, string | number | null>): boolean;
  fail(id: string, code: string): void;
  /** Ends the run COMPLETED; `outcome` is the run's outcome code when it completed without a merge commit yet (MERGE_QUEUED). */
  complete(id: string, fields: Record<string, string | number | null>, outcome?: MergeOutcomeCode): void;
  now(): number;
};

function outputJson(result: AutomationOperationResult): unknown {
  const output = (result.data as { output?: unknown } | undefined)?.output;
  if (typeof output !== 'string') return undefined;
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
}

const bounded = (value: string) => value.slice(0, 100);

/**
 * The last runner-owned step of an interactive `full-autonomy` run that ships: merging the pull request
 * it opened. The gate decides a `merge` first, which it denies without the project's auto-merge opt-in;
 * then the runner reads the pull request, its reviews, the base branch's protection and the head commit's
 * checks from GitHub and merges only when `mergeReadiness` says so, pinned to the exact head commit. A
 * merge that GitHub refuses, or that cannot be told apart from one, stops the run; nothing is retried
 * past the bound, and nothing comes from the agent.
 */
export class InteractiveMergeStep {
  constructor(private readonly broker: CodingActionBroker, private readonly host: InteractiveMergeHost) {}

  async advance(row: MergeRunRow, binding: CodingBinding): Promise<void> {
    const workspaceId = binding.workspaceId;
    const baseBranch = binding.coding?.baseBranch;
    const { branch, commit_sha: commitSha, pr_number: prNumber } = row;
    if (!workspaceId || !baseBranch || !branch || !commitSha || !prNumber) {
      this.host.fail(row.id, 'CODING_RULE_INVALID');
      return;
    }
    const admission = await this.broker.begin({
      binding, origin: 'runner', step: 'merge', idempotencyKey: `automation:${row.id}:merge`,
      descriptor: { version: 1, actionClass: 'merge', repository: binding.repository, branch }, signal: AbortSignal.timeout(GATE_TIMEOUT_MS)
    });
    if (!admission.allowed) {
      this.broker.traceRefusal(binding, admission.record);
      // There is no approvals port for interactive runs: a merge the gate holds for a human fails closed.
      this.host.fail(row.id, admission.decision?.decision === 'REQUIRE_APPROVAL' && !admission.refusal ? 'ACTION_DENIED:APPROVALS_DISABLED' : refusalCode(admission));
      return;
    }
    const action = admission.record;
    if (action.state === 'APPLIED') {
      const queued = action.outcome.errorCode === MERGE_QUEUED;
      this.host.complete(row.id, { coding_phase: 'DONE' satisfies CodingPhase, merge_commit_sha: queued ? null : action.outcome.commitSha ?? null }, ...(queued ? [MERGE_QUEUED] as const : []));
      return;
    }
    if (action.state !== 'INTENT' && action.state !== 'DISPATCHED' && action.state !== 'UNKNOWN') {
      this.host.fail(row.id, 'MERGE_FAILED');
      return;
    }
    const startedAt = this.host.now();
    const method = this.broker.autoMergeMethod(binding);
    if (method === null) return this.refused(row, binding, action, 'ACTION_DENIED:AUTO_MERGE_NOT_ENABLED', startedAt);
    const facts = await this.read(row.owner_id, workspaceId, prNumber, baseBranch, commitSha);
    const pr = record(facts?.pr);
    if (action.state !== 'INTENT' && pr?.state === 'MERGED' && pr.headRefOid === commitSha) {
      // An earlier attempt merged it but its answer was lost: the merge of this exact commit is the run's own.
      this.broker.settle(binding, action, 'APPLIED', { prNumber }, startedAt);
      this.host.complete(row.id, { coding_phase: 'DONE' satisfies CodingPhase, merge_commit_sha: null });
      return;
    }
    const verdict = facts ? mergeReadiness(facts, { branch, baseBranch, commitSha }) : { kind: 'wait' as const, reason: 'MERGE_STATE_PENDING' as const };
    if (verdict.kind === 'refuse') return this.refused(row, binding, action, verdict.code, startedAt);
    if (verdict.kind === 'wait') return this.wait(row, binding, action, facts ? verdict.reason : 'MERGE_STATE_UNKNOWN', startedAt);
    if (!this.broker.dispatched(action)) return;
    const merged = await this.host.call(row.owner_id, 'github_action', {
      workspaceId, action: 'pr_merge', prNumber, method, matchHeadCommit: commitSha,
      // A retry after a lost answer replays the first merge's result instead of merging again.
      idempotencyKey: `merge:${row.id}`
    });
    if (!merged.ok) {
      const code = merged.error?.code ?? 'UNKNOWN';
      if (merged.error?.retryable === true || RETRYABLE_CODES.has(code)) {
        this.broker.settle(binding, action, 'UNKNOWN', { errorCode: bounded(code) }, startedAt);
        return this.wait(row, binding, action, 'MERGE_STATE_UNKNOWN', startedAt);
      }
      this.broker.settle(binding, action, 'REJECTED', { errorCode: bounded(code) }, startedAt);
      this.host.fail(row.id, 'MERGE_FAILED');
      return;
    }
    const result = record(outputJson(merged));
    const mergeSha = record(result?.mergeCommit)?.oid;
    if (result?.merged === true) {
      const sha = typeof mergeSha === 'string' && SHA.test(mergeSha) ? mergeSha : null;
      this.broker.settle(binding, action, 'APPLIED', { prNumber, ...(sha ? { commitSha: sha } : {}) }, startedAt);
      this.host.complete(row.id, { coding_phase: 'DONE' satisfies CodingPhase, merge_commit_sha: sha });
      return;
    }
    if (result?.isInMergeQueue === true) {
      // The base branch merges through a merge queue, which runs the required checks again before it merges.
      // The run reports MERGE_QUEUED rather than a plain DONE, and no merge commit, until GitHub merges it.
      this.broker.settle(binding, action, 'APPLIED', { prNumber, errorCode: MERGE_QUEUED }, startedAt);
      this.host.complete(row.id, { coding_phase: 'DONE' satisfies CodingPhase, merge_commit_sha: null }, MERGE_QUEUED);
      return;
    }
    // GitHub accepted the call but the pull request is not merged, or its state could not be read back.
    this.broker.settle(binding, action, 'BLOCKED', { errorCode: 'EFFECT_UNKNOWN' }, startedAt);
    this.host.fail(row.id, 'MERGE_FAILED');
  }

  /** Everything the readiness check needs; null when a read failed or its output is not JSON. */
  private async read(ownerId: string, workspaceId: string, prNumber: number, baseBranch: string, commitSha: string): Promise<MergeFacts | null> {
    if (!this.host.branchProtection) return null;
    const [pr, reviews, protection, checkRuns, statuses] = await Promise.all([
      this.host.call(ownerId, 'github_read', { workspaceId, action: 'pr_view', prNumber }),
      this.host.call(ownerId, 'github_read', { workspaceId, action: 'pr_reviews', prNumber }),
      this.host.branchProtection(ownerId, workspaceId, baseBranch),
      this.host.call(ownerId, 'github_read', { workspaceId, action: 'check_runs_list', sha: commitSha, limit: 100 }),
      this.host.call(ownerId, 'github_read', { workspaceId, action: 'commit_status_get', sha: commitSha, limit: 100 })
    ]);
    if (![pr, reviews, protection, checkRuns, statuses].every((result) => result.ok)) return null;
    const facts = { pr: outputJson(pr), reviews: outputJson(reviews), protection: outputJson(protection), checkRuns: outputJson(checkRuns), statuses: outputJson(statuses) };
    return Object.values(facts).some((value) => value === undefined) ? null : facts;
  }

  private refused(row: MergeRunRow, binding: CodingBinding, action: CodingActionRecord, code: string, startedAt: number): void {
    this.broker.settle(binding, action, 'REJECTED', { errorCode: bounded(code) }, startedAt);
    this.host.fail(row.id, bounded(code));
  }

  /** Looks again later, up to the bound; the run then stops without merging, with the reason it waited for. */
  private wait(row: MergeRunRow, binding: CodingBinding, action: CodingActionRecord, reason: string, startedAt: number): void {
    const waits = row.step_failures + 1;
    if (waits >= MAX_MERGE_WAITS) return this.refused(row, binding, action, reason, startedAt);
    this.host.update(row.id, { step_failures: waits, next_attempt_at: this.host.now() + MERGE_POLL_MS });
  }
}
