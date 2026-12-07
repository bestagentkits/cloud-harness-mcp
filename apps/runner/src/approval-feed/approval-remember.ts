import type { ApprovalItem, ApprovalRememberConfirmation, ApprovalRememberPreview, TaskRecipeName } from '@cloud-harness/contracts';
import { TaskRecipeArgvSchema, TaskRecipeNameSchema } from '@cloud-harness/contracts';
import type { AgentApprovalRecord } from '../agent-governance/approval-store.js';
import { AgentPolicyError, type AgentPolicyService, type RememberChange, type RememberWrite } from '../agent-governance/policy-service.js';
import { PolicyStoreError } from '../agent-governance/policy-store.js';
import { TaskRecipeError } from '../agent-governance/task-recipes.js';
import { ApprovalFeedError } from './feed-sources.js';
import type { ApprovalRememberPort } from './feed-service.js';

/**
 * The narrow policy change Approve & Remember could make from a stored approval, read from the gate
 * decision the approval was recorded with; null when the approval can never become a rule. Only a held
 * (REQUIRE_APPROVAL) decision qualifies, so a DENY, a global mandatory approval, a platform rule, a
 * global hard deny and an advisor escalation are never rememberable.
 */
export function rememberChangeFor(record: AgentApprovalRecord): RememberChange | null {
  const gate = record.gate;
  // A review bundle approves exact bytes once; it never becomes a standing rule.
  if (gate.decision !== 'REQUIRE_APPROVAL' || record.stepKey.startsWith('bundle:')) return null;
  const projectId = gate.policy.projectId;
  switch (gate.reasonCode) {
    case 'PROJECT_MANDATORY_APPROVAL':
      return projectId ? { kind: 'project_mandatory_remove', projectId, actionClass: gate.actionClass } : null;
    case 'RULE_REQUIRE_APPROVAL':
      return projectId ? { kind: 'project_rule_allow', projectId, actionClass: gate.actionClass } : null;
    case 'RECIPE_APPROVAL_REQUIRED': {
      const recipe = record.descriptor.recipe;
      const argv = TaskRecipeArgvSchema.safeParse(record.descriptor.command);
      const name = TaskRecipeNameSchema.safeParse(recipe?.name);
      if (!recipe || !argv.success || !name.success) return null;
      return { kind: 'recipe_pin', repository: record.descriptor.repository, name: name.data as TaskRecipeName, argv: argv.data, manifestDigest: recipe.manifestDigest };
    }
    default:
      return null;
  }
}

export type ApprovalRememberDependencies = {
  policies: Pick<AgentPolicyService, 'isEnabled' | 'previewRemember' | 'applyRemember'>;
  approvals: {
    get(approvalId: string): AgentApprovalRecord | undefined;
    /** The approval's own single-use decision; throws its typed errors. */
    approve(principalId: string, approvalId: string, digest: string): unknown;
    /** Marks the just-approved approval used: the remembered rule replaces it, so it never lifts a call later. */
    consume(approvalId: string): boolean;
  };
  /** Moves the requesting agent's run to the remembered revision; absent when no broker is wired. */
  runs?: {
    repinRemembered(
      principalId: string,
      target: { workspaceId: string; agentId: string; generation: number; projectId: string },
      written: RememberWrite
    ): boolean;
  };
};

/**
 * Approve & Remember over agent action approvals. The change is always recomputed on the server from the
 * stored approval, previewed with the weakenings the owner must confirm, and then written together with
 * the approval's decision in one savepoint: a stale head, a changed weakening list or a refused decision
 * leaves both the policy and the approval unchanged.
 */
export class ApprovalRememberService implements ApprovalRememberPort {
  constructor(private readonly deps: ApprovalRememberDependencies) {}

  /** Whether the approval could become a rule now; the inbox offers Approve & Remember only then. */
  rememberable(record: AgentApprovalRecord): boolean {
    if (record.subjectKind !== 'agent' || record.state !== 'PENDING' || !this.deps.policies.isEnabled) return false;
    const change = rememberChangeFor(record);
    if (!change) return false;
    try {
      this.deps.policies.previewRemember(record.principalId, change);
      return true;
    } catch (error) {
      if (policyRefusal(error)) return false;
      throw error;
    }
  }

  preview(principalId: string, item: ApprovalItem): ApprovalRememberPreview {
    const { change } = this.change(principalId, item.approvalId);
    const preview = this.policy(() => this.deps.policies.previewRemember(principalId, change));
    return { approvalId: item.approvalId, ...preview };
  }

  /**
   * Writes the change, approves and marks the approval CONSUMED in one savepoint: the rule replaces the
   * approval, which can therefore never lift a call later. The run the approval came from is then moved to
   * the remembered revision, so the rule does not stop it (or the continuation of its parked agent).
   */
  decide(principalId: string, item: ApprovalItem, digest: string, confirmation: ApprovalRememberConfirmation): { revisionId: string | null } {
    const { record, change } = this.change(principalId, item.approvalId);
    const applied = this.policy(() => this.deps.policies.applyRemember(principalId, change, confirmation, item.approvalId, (written) => {
      const decided = this.deps.approvals.approve(principalId, item.approvalId, digest);
      if (!this.deps.approvals.consume(item.approvalId)) {
        throw new ApprovalFeedError('CONFLICT', 'the approval changed while it was remembered');
      }
      if (written && change.kind !== 'recipe_pin' && record.workspaceId && record.agentId && record.agentGeneration !== null) {
        this.deps.runs?.repinRemembered(principalId,
          { workspaceId: record.workspaceId, agentId: record.agentId, generation: record.agentGeneration, projectId: change.projectId }, written);
      }
      return decided;
    }));
    return { revisionId: applied.revisionId };
  }

  private change(principalId: string, approvalId: string): { record: AgentApprovalRecord; change: RememberChange } {
    const record = this.deps.approvals.get(approvalId);
    if (!record || record.principalId !== principalId) throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
    // A coding workflow step is decided once by its workflow; a standing rule would silently pre-approve
    // the steps of every later workflow, so only an agent's held tool call can be remembered.
    if (record.subjectKind !== 'agent') {
      throw new ApprovalFeedError('REMEMBER_NOT_ALLOWED', 'workflow approvals cannot be remembered; approve this step once instead');
    }
    if (!this.deps.policies.isEnabled) throw new ApprovalFeedError('REMEMBER_NOT_ALLOWED', 'agent policies are disabled on this instance');
    const change = rememberChangeFor(record);
    if (!change) throw new ApprovalFeedError('REMEMBER_NOT_ALLOWED', 'this approval cannot become a policy rule');
    return { record, change };
  }

  /** Runs a policy call, turning its refusals into feed refusals; the approval's own errors pass through. */
  private policy<T>(action: () => T): T {
    try {
      return action();
    } catch (error) {
      const refusal = policyRefusal(error);
      if (refusal) throw refusal;
      throw error;
    }
  }
}

function policyRefusal(error: unknown): ApprovalFeedError | null {
  if (error instanceof AgentPolicyError) {
    return error.code === 'CONFIRMATION_REQUIRED'
      ? new ApprovalFeedError('CONFIRMATION_REQUIRED', error.message)
      : new ApprovalFeedError('REMEMBER_NOT_ALLOWED', error.message);
  }
  if (error instanceof PolicyStoreError) {
    return error.code === 'CONFLICT' ? new ApprovalFeedError('CONFLICT', error.message) : new ApprovalFeedError('REMEMBER_NOT_ALLOWED', error.message);
  }
  if (error instanceof TaskRecipeError) {
    return error.code === 'CONFLICT' ? new ApprovalFeedError('CONFLICT', error.message) : new ApprovalFeedError('REMEMBER_NOT_ALLOWED', error.message);
  }
  return null;
}
