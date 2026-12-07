import type { DatabaseSync } from 'node:sqlite';
import type { CodingPhase, RunnerOperation } from '@cloud-harness/contracts';
import type { CodingActionBroker } from './agent-governance/action-broker.js';
import type { CodingGitPort } from './agent-governance/coding-git.js';
import { BundleWriteUnknownError, type BundleRequestOutcome, type BundleRun, type DeferredBundleService } from './agent-governance/deferred-bundle.js';
import { CodingWorkflowEngine, type CodingPublishPort, type CodingWorkflowRow } from './automation-coding.js';
import type { AutomationOperationResult } from './automation-service.js';
import { InteractiveMergeStep } from './interactive-merge.js';

const TICK_INTERVAL_MS = 2_000;
/** Delay before an interactive run whose agent is still working is looked at again. */
const AGENT_POLL_MS = 5_000;
/** Delay before a base check that could not read the remote runs again. */
const BASE_RETRY_MS = 5_000;
/** Base checks in a row that could not read the remote before the run stops as BASE_UNVERIFIED. */
const MAX_BASE_ATTEMPTS = 6;
/** Review bundle requests or applies in a row that threw before the run stops. */
const MAX_BUNDLE_ATTEMPTS = 6;
/** The run code each terminal bundle request outcome ends the run with. */
const BUNDLE_REQUEST_CODES: Partial<Record<BundleRequestOutcome, string>> = {
  disabled: 'APPROVALS_DISABLED', stale: 'APPROVAL_STALE', oversized: 'BUNDLE_REQUEST_FAILED'
};
/** Due runs one pass looks at. */
const BATCH = 20;
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const LIVE_AGENT = new Set(['SPAWNING', 'RUNNING', 'CANCELLING']);
/** The run columns the coding engine and this driver may write; anything else is a programming error. */
const WRITABLE = new Set([
  'coding_phase', 'base_oid', 'branch', 'commit_sha', 'pr_number', 'pr_url', 'merge_commit_sha', 'next_attempt_at', 'push_unverified_attempts', 'step_failures'
]);

type RunRow = {
  id: string; owner_id: string; workspace_id: string; agent_id: string; agent_generation: number; resource_number: number;
  rule_snapshot_json: string; project_id: string | null; coding_phase: string; base_oid: string | null; branch: string | null;
  commit_sha: string | null; pr_number: number | null; push_unverified_attempts: number; approval_generation: number; step_failures: number;
  remediates_run_id: string | null; workspace_generation: number; repository: string; approval_id: string | null;
};

export type InteractiveCodingOptions = {
  database: DatabaseSync;
  broker: CodingActionBroker;
  /** Owner-scoped runner operations, as the automation engine gets them. */
  execute(ownerId: string, operation: RunnerOperation, input: Record<string, unknown>): Promise<AutomationOperationResult>;
  /** Read-only Git inspection of the checkout. Without it a run that ships never commits (COMMIT_UNVERIFIED). */
  git?: CodingGitPort | undefined;
  /** The verified `git_push`. Without it a run that ships never pushes (COMMIT_UNVERIFIED). */
  publish?: CodingPublishPort | undefined;
  /** The runner-internal protection read of a base branch. Without it a `full-autonomy` run never merges (MERGE_STATE_UNKNOWN). */
  branchProtection?: ((ownerId: string, workspaceId: string, branch: string) => Promise<AutomationOperationResult>) | undefined;
  /**
   * Review bundles. With them, a run whose agent staged held edits asks the owner for one bundle when the
   * agent succeeded, waits, and applies or discards it once decided; without them nothing is ever staged.
   */
  bundles?: DeferredBundleService | undefined;
  now?: () => number;
  log?: ((record: Record<string, unknown>) => void) | undefined;
};

/** A JSON object from a tool's output, or undefined when it is not one. */
function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function outputOf(result: AutomationOperationResult): string {
  const output = (result.data as { output?: unknown } | undefined)?.output;
  return typeof output === 'string' ? output : '';
}

/**
 * Drives the interactive runs that `agent_spawn` admitted under a capability preset. While the agent
 * works, its brokered tools are decided action by action; this driver only watches it. A run that does
 * not ship ends with its agent. A run that ships records its base first (the checkout's HEAD, which must
 * be exactly the remote base branch's commit, so the pull request carries nothing the runner did not
 * gate) and, once the agent succeeded, hands the run to the runner-owned steps of the coding engine:
 * verify, commit, create-only `agent/` push and pull request, each decided by the gate, recorded and
 * traced. A `full-autonomy` run whose pull request opened then enters the merge step, which merges only
 * under the Project's explicit auto-merge opt-in, a protected base branch, every required check green on
 * the exact head commit and no requested changes; anything unknown leaves the pull request open.
 * Nothing here comes from the agent: the publish settings were the caller's explicit spawn
 * arguments and the repository and project were resolved at admission. The only owner decision a run
 * waits on here is its review bundle (the held edits its agent staged, decided once when the agent
 * succeeded); a runner step the gate holds for approval still fails closed. Turning coding off (the kill
 * switch) fails every run.
 */
export class InteractiveCodingDriver {
  private readonly database: DatabaseSync;
  private readonly broker: CodingActionBroker;
  private readonly engine: CodingWorkflowEngine;
  private readonly merge: InteractiveMergeStep;
  private readonly execute: InteractiveCodingOptions['execute'];
  private readonly bundles: DeferredBundleService | undefined;
  private readonly now: () => number;
  private readonly log: (record: Record<string, unknown>) => void;
  private readonly steps = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;

  constructor(options: InteractiveCodingOptions) {
    this.database = options.database;
    this.broker = options.broker;
    this.execute = options.execute;
    this.bundles = options.bundles;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
    this.engine = new CodingWorkflowEngine(options.broker, {
      call: async (ownerId, operation, input) => await this.call(ownerId, operation, input),
      update: (id, fields) => this.update(id, fields),
      fail: (id, code, fields) => { this.finish(id, 'FAILED', code, fields ?? {}); },
      complete: (id, fields) => { this.completed(id, fields); },
      now: () => this.now(),
      ...(options.git ? { git: options.git } : {}),
      ...(options.publish ? { publish: options.publish } : {})
    });
    this.merge = new InteractiveMergeStep(options.broker, {
      call: async (ownerId, operation, input) => await this.call(ownerId, operation, input),
      branchProtection: options.branchProtection,
      update: (id, fields) => this.update(id, fields),
      fail: (id, code) => { this.finish(id, 'FAILED', code, {}); },
      // Merged, or entered the merge queue: either way the lease closes, since an update push would
      // drop a queued pull request from the queue. A queue that later ejects it needs a new ship run.
      complete: (id, fields, outcome) => { this.finish(id, 'COMPLETED', outcome ?? null, fields, true); },
      now: () => this.now()
    });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.schedule(); }, TICK_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
    await Promise.all(this.steps.values());
  }

  /** Runs one pass and waits for the steps it launched. */
  async tick(): Promise<void> {
    await this.schedule();
    await Promise.all(this.steps.values());
  }

  private async schedule(): Promise<void> {
    if (this.inFlight) return await this.inFlight;
    this.inFlight = this.pass().catch((error: unknown) => {
      this.log({ event: 'interactive_coding_tick_failed', error: error instanceof Error ? error.name : 'unknown' });
    }).finally(() => { this.inFlight = undefined; });
    return await this.inFlight;
  }

  private async pass(): Promise<void> {
    // Bytes staged for runs that ended are dropped, and a bundle nobody waits for any more is withdrawn.
    this.bundles?.reconcile();
    if (!this.broker.isEnabled) {
      // The kill switch: every running interactive run stops, and with it its agent's brokered tools.
      const running = this.database.prepare("SELECT id FROM interactive_coding_runs WHERE state IN ('RUNNING', 'WAITING_FOR_HUMAN')").all() as { id: string }[];
      for (const { id } of running) this.finish(id, 'FAILED', 'CODING_DISABLED', {});
      return;
    }
    if (!this.broker.remediationEnabled) {
      // The remediation kill switch: running remediation runs stop before they can push again.
      const running = this.database.prepare(`SELECT id FROM interactive_coding_runs WHERE remediates_run_id IS NOT NULL
        AND state IN ('RUNNING', 'WAITING_FOR_HUMAN')`).all() as { id: string }[];
      for (const { id } of running) this.finish(id, 'FAILED', 'REMEDIATION_DISABLED', {});
    }
    const due = this.database.prepare(`SELECT id, owner_id, workspace_id, agent_id, agent_generation, resource_number, rule_snapshot_json, project_id,
      coding_phase, base_oid, branch, commit_sha, pr_number, push_unverified_attempts, approval_generation, step_failures, remediates_run_id,
      workspace_generation, repository, approval_id
      FROM interactive_coding_runs WHERE state = 'RUNNING' AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ${BATCH}`)
      .all(this.now()) as RunRow[];
    for (const row of due) {
      if (this.steps.has(row.id)) continue;
      const step = this.step(row).catch((error: unknown) => {
        this.log({ event: 'interactive_coding_step_failed', error: error instanceof Error ? error.name : 'unknown' });
        this.update(row.id, { next_attempt_at: this.now() + BASE_RETRY_MS });
      }).finally(() => { this.steps.delete(row.id); });
      this.steps.set(row.id, step);
    }
    for (const run of this.bundles?.decidedRuns(BATCH) ?? []) {
      if (this.steps.has(run.id)) continue;
      const step = Promise.resolve().then(() => { this.settleWaiting(run); }).catch((error: unknown) => {
        this.log({ event: 'interactive_bundle_settle_failed', error: error instanceof Error ? error.name : 'unknown' });
      }).finally(() => { this.steps.delete(run.id); });
      this.steps.set(run.id, step);
    }
  }

  /**
   * A waiting run whose bundle the owner decided (or that expired): an approve resumes the run, which then
   * applies the bundle on its next step; a deny, an expiry or a stale workspace discards the staged bytes
   * and fails the run.
   */
  private settleWaiting(run: BundleRun): void {
    const bundles = this.bundles!;
    const approval = bundles.approvalOf(run);
    if (!approval || approval.state === 'PENDING') return;
    if (approval.state === 'APPROVED' || approval.state === 'CONSUMED') {
      const now = this.now();
      this.database.prepare(`UPDATE interactive_coding_runs SET state = 'RUNNING',
        paused_ms = paused_ms + MAX(0, ? - COALESCE(waiting_since, ?)), waiting_since = NULL, next_attempt_at = ?, step_failures = 0, updated_at = ?
        WHERE id = ? AND state = 'WAITING_FOR_HUMAN' AND approval_id = ?`).run(now, now, now, now, run.id, approval.approvalId);
      return;
    }
    bundles.discard(run.id);
    this.finish(run.id, 'FAILED', bundles.endedCode(approval), {});
  }

  /**
   * The review bundle of a run whose agent succeeded. True when the bundle decided the run's next state
   * (it now waits, retries, or failed); false when there is nothing staged, or the approved bundle was
   * applied and the run goes on as if the agent had written the files itself. A request or apply that
   * throws is tried again a bounded number of times, like the other steps. The run then stops as
   * BUNDLE_REQUEST_FAILED when the owner was never asked, as EFFECT_UNKNOWN when the last write's outcome
   * is unknown, and as BUNDLE_APPLY_FAILED otherwise; an approval not yet spent is revoked as stale.
   */
  private async finalizeBundle(row: RunRow): Promise<boolean> {
    const bundles = this.bundles;
    if (!bundles?.hasEntries(row.id)) return false;
    const approval = bundles.approvalOf(row);
    try {
      if (!approval) {
        const outcome = await bundles.request(row);
        const code = BUNDLE_REQUEST_CODES[outcome];
        if (code !== undefined) this.finish(row.id, 'FAILED', code, {});
        return true;
      }
      if (approval.state === 'APPROVED' || approval.state === 'CONSUMED') {
        const result = await bundles.apply(row, approval);
        if (result.ok) return false;
        this.finish(row.id, 'FAILED', result.code, {});
        return true;
      }
    } catch (error) {
      this.log({ event: 'interactive_bundle_step_failed', error: error instanceof Error ? error.name : 'unknown' });
      const attempts = row.step_failures + 1;
      if (attempts < MAX_BUNDLE_ATTEMPTS) {
        this.update(row.id, { step_failures: attempts, next_attempt_at: this.now() + BASE_RETRY_MS });
        return true;
      }
      bundles.abandon(row);
      const code = !approval ? 'BUNDLE_REQUEST_FAILED' : error instanceof BundleWriteUnknownError ? 'EFFECT_UNKNOWN' : 'BUNDLE_APPLY_FAILED';
      this.finish(row.id, 'FAILED', code, {});
      return true;
    }
    bundles.discard(row.id);
    this.finish(row.id, 'FAILED', bundles.endedCode(approval), {});
    return true;
  }

  private async step(row: RunRow): Promise<void> {
    const engineRow: CodingWorkflowRow = { ...row, run_kind: 'interactive' };
    if (row.coding_phase === ('MERGE' satisfies CodingPhase)) {
      const binding = this.broker.binding(row.owner_id, row.id);
      if (!binding) {
        this.finish(row.id, 'FAILED', 'CODING_RULE_INVALID', {});
        return;
      }
      return await this.merge.advance(row, binding);
    }
    if (row.coding_phase !== ('AGENT' satisfies CodingPhase)) return await this.engine.advance(engineRow);
    const binding = this.broker.binding(row.owner_id, row.id);
    if (!binding) {
      this.finish(row.id, 'FAILED', 'CODING_RULE_INVALID', {});
      return;
    }
    if (binding.coding !== null && row.base_oid === null) {
      if (row.remediates_run_id !== null) await this.recordLeaseBase(row);
      else await this.recordBase(row, binding.coding.baseBranch);
      return;
    }
    // A run resumed by an approved bundle already had a successful agent; it applies the bundle now.
    const decided = this.bundles?.approvalOf(row);
    if (decided?.state === 'APPROVED' || decided?.state === 'CONSUMED') {
      if (await this.finalizeBundle(row)) return;
    } else {
      const status = this.agentStatus(row);
      if (status !== null && LIVE_AGENT.has(status)) {
        this.update(row.id, { next_attempt_at: this.now() + AGENT_POLL_MS });
        return;
      }
      if (status !== 'SUCCEEDED') {
        this.finish(row.id, 'FAILED', `CODING_AGENT_FAILED:${status ?? 'LOST'}`, {});
        return;
      }
      if (await this.finalizeBundle(row)) return;
    }
    if (binding.coding === null) {
      this.finish(row.id, 'COMPLETED', null, { coding_phase: 'DONE' satisfies CodingPhase });
      return;
    }
    this.update(row.id, { coding_phase: 'VERIFY' satisfies CodingPhase, next_attempt_at: this.now() });
  }

  /**
   * Records the commit the run publishes on top of: the checkout's HEAD, which must be exactly the remote
   * base branch's commit. A checkout ahead of it (earlier local commits, or the agent's own) would put
   * commits nobody gated into the pull request, so the run stops as BASE_UNVERIFIED. A remote that cannot
   * be read is asked again a bounded number of times.
   */
  private async recordBase(row: RunRow, baseBranch: string): Promise<void> {
    const log = await this.call(row.owner_id, 'git_log', { workspaceId: row.workspace_id, limit: 1 });
    const head = outputOf(log).split('\t')[0]?.trim() ?? '';
    const remote = await this.call(row.owner_id, 'github_read', { workspaceId: row.workspace_id, action: 'ref_get', ref: `refs/heads/${baseBranch}` });
    let parsed: { exists?: unknown; oid?: unknown } | undefined;
    try {
      parsed = remote.ok ? JSON.parse(outputOf(remote)) as { exists?: unknown; oid?: unknown } : undefined;
    } catch {
      parsed = undefined;
    }
    const readable = log.ok && SHA.test(head) && (parsed?.exists === false || (parsed?.exists === true && typeof parsed.oid === 'string'));
    if (!readable) {
      const attempts = row.step_failures + 1;
      if (attempts >= MAX_BASE_ATTEMPTS) this.finish(row.id, 'FAILED', 'BASE_UNVERIFIED', {});
      else this.update(row.id, { step_failures: attempts, next_attempt_at: this.now() + BASE_RETRY_MS });
      return;
    }
    if (parsed?.exists !== true || parsed.oid !== head) {
      this.finish(row.id, 'FAILED', 'BASE_UNVERIFIED', {});
      return;
    }
    this.update(row.id, { base_oid: head, step_failures: 0, next_attempt_at: this.now() });
  }

  /**
   * Records the base of a remediation run: the commit the runner last pushed to the leased branch, read
   * from the lease (never from the remote or the caller). The checkout's HEAD must be exactly that commit,
   * so the update carries nothing the runner did not gate; the remote branch must still hold it; and the
   * leased pull request must still be open on this branch at that commit. A pull request merged or closed
   * outside the runner closes the lease, so no later remediation can push onto it; anything else that does
   * not match stops the run as LEASE_STALE before the agent's change is committed. A read that fails is
   * asked again a bounded number of times.
   */
  private async recordLeaseBase(row: RunRow): Promise<void> {
    const lease = this.broker.heldLease(row.owner_id, row.id);
    if (!lease || lease.branch !== row.branch) {
      this.finish(row.id, 'FAILED', 'LEASE_NOT_OWNED', {});
      return;
    }
    const [log, remote, view] = await Promise.all([
      this.call(row.owner_id, 'git_log', { workspaceId: row.workspace_id, limit: 1 }),
      this.call(row.owner_id, 'github_read', { workspaceId: row.workspace_id, action: 'ref_get', ref: `refs/heads/${lease.branch}` }),
      this.call(row.owner_id, 'github_read', { workspaceId: row.workspace_id, action: 'pr_view', prNumber: lease.prNumber })
    ]);
    const head = outputOf(log).split('\t')[0]?.trim() ?? '';
    const parsed = remote.ok ? jsonRecord(outputOf(remote)) : undefined;
    const pr = view.ok ? jsonRecord(outputOf(view)) : undefined;
    const readable = log.ok && SHA.test(head)
      && (parsed?.exists === false || (parsed?.exists === true && typeof parsed.oid === 'string'))
      && typeof pr?.state === 'string' && typeof pr.headRefOid === 'string';
    if (!readable) {
      const attempts = row.step_failures + 1;
      if (attempts >= MAX_BASE_ATTEMPTS) this.finish(row.id, 'FAILED', 'BASE_UNVERIFIED', {});
      else this.update(row.id, { step_failures: attempts, next_attempt_at: this.now() + BASE_RETRY_MS });
      return;
    }
    if (pr.state !== 'OPEN') {
      // Merged or closed on GitHub: the branch is no longer this run's pull request to update.
      this.broker.releaseLease(row.id, true);
      this.finish(row.id, 'FAILED', 'LEASE_STALE', {});
      return;
    }
    if (head !== lease.headSha || parsed?.exists !== true || parsed.oid !== lease.headSha
      || pr.headRefOid !== lease.headSha || pr.headRefName !== lease.branch) {
      this.finish(row.id, 'FAILED', 'LEASE_STALE', {});
      return;
    }
    this.update(row.id, { base_oid: lease.headSha, step_failures: 0, next_attempt_at: this.now() });
  }

  /**
   * A run whose pull request is open ends here, except one admitted under `full-autonomy`: it goes on to
   * the merge step, where the gate and the readiness checks decide whether it merges at all.
   */
  private completed(id: string, fields: Record<string, string | number | null>): void {
    if (fields.coding_phase === ('DONE' satisfies CodingPhase) && typeof fields.pr_number === 'number') {
      const run = this.database.prepare('SELECT owner_id, preset, remediates_run_id FROM interactive_coding_runs WHERE id = ?')
        .get(id) as { owner_id: string; preset: string; remediates_run_id: string | null } | undefined;
      // A ship run's branch and pushed commit are leased once its pull request opened, so a later
      // remediation run can prove the branch is this run's own; the merge step keeps holding it.
      if (run && run.remediates_run_id === null && typeof fields.pr_url === 'string') {
        this.broker.openBranchLease(run.owner_id, id, fields.pr_number, fields.pr_url, run.preset === 'full-autonomy');
      }
      if (run?.preset === 'full-autonomy') {
        this.update(id, { ...fields, coding_phase: 'MERGE' satisfies CodingPhase, step_failures: 0, next_attempt_at: this.now() });
        return;
      }
    }
    this.finish(id, 'COMPLETED', null, fields);
  }

  /** The admitted agent generation's status; null when it no longer exists. */
  private agentStatus(row: RunRow): string | null {
    const present = this.database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get();
    if (!present) return null;
    const agent = this.database.prepare('SELECT status FROM agents WHERE owner_id = ? AND id = ? AND generation = ?')
      .get(row.owner_id, row.agent_id, row.agent_generation) as { status: string } | undefined;
    return agent?.status ?? null;
  }

  private async call(ownerId: string, operation: RunnerOperation, input: Record<string, unknown>): Promise<AutomationOperationResult> {
    try {
      return await this.execute(ownerId, operation, input);
    } catch (error) {
      const record = error as { code?: unknown; retryable?: unknown };
      if (typeof record?.code === 'string') return { ok: false, error: { code: record.code, retryable: record.retryable === true } };
      this.log({ event: 'interactive_coding_operation_failed', operation, error: error instanceof Error ? error.name : 'unknown' });
      return { ok: false, error: { code: 'INTERNAL', retryable: true } };
    }
  }

  private assignments(fields: Record<string, string | number | null>): { sql: string; values: (string | number | null)[] } {
    for (const key of Object.keys(fields)) {
      if (!WRITABLE.has(key)) throw new Error(`interactive run column ${key} is not writable`);
    }
    return { sql: Object.keys(fields).map((key) => `, ${key} = ?`).join(''), values: Object.values(fields) };
  }

  /** Updates a run that is still running; false when it already ended. */
  private update(id: string, fields: Record<string, string | number | null>): boolean {
    const { sql, values } = this.assignments(fields);
    const result = this.database.prepare(`UPDATE interactive_coding_runs SET updated_at = ?${sql} WHERE id = ? AND state = 'RUNNING'`)
      .run(this.now(), ...values, id);
    return Number(result.changes) === 1;
  }

  /** Ends a run and releases the branch lease it held; `close`: its pull request merged or entered the merge queue, which closes the lease. */
  private finish(id: string, state: 'FAILED' | 'COMPLETED', code: string | null, fields: Record<string, string | number | null>, close = false): void {
    const { sql, values } = this.assignments(fields);
    this.database.prepare(`UPDATE interactive_coding_runs SET state = ?, error_code = ?, updated_at = ?${sql}
      WHERE id = ? AND state IN ('RUNNING', 'WAITING_FOR_HUMAN')`).run(state, code === null ? null : code.slice(0, 100), this.now(), ...values, id);
    this.broker.releaseLease(id, close);
  }
}
