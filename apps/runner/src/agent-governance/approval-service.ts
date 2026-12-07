import type { DatabaseSync } from 'node:sqlite';
import {
  AgentApprovalsRunnerDataSchemas,
  AgentApprovalsRunnerRequestSchema,
  type AgentApprovalDiff,
  type AgentApprovalsRunnerErrorCode,
  type AgentApprovalsRunnerRequest,
  type AgentApprovalsRunnerResponse,
  type AutomationWorkflowState,
  type GateDecision,
  type RunnerPrincipalSelector
} from '@cloud-harness/contracts';
import type { AgentApprovalTraceSink, TraceApprovalEvent } from '../agent-trace-recorder.js';
import { emitApprovalEvent, withEventSavepoint, type ApprovalEventItem } from '../event-outbox.js';
import {
  automationNotificationLink,
  emitAgentWaitingForHumanNotification,
  emitApprovalDecidedNotification,
  emitWaitingForHumanNotification
} from '../notifications/notification-emitter.js';
import type { CodingActionRecord } from './action-store.js';
import { AgentApprovalStore, approvalSummary, type AgentApprovalRecord } from './approval-store.js';
import type { BundleApprovalRequest } from './deferred-bundle.js';

/** PENDING approvals the sweeper settles per pass; the rest wait for the next pass. */
const SWEEP_BATCH = 50;

export class AgentApprovalError extends Error {
  constructor(readonly code: AgentApprovalsRunnerErrorCode, message: string) {
    super(message);
  }
}

/** A rollback that is not a failure: the guarded workflow transition did not apply. */
class TransitionLost extends Error {}

/** The workflow transitions an approval drives, guarded by the workflow's current state. Run inside the caller's savepoint. */
export type ApprovalWorkflowPort = {
  /** RUNNING to WAITING_FOR_HUMAN, recording the approval and when the wait started; false when it already left RUNNING. */
  wait(workflowId: string, approvalId: string, generation: number, at: number): boolean;
  /** WAITING_FOR_HUMAN to RUNNING for this approval, adding the wait to the paused time; false when it is not waiting for it. */
  resume(workflowId: string, approvalId: string, at: number): boolean;
  /** WAITING_FOR_HUMAN to FAILED with the code; false when it is not waiting. */
  fail(workflowId: string, code: string, actor: 'system' | 'owner'): boolean;
};

export type AgentApprovalAudit = (
  database: DatabaseSync,
  principalId: string,
  action: string,
  subjectType: string,
  subjectId: string,
  generation: number,
  details: Record<string, string | number | boolean>
) => void;

export type AgentApprovalServiceOptions = {
  database: DatabaseSync;
  /** AGENT_APPROVALS_ENABLED, read on every use so turning it off drains waiting workflows. */
  enabled: () => boolean;
  /** AGENT_APPROVAL_TTL_MINUTES in seconds: the longest a workflow waits for a decision. */
  ttlSeconds: () => number;
  resolvePrincipal: (selector: RunnerPrincipalSelector) => string;
  workflows: ApprovalWorkflowPort;
  /** The workspace's current generation; a recreated workspace makes a pending approval stale. */
  workspaceGeneration?: ((workspaceId: string) => number | null) | undefined;
  traces?: AgentApprovalTraceSink | undefined;
  audit?: AgentApprovalAudit | undefined;
  now?: () => number;
  log?: (record: Record<string, unknown>) => void;
};

/** What the coding engine hands over when a runner step needs approval. */
export type ApprovalRequest = {
  principalId: string;
  workflowId: string;
  /** The REJECTED receipt of the held step; its idempotency key is the step key. */
  record: CodingActionRecord;
  decision: GateDecision;
  /** The workflow's pause counter for this wait. */
  generation: number;
  diff: AgentApprovalDiff;
  /** SHA-256 of the change the diff shows; the resumed step must still find exactly this change. */
  contentDigest: string;
  expiresAt: number;
  repository: string;
  /** The agent run whose trace the approval spans join. */
  trace: { agentId: string; generation: number } | null;
};

/** What the broker hands over when an agent's tool call needs approval. */
export type AgentApprovalRequest = {
  principalId: string;
  /** The lineage root: a continuation of the agent shares it, so its retried call can use the approval. */
  agentRootId: string;
  agentId: string;
  agentGeneration: number;
  workspaceId: string;
  workspaceGeneration: number;
  /** The REJECTED receipt of the held tool call. */
  record: CodingActionRecord;
  decision: GateDecision;
  /** `agent:<gate input fingerprint>`: the same described action, whatever its content. */
  stepKey: string;
  /** `agentActionDigest` of the fingerprint and the tool call's payload hash; the owner decides exactly this. */
  actionDigest: string;
  payloadHash: string;
  /** Line and file counts of a held edit (`editDiffSummary`); never its content. */
  diff?: AgentApprovalDiff | undefined;
};

/** The approval an agent's held tool call may run under now, one granted for a different payload, or none. */
export type AgentApprovalLift = { approvalId: string } | { staleApprovalId: string } | null;

/** Why an agent approval ended without an owner decision. */
export type AgentApprovalExpiry = 'APPROVAL_EXPIRED' | 'APPROVALS_DISABLED' | 'APPROVAL_STALE' | 'AGENT_CANCELLED';

/** Told once an agent approval was decided or expired, after its savepoint committed. */
export type AgentApprovalListener = (record: AgentApprovalRecord, expiry: AgentApprovalExpiry | null) => void;

type WaitingRow = {
  id: string; owner_id: string; state: AutomationWorkflowState; approval_id: string | null; approval_generation: number;
  workspace_id: string | null; workspace_generation: number | null; agent_id: string | null; agent_generation: number | null;
};

const STEP_LABELS: Record<string, string> = {
  verify: 'run the verify command', path_check: 'commit changed paths', commit: 'commit the change',
  push: 'push the branch', open_pr: 'open the pull request', update_push: 'update the pull request branch'
};

const EXPIRY_TITLES = {
  APPROVAL_EXPIRED: 'Approval expired', APPROVALS_DISABLED: 'Approvals turned off', APPROVAL_STALE: 'Workspace gone, approval no longer valid'
} as const;

/**
 * Owner approvals of coding workflow steps. A runner step the gate holds for approval pauses its
 * workflow as WAITING_FOR_HUMAN with one PENDING approval (`request`); the owner approves or denies it
 * once (`execute`), and the sweeper expires what can no longer be decided. An approval only ever lifts
 * REQUIRE_APPROVAL for the held runner step itself (its step key) with the exact descriptor digest, and
 * only while approvals are enabled (`approvedFor`); the gate still decides the step when it runs, so a
 * DENY added since (a hard deny, a changed policy revision) wins. The engine also checks that the change
 * it is about to act on still has the content digest the owner was shown (`latestApproved`, `revoke`).
 */
export class AgentApprovalService {
  readonly store: AgentApprovalStore;
  private readonly database: DatabaseSync;
  private readonly options: AgentApprovalServiceOptions;
  private readonly now: () => number;
  private readonly audit: AgentApprovalAudit;
  private readonly log: (record: Record<string, unknown>) => void;
  private readonly agentListeners: AgentApprovalListener[] = [];
  private readonly deferredNotifications: { approvalId: string; expiry: AgentApprovalExpiry | null }[] = [];
  private flushScheduled = false;

  constructor(options: AgentApprovalServiceOptions) {
    this.options = options;
    this.database = options.database;
    this.store = new AgentApprovalStore(options.database);
    this.now = options.now ?? Date.now;
    this.audit = options.audit ?? (() => undefined);
    this.log = options.log ?? (() => undefined);
  }

  get enabled(): boolean {
    return this.options.enabled();
  }

  ttlSeconds(): number {
    return this.options.ttlSeconds();
  }

  execute(request: unknown): AgentApprovalsRunnerResponse {
    const parsed = AgentApprovalsRunnerRequestSchema.safeParse(request);
    if (!parsed.success) return { ok: false, error: { code: 'INVALID_INPUT', message: (parsed.error.issues[0]?.message ?? 'invalid approvals request').slice(0, 500) } };
    try {
      const data = this.dispatch(parsed.data);
      return { ok: true, data: AgentApprovalsRunnerDataSchemas[parsed.data.operation].parse(data) };
    } catch (error) {
      if (error instanceof AgentApprovalError) return { ok: false, error: { code: error.code, message: error.message.slice(0, 500) } };
      throw error;
    }
  }

  private dispatch(request: AgentApprovalsRunnerRequest): unknown {
    const principalId = this.options.resolvePrincipal(request.principal);
    switch (request.operation) {
      case 'approvals_list':
        return {
          enabled: this.enabled,
          approvals: this.store.list(principalId, { ...request.input, subjectKind: 'workflow' }).map(approvalSummary)
        };
      case 'approval_get':
        return { approval: approvalSummary(this.ownedWorkflow(principalId, request.input.approvalId).record) };
      case 'approval_decide':
        return this.decide(principalId, request.input.approvalId, request.input.decision, request.input.expectedDigest);
    }
  }

  /**
   * The unified approval feed's decision of a workflow approval: the same single-use, digest-bound
   * compare-and-set as the workflow channel. An approval of another principal is reported as not found,
   * so the feed never confirms that an id exists.
   */
  decideFromFeed(principalId: string, approvalId: string, decision: 'approve' | 'deny', digest: string): AgentApprovalRecord {
    const record = this.store.get(approvalId);
    if (!record || record.principalId !== principalId) throw new AgentApprovalError('APPROVAL_NOT_FOUND', 'approval not found');
    if (record.subjectKind === 'agent') return this.decideAgent(record, decision, digest);
    this.decide(principalId, approvalId, decision, digest);
    return this.store.get(approvalId)!;
  }

  /** Registers a listener for agent approval decisions and expiries (the park and resume of the agent). */
  onAgentDecision(listener: AgentApprovalListener): void {
    this.agentListeners.push(listener);
  }

  /**
   * The single-use decision of an agent's held tool call: the same compare-and-set as a workflow
   * approval, bound to the action digest (descriptor and payload). Nothing runs here: an approve only
   * lets the identical call through the broker once, from the agent's continuation or its retry.
   */
  private decideAgent(record: AgentApprovalRecord, decision: 'approve' | 'deny', digest: string): AgentApprovalRecord {
    if (!this.enabled) throw new AgentApprovalError('FEATURE_DISABLED', 'approvals are disabled on this instance');
    if (record.state === 'EXPIRED') throw new AgentApprovalError('APPROVAL_EXPIRED', 'the approval expired');
    if (record.state !== 'PENDING') throw new AgentApprovalError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
    const now = this.now();
    if (record.expiresAt <= now) {
      this.expireAgent(record, 'APPROVAL_EXPIRED');
      throw new AgentApprovalError('APPROVAL_EXPIRED', 'the approval expired');
    }
    if (record.descriptorDigest !== digest) throw new AgentApprovalError('APPROVAL_STALE', 'the action changed since it was shown');
    if (this.agentWorkspaceStale(record)) {
      this.expireAgent(record, 'APPROVAL_STALE');
      throw new AgentApprovalError('APPROVAL_STALE', 'the workspace changed since the approval was requested');
    }
    const approved = decision === 'approve';
    const decided = withEventSavepoint(this.database, () => {
      if (!this.store.decide(record.approvalId, record.principalId, digest, approved ? 'APPROVED' : 'DENIED', now)) return false;
      emitApprovalDecidedNotification(this.database, {
        principalId: record.principalId, approvalId: record.approvalId, decision: approved ? 'approved' : 'denied',
        title: `${approved ? 'Approved' : 'Denied'}: agent ${record.step} in ${record.descriptor.repository}`, link: '/dashboard/approvals'
      }, now);
      emitApprovalEvent(this.database, record.principalId, approvalEventItem(record, approved ? 'APPROVED' : 'DENIED'), now, now);
      this.audit(this.database, record.principalId, approved ? 'agent.approval.approved' : 'agent.approval.denied', 'agent_approval', record.approvalId,
        record.generation, { agentId: record.agentId ?? '', step: record.step, descriptorDigest: record.descriptorDigest });
      return true;
    });
    if (!decided) {
      const current = this.store.get(record.approvalId);
      if (current?.state === 'EXPIRED' || (current?.state === 'PENDING' && current.expiresAt <= now)) throw new AgentApprovalError('APPROVAL_EXPIRED', 'the approval expired');
      throw new AgentApprovalError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
    }
    const settled = this.store.get(record.approvalId)!;
    this.notifyAgent(settled, null);
    return settled;
  }

  /**
   * Records a PENDING approval for an agent's held tool call, or returns the one already pending for the
   * same lineage and action digest (a retried call asks once). A pending approval of the same described
   * action with a different payload is superseded: it expires, so the owner only sees what would run.
   * Null while approvals are off.
   */
  requestForAgent(input: AgentApprovalRequest): AgentApprovalRecord | null {
    if (!this.enabled) return null;
    const now = this.now();
    const superseded: AgentApprovalRecord[] = [];
    const approval = withEventSavepoint(this.database, () => {
      const existing = this.store.pendingForAgent(input.principalId, input.agentRootId, input.actionDigest);
      if (existing && existing.expiresAt > now) return existing;
      for (const stale of this.store.forAgentStep(input.principalId, input.agentRootId, input.stepKey, ['PENDING'])) {
        if (!this.store.expire(stale.approvalId, now)) continue;
        emitApprovalEvent(this.database, stale.principalId, approvalEventItem(stale, 'EXPIRED'), now, now);
        this.audit(this.database, stale.principalId, 'agent.approval.expired', 'agent_approval', stale.approvalId, stale.generation,
          { agentId: stale.agentId ?? '', step: stale.step, reason: 'SUPERSEDED' });
        superseded.push(stale);
      }
      const created = this.store.create({
        principalId: input.principalId,
        subject: {
          kind: 'agent', agentRootId: input.agentRootId, agentId: input.agentId, agentGeneration: input.agentGeneration,
          workspaceId: input.workspaceId, workspaceGeneration: input.workspaceGeneration
        },
        actionId: input.record.actionId, step: input.record.step, stepKey: input.stepKey, descriptor: input.record.descriptor,
        gate: input.decision, generation: 1, diff: input.diff ?? { artifactId: null, files: null, additions: null, deletions: null },
        contentDigest: input.payloadHash, descriptorDigest: input.actionDigest, expiresAt: now + this.ttlSeconds() * 1_000
      }, now);
      emitAgentWaitingForHumanNotification(this.database, {
        principalId: input.principalId, agentId: input.agentId, approvalId: created.approvalId,
        title: `Approval needed: agent ${created.step} in ${created.descriptor.repository}`
      }, now);
      emitApprovalEvent(this.database, input.principalId, approvalEventItem(created, 'PENDING'), now, now);
      this.audit(this.database, input.principalId, 'agent.approval.requested', 'agent_approval', created.approvalId, created.generation, {
        agentId: input.agentId, step: created.step, reasonCode: input.decision.reasonCode, descriptorDigest: created.descriptorDigest,
        expiresAt: new Date(created.expiresAt).toISOString()
      });
      return created;
    });
    for (const stale of superseded) this.notifyAgent(this.store.get(stale.approvalId) ?? stale, 'APPROVAL_STALE');
    return approval;
  }

  /**
   * Records the PENDING approval of a run's review bundle and holds the run, in one savepoint: either the
   * owner is asked and the run waits, or neither happened (the run already left RUNNING). Its step key is
   * `bundle:<run>`, which no agent call's `agent:` key matches, so only the driver can apply it after an
   * owner decision on the Dashboard; the digest binds every entry's path, base and content hash.
   */
  requestBundle(input: BundleApprovalRequest, hold: (approvalId: string) => boolean): AgentApprovalRecord | null {
    if (!this.enabled) return null;
    const now = this.now();
    try {
      return withEventSavepoint(this.database, () => {
        const created = this.store.create({
          principalId: input.principalId,
          subject: {
            kind: 'agent', agentRootId: input.agentId, agentId: input.agentId, agentGeneration: input.agentGeneration,
            workspaceId: input.workspaceId, workspaceGeneration: input.workspaceGeneration
          },
          actionId: input.actionId, step: 'files_write_batch', stepKey: input.stepKey, descriptor: input.descriptor,
          gate: input.gate, generation: 1, diff: input.diff, contentDigest: input.digest, descriptorDigest: input.digest,
          expiresAt: now + this.ttlSeconds() * 1_000
        }, now);
        if (!hold(created.approvalId)) throw new TransitionLost();
        const files = input.diff.files ?? 0;
        emitAgentWaitingForHumanNotification(this.database, {
          principalId: input.principalId, agentId: input.agentId, approvalId: created.approvalId,
          title: `Review bundle: ${files} deferred edit${files === 1 ? '' : 's'} in ${created.descriptor.repository}`
        }, now);
        emitApprovalEvent(this.database, input.principalId, approvalEventItem(created, 'PENDING'), now, now);
        this.audit(this.database, input.principalId, 'agent.approval.requested', 'agent_approval', created.approvalId, created.generation, {
          agentId: input.agentId, step: created.step, reasonCode: input.gate.reasonCode, descriptorDigest: created.descriptorDigest,
          bundleEntries: files, expiresAt: new Date(created.expiresAt).toISOString()
        });
        return created;
      });
    } catch (error) {
      if (error instanceof TransitionLost) return null;
      throw error;
    }
  }

  /**
   * Spends an approved bundle once, before its deadline. The driver calls it only after the stored entries
   * matched the digest and the live gate was re-run for each, so the single use is the apply itself.
   * Nothing is spent while approvals are off.
   */
  consumeBundle(approvalId: string): boolean {
    if (!this.enabled) return false;
    const record = this.store.get(approvalId);
    return record?.subjectKind === 'agent' && record.stepKey.startsWith('bundle:') && this.store.consumeLive(approvalId, this.now());
  }

  /**
   * Ends a bundle whose staged content, base or gate drifted after the owner approved it; nothing more is
   * applied. An approval that was already spent (the apply was interrupted after the consume) cannot be
   * revoked, so its audit reason says it was spent, to tell it from one that never wrote.
   */
  staleBundle(approvalId: string, reason: string): void {
    const record = this.store.get(approvalId);
    if (!record?.stepKey.startsWith('bundle:')) return;
    const now = this.now();
    const audited = record.state === 'CONSUMED' ? `CONSUMED_${reason}` : reason;
    withEventSavepoint(this.database, () => {
      const revoked = this.store.revoke(approvalId);
      if (revoked) emitApprovalEvent(this.database, record.principalId, approvalEventItem(record, 'EXPIRED'), now, now);
      this.audit(this.database, record.principalId, 'agent.approval.stale', 'agent_approval', approvalId, record.generation,
        { agentId: record.agentId ?? '', step: record.step, reason: audited.slice(0, 64), revoked });
    });
  }

  /**
   * Whether an agent's held tool call may run now under an owner approval. Only an APPROVED approval of
   * the same lineage, the same described action (step key) and exactly this action digest lifts it, only
   * before its deadline, and the lift consumes it, so it is single-use. An approved one granted for a different payload is
   * revoked and reported stale: the owner never approved what would run now.
   */
  liftForAgent(principalId: string, agentRootId: string, stepKey: string, actionDigest: string): AgentApprovalLift {
    // Only an agent call's own `agent:` key is ever lifted: a review bundle is applied by the runner alone.
    if (!this.enabled || !stepKey.startsWith('agent:')) return null;
    const now = this.now();
    const approved = this.store.forAgentStep(principalId, agentRootId, stepKey, ['APPROVED'], now);
    if (approved.length === 0) return null;
    const match = approved.find((record) => record.descriptorDigest === actionDigest);
    if (match) return this.store.consumeLive(match.approvalId, now) ? { approvalId: match.approvalId } : null;
    for (const record of approved) {
      withEventSavepoint(this.database, () => {
        const revoked = this.store.revoke(record.approvalId);
        this.audit(this.database, record.principalId, 'agent.approval.stale', 'agent_approval', record.approvalId, record.generation,
          { agentId: record.agentId ?? '', step: record.step, reason: 'CONTENT_CHANGED', revoked });
      });
    }
    return { staleApprovalId: approved[0]!.approvalId };
  }

  /** Ends a pending agent approval the runner no longer waits for (the parked agent was cancelled, its workspace closed). */
  expireAgentApproval(approvalId: string, code: AgentApprovalExpiry): void {
    const record = this.store.get(approvalId);
    if (record?.subjectKind === 'agent' && record.state === 'PENDING') this.expireAgent(record, code);
  }

  private agentWorkspaceStale(record: AgentApprovalRecord): boolean {
    const generation = this.options.workspaceGeneration;
    if (!generation || record.workspaceId === null) return false;
    return generation(record.workspaceId) !== record.workspaceGeneration;
  }

  private expireAgent(record: AgentApprovalRecord, code: AgentApprovalExpiry): boolean {
    const now = this.now();
    let expired = false;
    try {
      expired = withEventSavepoint(this.database, () => {
        if (!this.store.expire(record.approvalId, now)) return false;
        emitApprovalEvent(this.database, record.principalId, approvalEventItem(record, 'EXPIRED'), now, now);
        emitApprovalDecidedNotification(this.database, {
          principalId: record.principalId, approvalId: record.approvalId, decision: 'expired',
          title: `${code === 'AGENT_CANCELLED' ? 'Agent cancelled' : EXPIRY_TITLES[code]}: agent ${record.step} in ${record.descriptor.repository}`,
          link: '/dashboard/approvals'
        }, now);
        this.audit(this.database, record.principalId, 'agent.approval.expired', 'agent_approval', record.approvalId, record.generation,
          { agentId: record.agentId ?? '', step: record.step, reason: code });
        return true;
      });
    } catch (error) {
      this.log({ event: 'agent_approval_expire_failed', approvalId: record.approvalId, error: error instanceof Error ? error.name : 'unknown' });
      return false;
    }
    if (expired) this.notifyAgent(this.store.get(record.approvalId) ?? record, code);
    return expired;
  }

  /**
   * Marks an agent approval CONSUMED without a lift, inside the caller's transaction: Approve & Remember
   * writes a rule that lets the held call through, so the approval itself must never be usable again.
   */
  consumeAgentApproval(approvalId: string): boolean {
    const record = this.store.get(approvalId);
    return record?.subjectKind === 'agent' && this.store.consume(approvalId, this.now());
  }

  /**
   * Listeners resume or fail parked agents, which opens transactions of its own, so they never run inside
   * an open transaction: a decision made inside one (Approve & Remember's savepoint) is queued and
   * delivered once the outermost transaction ended, with the approval as it was committed. A decision that
   * was rolled back is still PENDING then and is not delivered.
   */
  private notifyAgent(record: AgentApprovalRecord, expiry: AgentApprovalExpiry | null): void {
    if (this.database.isTransaction) {
      this.deferredNotifications.push({ approvalId: record.approvalId, expiry });
      this.scheduleDeferredFlush(false);
      return;
    }
    this.deliverAgent(record, expiry);
  }

  private scheduleDeferredFlush(retry: boolean): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const flush = (): void => {
      this.flushScheduled = false;
      try {
        this.flushDeferredNotifications();
      } catch (error) {
        // The database closed (shutdown); the park reconciler resumes or fails the agents on the next start.
        this.deferredNotifications.length = 0;
        this.log({ event: 'agent_approval_listener_failed', error: error instanceof Error ? error.name : 'unknown' });
      }
    };
    if (retry) setTimeout(flush, 10);
    else setImmediate(flush);
  }

  /** Delivers queued decisions once no transaction is open; exposed so callers and tests can drain the queue deterministically. */
  flushDeferredNotifications(): void {
    if (this.deferredNotifications.length === 0) return;
    if (this.database.isTransaction) {
      this.scheduleDeferredFlush(true);
      return;
    }
    for (const { approvalId, expiry } of this.deferredNotifications.splice(0)) {
      const current = this.store.get(approvalId);
      if (!current || current.state === 'PENDING') continue;
      this.deliverAgent(current, expiry);
    }
  }

  private deliverAgent(record: AgentApprovalRecord, expiry: AgentApprovalExpiry | null): void {
    for (const listener of this.agentListeners) {
      try {
        listener(record, expiry);
      } catch (error) {
        this.log({ event: 'agent_approval_listener_failed', approvalId: record.approvalId, error: error instanceof Error ? error.name : 'unknown' });
      }
    }
  }

  /** A workflow approval of this principal; agent approvals are not part of the workflow channel. */
  private ownedWorkflow(principalId: string, approvalId: string): { record: AgentApprovalRecord; workflowId: string } {
    const record = this.store.get(approvalId);
    if (!record || record.workflowId === null) throw new AgentApprovalError('APPROVAL_NOT_FOUND', 'approval not found');
    if (record.principalId !== principalId) throw new AgentApprovalError('APPROVAL_FORBIDDEN', 'the approval belongs to another principal');
    return { record, workflowId: record.workflowId };
  }

  /**
   * The single-use decision. Every check is repeated by the compare-and-set update itself, so of two
   * concurrent decisions exactly one changes the row and the other is refused as already decided.
   */
  private decide(principalId: string, approvalId: string, decision: 'approve' | 'deny', expectedDigest: string) {
    if (!this.enabled) throw new AgentApprovalError('FEATURE_DISABLED', 'approvals are disabled on this instance');
    const { record, workflowId } = this.ownedWorkflow(principalId, approvalId);
    if (record.state === 'EXPIRED') throw new AgentApprovalError('APPROVAL_EXPIRED', 'the approval expired');
    if (record.state !== 'PENDING') throw new AgentApprovalError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
    const now = this.now();
    if (record.expiresAt <= now) {
      this.expire(record, 'APPROVAL_EXPIRED');
      throw new AgentApprovalError('APPROVAL_EXPIRED', 'the approval expired');
    }
    if (record.descriptorDigest !== expectedDigest) throw new AgentApprovalError('APPROVAL_STALE', 'the action changed since it was shown');
    const workflow = this.waiting(workflowId);
    if (!workflow || workflow.state !== 'WAITING_FOR_HUMAN' || workflow.approval_id !== record.approvalId || workflow.approval_generation !== record.generation) {
      throw new AgentApprovalError('APPROVAL_STALE', 'the workflow is no longer waiting for this approval');
    }
    if (this.workspaceStale(workflow)) {
      // Nothing can resume in a workspace that is gone or was recreated: the wait ends here, not at the deadline.
      this.expire(record, 'APPROVAL_STALE');
      throw new AgentApprovalError('APPROVAL_STALE', 'the workspace changed since the approval was requested');
    }
    const approved = decision === 'approve';
    let workflowState: AutomationWorkflowState;
    try {
      workflowState = withEventSavepoint(this.database, () => {
        if (!this.store.decide(record.approvalId, principalId, expectedDigest, approved ? 'APPROVED' : 'DENIED', now)) throw new TransitionLost();
        const moved = approved
          ? this.options.workflows.resume(workflowId, record.approvalId, now)
          : this.options.workflows.fail(workflowId, 'APPROVAL_DENIED', 'owner');
        if (!moved) throw new TransitionLost();
        emitApprovalDecidedNotification(this.database, {
          principalId, approvalId: record.approvalId, decision: approved ? 'approved' : 'denied', workflowId: workflowId,
          title: `${approved ? 'Approved' : 'Denied'}: ${this.stepLabel(record)}`, link: automationNotificationLink(workflowId)
        }, now);
        emitApprovalEvent(this.database, principalId, approvalEventItem(record, approved ? 'APPROVED' : 'DENIED'), now, now);
        this.audit(this.database, principalId, approved ? 'agent.approval.approved' : 'agent.approval.denied', 'agent_approval', record.approvalId,
          record.generation, { workflowId: workflowId, step: record.step, descriptorDigest: record.descriptorDigest });
        return approved ? 'RUNNING' : 'FAILED';
      });
    } catch (error) {
      if (!(error instanceof TransitionLost)) throw error;
      const current = this.store.get(record.approvalId);
      if (current?.state === 'EXPIRED' || (current?.state === 'PENDING' && current.expiresAt <= now)) throw new AgentApprovalError('APPROVAL_EXPIRED', 'the approval expired');
      if (current?.state !== 'PENDING') throw new AgentApprovalError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
      throw new AgentApprovalError('APPROVAL_STALE', 'the workflow is no longer waiting for this approval');
    }
    this.span(record, workflowSpanKey(this.waiting(workflowId)), 'decided', approved ? 'approved' : 'denied', now);
    return { approval: approvalSummary(this.store.get(record.approvalId)!), workflowState };
  }

  /**
   * Pauses a running workflow on a held runner step: records the PENDING approval, moves the workflow to
   * WAITING_FOR_HUMAN, and writes the waiting notification and audit entry in one savepoint. False when
   * the workflow left RUNNING meanwhile (nothing is written then).
   */
  request(input: ApprovalRequest): AgentApprovalRecord | null {
    const now = this.now();
    let created: AgentApprovalRecord;
    try {
      created = withEventSavepoint(this.database, () => {
        const approval = this.store.create({
          principalId: input.principalId, subject: { kind: 'workflow', workflowId: input.workflowId }, actionId: input.record.actionId, step: input.record.step,
          stepKey: input.record.idempotencyKey, descriptor: input.record.descriptor, gate: input.decision,
          generation: input.generation, diff: input.diff, contentDigest: input.contentDigest, expiresAt: input.expiresAt
        }, now);
        if (!this.options.workflows.wait(input.workflowId, approval.approvalId, input.generation, now)) throw new TransitionLost();
        emitWaitingForHumanNotification(this.database, {
          principalId: input.principalId, workflowId: input.workflowId, approvalId: approval.approvalId,
          title: `Approval needed to ${this.stepLabel(approval)} in ${input.repository}`
        }, now);
        emitApprovalEvent(this.database, input.principalId, approvalEventItem(approval, 'PENDING'), now, now);
        this.audit(this.database, input.principalId, 'agent.approval.requested', 'agent_approval', approval.approvalId, input.generation, {
          workflowId: input.workflowId, step: approval.step, reasonCode: input.decision.reasonCode, descriptorDigest: approval.descriptorDigest,
          expiresAt: new Date(approval.expiresAt).toISOString()
        });
        return approval;
      });
    } catch (error) {
      if (error instanceof TransitionLost) return null;
      throw error;
    }
    this.span(created, input.trace, 'requested', 'pending', now);
    return created;
  }

  /**
   * The id of an approval that lets exactly the held runner step (its original step key) with this
   * descriptor digest run although the gate required approval; null when there is none or approvals
   * are off. No other step of the workflow can use it, except the push's repeat of an approved commit
   * path check (see `approvedCommitPathCheck`). The first use marks an approved approval
   * CONSUMED; a replay of the same step after a restart still finds it.
   */
  approvedFor(principalId: string, workflowId: string, stepKey: string, digest: string): string | null {
    if (!this.enabled) return null;
    const record = this.store.approvedForDigest(principalId, workflowId, stepKey, digest)
      ?? this.approvedCommitPathCheck(principalId, workflowId, stepKey, digest);
    if (!record) return null;
    if (record.state === 'APPROVED') this.store.consume(record.approvalId, this.now());
    return record.approvalId;
  }

  /**
   * The push gates the paths of the commit again, chunk by chunk (`automation:<workflow>:push:paths:<n>`),
   * and cannot wait for the owner. The approval of the commit's own check of the same chunk
   * (`automation:<workflow>:commit:paths:<n>`) covers that check when its descriptor digest is identical:
   * the same paths of the same workflow, decided again. No other step can use it.
   */
  private approvedCommitPathCheck(principalId: string, workflowId: string, stepKey: string, digest: string): AgentApprovalRecord | undefined {
    const prefix = `automation:${workflowId}:push:paths:`;
    if (!stepKey.startsWith(prefix)) return undefined;
    const chunk = stepKey.slice(prefix.length);
    if (!/^(?:0|[1-9]\d*)$/u.test(chunk)) return undefined;
    return this.store.approvedForDigest(principalId, workflowId, `automation:${workflowId}:commit:paths:${chunk}`, digest);
  }

  /**
   * Marks the approval of a held step CONSUMED once the step was admitted under its resume key without
   * needing it (the gate no longer required approval, for example after the advisor cleared it), so an
   * approval never stays APPROVED after its step ran.
   */
  consume(principalId: string, workflowId: string, stepKey: string): void {
    const record = this.store.approvedForStep(principalId, workflowId, stepKey);
    if (record?.state === 'APPROVED') this.store.consume(record.approvalId, this.now());
  }

  /** The newest approval of the workflow the owner granted (used or not), with the change it was granted for. */
  latestApproved(principalId: string, workflowId: string): AgentApprovalRecord | undefined {
    return this.store.latestApproved(principalId, workflowId);
  }

  /**
   * The change an approval was granted for is no longer the change that would run: an unused approval
   * becomes EXPIRED and the refusal is audited. The caller fails the workflow as APPROVAL_STALE.
   */
  revoke(record: AgentApprovalRecord): void {
    withEventSavepoint(this.database, () => {
      const revoked = this.store.revoke(record.approvalId);
      this.audit(this.database, record.principalId, 'agent.approval.stale', 'agent_approval', record.approvalId, record.generation,
        { workflowId: record.workflowId ?? '', step: record.step, reason: 'CONTENT_CHANGED', revoked });
    });
  }

  /**
   * The idempotency key a runner step runs under: a step the owner approved resumes under
   * `automation:<workflow>:resume:<approval>`, because its original key holds the refused receipt. Every
   * replay of the resumed step finds the same key, so it acts at most once.
   */
  stepKey(principalId: string, workflowId: string, key: string): string {
    if (!this.enabled) return key;
    const record = this.store.approvedForStep(principalId, workflowId, key);
    return record ? resumeKey(workflowId, record.approvalId) : key;
  }

  /**
   * Settles what can no longer be decided. With approvals off, every waiting workflow fails as
   * APPROVALS_DISABLED (the rollback drain). A waiting workflow whose workspace is gone or was recreated
   * fails as APPROVAL_STALE with its approval expired. A pending approval past its deadline expires and
   * fails its workflow as APPROVAL_EXPIRED; one whose workflow stopped waiting for it (cancelled) just expires.
   */
  sweep(): void {
    if (!this.enabled) {
      const waiting = this.database.prepare(`SELECT * FROM automation_workflows WHERE state = 'WAITING_FOR_HUMAN' ORDER BY updated_at, id LIMIT ${SWEEP_BATCH}`)
        .all() as WaitingRow[];
      for (const row of waiting) {
        const record = row.approval_id ? this.store.get(row.approval_id) : undefined;
        if (record) this.expire(record, 'APPROVALS_DISABLED');
        else withEventSavepoint(this.database, () => { this.options.workflows.fail(row.id, 'APPROVALS_DISABLED', 'system'); });
      }
    } else if (this.options.workspaceGeneration) {
      // Every waiting workflow holds a workspace and counts against the concurrency limit, so this stays small.
      const waiting = this.database.prepare(`SELECT id, owner_id, state, approval_id, approval_generation, workspace_id, workspace_generation,
        agent_id, agent_generation FROM automation_workflows WHERE state = 'WAITING_FOR_HUMAN' AND approval_id IS NOT NULL ORDER BY updated_at, id`).all() as WaitingRow[];
      for (const row of waiting) {
        if (!this.workspaceStale(row)) continue;
        const record = this.store.get(row.approval_id!);
        if (record?.state === 'PENDING') this.expire(record, 'APPROVAL_STALE');
      }
    }
    for (const record of this.store.undecidable(this.now(), SWEEP_BATCH)) this.expire(record, 'APPROVAL_EXPIRED');
    // Agent approvals: drained when approvals are off, expired at their deadline, stale once their workspace changed.
    const now = this.now();
    for (const record of this.store.pendingAgents(SWEEP_BATCH)) {
      if (!this.enabled) this.expireAgent(record, 'APPROVALS_DISABLED');
      else if (record.expiresAt <= now) this.expireAgent(record, 'APPROVAL_EXPIRED');
      else if (this.agentWorkspaceStale(record)) this.expireAgent(record, 'APPROVAL_STALE');
    }
    // An approval granted but never used before its deadline can no longer lift a call; settle it so it does not
    // stay APPROVED in the inbox forever. The retried call, if any, files a new approval.
    for (const record of this.store.approvedAgentsPastDeadline(now, SWEEP_BATCH)) {
      withEventSavepoint(this.database, () => {
        if (!this.store.revoke(record.approvalId)) return;
        emitApprovalEvent(this.database, record.principalId, approvalEventItem(record, 'EXPIRED'), now, now);
        this.audit(this.database, record.principalId, 'agent.approval.expired', 'agent_approval', record.approvalId, record.generation,
          { agentId: record.agentId ?? '', step: record.step, reason: 'APPROVAL_EXPIRED', unused: true });
      });
    }
  }

  /** Whether the workspace the workflow waits in is gone or no longer the generation it paused in. */
  private workspaceStale(row: WaitingRow): boolean {
    const generation = this.options.workspaceGeneration;
    if (!generation) return false;
    return row.workspace_id === null || generation(row.workspace_id) !== row.workspace_generation;
  }

  /** Expires a pending approval and, when its workflow still waits for it, fails the workflow with the code. */
  private expire(record: AgentApprovalRecord, code: 'APPROVAL_EXPIRED' | 'APPROVALS_DISABLED' | 'APPROVAL_STALE'): void {
    const now = this.now();
    // Only workflow approvals are expired here; the sweep never selects another subject.
    const workflowId = record.workflowId;
    if (workflowId === null) return;
    const workflow = this.waiting(workflowId);
    let failed = false;
    try {
      withEventSavepoint(this.database, () => {
        const expired = this.store.expire(record.approvalId, now);
        const waits = workflow?.state === 'WAITING_FOR_HUMAN' && workflow.approval_id === record.approvalId;
        if (waits) {
          failed = this.options.workflows.fail(workflowId, code, 'system');
          if (!failed) throw new TransitionLost();
        }
        if (!expired && !failed) return;
        if (expired) emitApprovalEvent(this.database, record.principalId, approvalEventItem(record, 'EXPIRED'), now, now);
        if (failed) {
          emitApprovalDecidedNotification(this.database, {
            principalId: record.principalId, approvalId: record.approvalId, decision: 'expired', workflowId: workflowId,
            title: `${EXPIRY_TITLES[code]}: ${this.stepLabel(record)}`,
            link: automationNotificationLink(workflowId)
          }, now);
        }
        this.audit(this.database, record.principalId, 'agent.approval.expired', 'agent_approval', record.approvalId, record.generation,
          { workflowId: workflowId, step: record.step, reason: failed ? code : 'WORKFLOW_NOT_WAITING' });
      });
    } catch (error) {
      if (error instanceof TransitionLost) return;
      this.log({ event: 'agent_approval_expire_failed', approvalId: record.approvalId, error: error instanceof Error ? error.name : 'unknown' });
      return;
    }
    if (failed) this.span(record, workflowSpanKey(workflow), 'decided', 'expired', now);
  }

  private waiting(workflowId: string): WaitingRow | undefined {
    return this.database.prepare(`SELECT id, owner_id, state, approval_id, approval_generation, workspace_id, workspace_generation,
      agent_id, agent_generation FROM automation_workflows WHERE id = ?`).get(workflowId) as WaitingRow | undefined;
  }

  private stepLabel(record: AgentApprovalRecord): string {
    return STEP_LABELS[record.step] ?? record.step;
  }

  private span(record: AgentApprovalRecord, key: { agentId: string; generation: number } | null, phase: TraceApprovalEvent['phase'], outcome: TraceApprovalEvent['outcome'], now: number): void {
    if (!this.options.traces || !key) return;
    const placed = this.options.traces.approval(key, {
      approvalId: record.approvalId, actionId: record.actionId, step: record.step, phase, outcome, reasonCode: record.gate.reasonCode,
      startedAt: phase === 'requested' ? now : record.createdAt, endedAt: now,
      ...(phase === 'requested' ? { decideBy: record.expiresAt } : {})
    });
    if (!placed) this.log({ event: 'agent_approval_span_skipped', approvalId: record.approvalId, phase });
  }
}

/** An agent action approval as an approval event item: ids and state only, never the descriptor or diff. */
export function approvalEventItem(record: AgentApprovalRecord, state: ApprovalEventItem['state']): ApprovalEventItem {
  return {
    approvalId: record.approvalId, kind: 'agent_action',
    subject: record.workflowId !== null ? { type: 'workflow', id: record.workflowId } : { type: 'agent', id: record.agentId ?? record.agentRootId ?? 'unknown' },
    workspaceId: record.workspaceId, dashboardUrl: '/dashboard/approvals', state
  };
}

/** The idempotency key of a step resumed by an approval. */
export function resumeKey(workflowId: string, approvalId: string): string {
  return `automation:${workflowId}:resume:${approvalId}`;
}

function workflowSpanKey(row: WaitingRow | undefined): { agentId: string; generation: number } | null {
  return row?.agent_id && row.agent_generation !== null ? { agentId: row.agent_id, generation: row.agent_generation } : null;
}
