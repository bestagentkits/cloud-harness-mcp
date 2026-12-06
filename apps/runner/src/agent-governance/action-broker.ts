import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AgentActionDescriptorSchema,
  AgentGovernedRunSchema,
  BROKERED_ONLY_PROXY_OPERATIONS,
  CODING_PROXY_OPERATIONS,
  CodingRuleActionSchema,
  CodingShipActionSchema,
  CapabilityPresetSchema,
  HarnessError,
  presetWithin,
  TaskRecipeRepositorySchema,
  type AgentActionDescriptor,
  type AgentActionDescriptorInput,
  type AgentGovernedRun,
  type AgentProxyOperation,
  type CapabilityPreset,
  type PolicyAutoMerge,
  type CodingActionOrigin,
  type CodingActionOutcome,
  type CodingActionState,
  type CodingActionStep,
  type CodingErrorCode,
  type CodingShipAction,
  type GateContext,
  type GateDecision,
  type RunnerResponse,
  type TaskRecipeCandidate
} from '@cloud-harness/contracts';
import { hintFor, type AlternativeHintInput } from './alternative-hint.js';
import type { AgentActionTraceSink } from '../agent-trace-recorder.js';
import { traceInputDigest } from '../agent-trace-recorder.js';
import { effectPayloadHash } from '../agent-effect-reconciler.js';
import { CodingActionStore, type CodingActionRecord } from './action-store.js';
import type { AgentApprovalLift, AgentApprovalRequest } from './approval-service.js';
import { agentActionDigest } from './approval-store.js';
import type { AgentPolicyService } from './policy-service.js';
import { AGENT_GOVERNANCE_PORTS_VERSION, type ActionBroker } from './ports.js';
import { PACKAGE_MANIFESTS } from './sensitive-paths.js';
import { brokeredExecInput, plainArgv, planBrokeredExec, recipeExecInput } from './brokered-exec.js';
import type { TaskRecipeStore } from './task-recipes.js';

const EDIT_OPERATIONS = new Set<AgentProxyOperation>(['files_write', 'files_write_batch', 'files_apply_patch', 'files_move', 'files_mkdir', 'files_delete']);
/** Brokered reads: decided as `read` and recorded, but they change nothing. */
const BROKERED_READS = new Set<AgentProxyOperation>(['git_status', 'git_diff', 'git_log', 'github_read']);
const BROKERED_ONLY = new Set<AgentProxyOperation>(BROKERED_ONLY_PROXY_OPERATIONS);
const ACTIVE_STATES = new Set(['STARTING', 'RUNNING']);
/** Agent statuses during which an interactive run still holds its slot while the agent is editing. */
const LIVE_AGENT_STATUSES = "('SPAWNING', 'RUNNING', 'CANCELLING')";

export type CodingUsage = { inputTokens: number; outputTokens: number; costMicros: number };

/**
 * The coding run an action belongs to. `automation`: a coding workflow, read from the owner-authored rule
 * snapshot and the workflow row. `interactive`: an `agent_spawn` bound to a capability preset, read from
 * its admission row; its repository is the workspace's checkout and its project the workspace
 * environment's, both resolved server-side at admission.
 */
export type CodingBinding = {
  kind: 'automation' | 'interactive';
  workflowId: string;
  principalId: string;
  /** The rule's repository, never the webhook payload's; for an interactive run, the workspace checkout's. */
  repository: string;
  /** Null only for an interactive run whose workspace belongs to no project: the global policy then applies alone. */
  projectId: string | null;
  /** The runner-owned publish settings; null for an interactive run that does not ship. */
  coding: CodingShipAction | null;
  /** The capability preset an interactive run was admitted under; null for an automation workflow. */
  preset: CapabilityPreset | null;
  state: string;
  workspaceId: string | null;
  workspaceGeneration: number | null;
  agentId: string | null;
  agentGeneration: number | null;
  startedAt: number;
  /** Time the workflow spent waiting for an owner decision; it does not count against the run's time budget. */
  pausedMs: number;
  pinned: { globalRevisionId: string | null; projectRevisionId: string | null } | null;
  usage: CodingUsage | null;
};

/** A coding binding that publishes: its verify command and base branch are known. */
export type PublishableBinding = CodingBinding & { coding: CodingShipAction };

type InteractiveRow = {
  id: string; owner_id: string; workspace_id: string; workspace_generation: number; agent_id: string; agent_generation: number;
  project_id: string | null; repository: string; preset: string; rule_snapshot_json: string; state: string;
  coding_started_at: number; policy_revision_json: string; usage_json: string | null; paused_ms: number;
};

type BindingRow = {
  id: string; owner_id: string; rule_snapshot_json: string; state: string; workspace_id: string | null; project_id: string;
  workspace_generation: number | null; agent_id: string | null; agent_generation: number | null; coding_started_at: number | null;
  created_at: number; policy_revision_json: string | null; usage_json: string | null; paused_ms: number | null;
};

export type CodingWorkspaceFacts = {
  /** The workspace's current generation, or null when it no longer exists or is not active. */
  generation(workspaceId: string): number | null;
  /** Repositories checked out in the workspace. */
  repositoryCount(workspaceId: string): number;
  /** The GitHub `owner/name` of the workspace's single checkout; null when it is not one GitHub repository. */
  repository?(workspaceId: string): string | null;
  /**
   * The project of the workspace's environment, resolved from the metadata store: `none` when the
   * workspace has no environment, `unknown` when its environment or project is no longer active.
   */
  project?(ownerId: string, workspaceId: string): { state: 'none' } | { state: 'active'; projectId: string } | { state: 'unknown' };
};

/** The policy facts an interactive admission reads; absent, every preset spawn is refused. */
export type CodingPresetPolicies = {
  /** `AGENT_POLICIES_ENABLED`. */
  readonly isEnabled: boolean;
  boundPreset(principalId: string, projectId: string | null): CapabilityPreset | null;
  /** The project's auto-merge opt-in (its merge method). Without this lookup no run merges. */
  autoMerge?(principalId: string, projectId: string | null): PolicyAutoMerge | null;
};

/** What an `agent_spawn` with a preset asks for; every other fact is resolved here, server-side. */
export type InteractiveSpawnRequest = {
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  agentId: string;
  agentGeneration: number;
  /** The caller's requested preset. Never read from a prompt, a repository file or a webhook payload. */
  preset: CapabilityPreset;
  /** The caller's explicit publish settings; the runner then verifies, commits, pushes and opens the pull request. */
  ship?: CodingShipAction | undefined;
};

export type CodingActionBrokerOptions = {
  database: DatabaseSync;
  /** `AGENT_CODING_ENABLED`, read on every action so turning it off stops running workflows. */
  enabled: () => boolean;
  /**
   * The execution-time gate: the policy service's `decide`, which consults the advisor only for a pending
   * discretionary action. `evaluate` (pure, no advisor) pre-checks the packages of a lockfile install.
   */
  policies: Pick<AgentPolicyService, 'decide' | 'evaluate'>;
  workspaces: CodingWorkspaceFacts;
  /**
   * Project recipes: the owner's approval pins, and detection over the workspace checkout. Without
   * them an agent's `recipe` input is refused as unsupported.
   */
  recipes?: CodingRecipes | undefined;
  /** Preset admission for interactive spawns; without it every spawn that names a preset is refused. */
  presets?: CodingPresetPolicies | undefined;
  traces?: AgentActionTraceSink | undefined;
  now?: () => number;
};

/**
 * Owner approvals of agents' held tool calls. Without it (or while it is off) an agent call the gate
 * holds for approval is refused, as before; with it the refusal names a PENDING approval and the
 * identical call runs once after an approve.
 */
export type AgentApprovalPort = {
  enabled(): boolean;
  lift(principalId: string, agentRootId: string, stepKey: string, actionDigest: string): AgentApprovalLift;
  request(input: AgentApprovalRequest): { approvalId: string } | null;
};

export type CodingRecipes = {
  pins: Pick<TaskRecipeStore, 'pin'>;
  /** Detects the recipe candidates of the workspace's checkout now, from its manifests. */
  detect(ownerId: string, workspaceId: string, signal?: AbortSignal): Promise<TaskRecipeCandidate[]>;
};

export type AgentToolRequest = {
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  agentId: string;
  agentGeneration: number;
  /** The agent's lineage root; an approval granted to the lineage covers its continuation's identical call. */
  rootAgentId?: string | undefined;
  requestId: string;
  operation: AgentProxyOperation;
  toolInput: Record<string, unknown>;
  usage: CodingUsage;
  signal: AbortSignal;
};

export type BrokeredStep = {
  binding: CodingBinding;
  origin: CodingActionOrigin;
  step: CodingActionStep;
  idempotencyKey: string;
  descriptor: AgentActionDescriptorInput;
  usage?: CodingUsage | undefined;
  agent?: { agentId: string; generation: number; requestId: string } | undefined;
  /** Aborts an advisor call the gate makes for this step. */
  signal?: AbortSignal | undefined;
  /**
   * For a runner step only: the id of an owner approval covering exactly this input fingerprint, or null.
   * It lifts a REQUIRE_APPROVAL decision to a dispatchable one; it never lifts a DENY.
   */
  approvedFor?: ((inputFingerprint: string) => string | null) | undefined;
  /**
   * For an agent tool call only: the owner approval of exactly this call, looked up after the gate re-ran
   * live. It lifts a REQUIRE_APPROVAL decision (consuming the approval); a stale one refuses the call.
   */
  agentApproval?: ((inputFingerprint: string) => AgentApprovalLift) | undefined;
};

export type BrokeredAdmission = {
  record: CodingActionRecord;
  /** True when the key already had a record (a replayed step). */
  replayed: boolean;
  /** The decision taken now: on a replay the gate is evaluated again, so a revocation still stops it. */
  decision: GateDecision | null;
  /** Whether the action may be dispatched now. */
  allowed: boolean;
  /** Why a replay was refused outside the gate (its input differs from the recorded one); null otherwise. */
  refusal: string | null;
  /** The owner approval this call was granted for no longer matches its payload. */
  staleApprovalId?: string | undefined;
};

function refusal(code: string, message: string, data?: Record<string, unknown>): RunnerResponse {
  return {
    ok: false,
    message: `${code}: ${message}`.slice(0, 2_000),
    ...(data ? { data } : {}),
    error: { code: 'FORBIDDEN', message: `${code}: ${message}`.slice(0, 2_000), retryable: false },
    truncated: false
  };
}

/** A refusal of an agent tool call, carrying the allowed alternative computed from the decision. */
function agentRefusal(code: string, message: string, data: Record<string, unknown> | undefined, hint: Omit<AlternativeHintInput, 'refusalCode'>): RunnerResponse {
  return refusal(code, message, { ...(data ?? {}), alternativeHint: hintFor({ refusalCode: code, ...hint }) });
}

export { plainArgv };

/**
 * The GitHub `owner/name` of a credential-free `https://github.com/owner/name(.git)` clone URL; null for
 * any other host or shape, so a preset agent is only admitted for a checkout the gate can name.
 */
export function githubRepositoryOf(repositoryUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(repositoryUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.search || url.hash) return null;
  const parts = url.pathname.replace(/\/+$/u, '').replace(/\.git$/iu, '').split('/').filter((part) => part.length > 0);
  if (parts.length !== 2) return null;
  const repository = `${parts[0]}/${parts[1]}`;
  return AgentActionDescriptorSchema.shape.repository.safeParse(repository).success ? repository : null;
}

/** An edit that touches a dependency manifest or lockfile is a package install. */
export function editActionClass(paths: readonly string[]): 'edit' | 'package_install' {
  return paths.some((path) => PACKAGE_MANIFESTS.has(path.split('/').at(-1) ?? '')) ? 'package_install' : 'edit';
}

function pathsOf(operation: AgentProxyOperation, input: Record<string, unknown>): string[] {
  if (operation === 'files_write_batch') {
    const files = Array.isArray(input.files) ? input.files as unknown[] : [];
    return files.map((file) => (file as { path?: unknown } | null)?.path).filter((value): value is string => typeof value === 'string');
  }
  if (operation === 'files_move') return [input.source, input.destination].filter((value): value is string => typeof value === 'string');
  return typeof input.path === 'string' ? [input.path] : [];
}

/**
 * The runner-side capability broker for coding workflows. Every brokered action is described, decided
 * by the pure gate against the live policy heads (with the revisions the run was admitted under pinned,
 * so an edited or rolled-back policy stops it), re-checked against revocation, workspace generation and
 * budget right before dispatch, recorded as a receipt, and traced. Nothing it decides comes from the
 * agent or the webhook payload: the principal is the workspace owner, the repository and project come
 * from the owner's rule.
 */
export class CodingActionBroker implements ActionBroker {
  readonly contractVersion = AGENT_GOVERNANCE_PORTS_VERSION;
  readonly actions: CodingActionStore;
  private readonly database: DatabaseSync;
  private readonly enabled: () => boolean;
  private readonly policies: Pick<AgentPolicyService, 'decide' | 'evaluate'>;
  readonly workspaces: CodingWorkspaceFacts;
  private readonly presets: CodingPresetPolicies | undefined;
  private readonly traces: AgentActionTraceSink | undefined;
  private readonly recipes: CodingRecipes | undefined;
  private readonly now: () => number;
  private agentApprovals: AgentApprovalPort | undefined;

  constructor(options: CodingActionBrokerOptions) {
    this.database = options.database;
    this.enabled = options.enabled;
    this.policies = options.policies;
    this.workspaces = options.workspaces;
    this.presets = options.presets;
    this.traces = options.traces;
    this.recipes = options.recipes;
    this.now = options.now ?? Date.now;
    this.actions = new CodingActionStore(options.database, this.now);
  }

  get isEnabled(): boolean {
    return this.enabled();
  }

  /** Wires owner approvals of agents' held tool calls; the approval service is built after the broker. */
  useAgentApprovals(port: AgentApprovalPort): void {
    this.agentApprovals = port;
  }

  /** The ActionBroker port: one decision with no receipt, for callers that hold their own context. */
  authorize(request: { principalId: string; projectId: string | null; runId: string; descriptor: AgentActionDescriptor; context: GateContext }): Promise<GateDecision> {
    return this.executionDecision(request.principalId, request.projectId, request.descriptor, request.context);
  }

  /**
   * The policy decision a run is admitted under; the caller pins its revisions on the workflow. The run
   * budget's concurrency limit is enforced here, against the coding runs already admitted, so a run that
   * is already working is never stopped because another one started after it.
   */
  admit(principalId: string, projectId: string | null, descriptor: AgentActionDescriptorInput, concurrentRuns: number): Promise<GateDecision> {
    return this.executionDecision(principalId, projectId, AgentActionDescriptorSchema.parse(descriptor), { usage: { concurrentRuns } });
  }

  /**
   * Coding runs of the principal that were admitted and still hold, or are acquiring, a workspace: coding
   * workflows, and interactive runs whose agent is still live or whose runner-owned steps are running.
   */
  activeCodingRuns(principalId: string): number {
    const row = this.database.prepare(`SELECT COUNT(*) AS count FROM automation_workflows WHERE owner_id = ? AND project_id IS NOT NULL
      AND state IN ('STARTING', 'RUNNING', 'WAITING_FOR_HUMAN')`).get(principalId) as { count: number };
    return row.count + this.activeInteractiveRuns(principalId, null);
  }

  /** Active interactive runs of the principal, optionally only those admitted before `before`. */
  private activeInteractiveRuns(principalId: string, before: { id: string; startedAt: number } | null): number {
    const live = this.agentsTablePresent()
      ? `(r.coding_phase != 'AGENT' OR EXISTS (SELECT 1 FROM agents a WHERE a.owner_id = r.owner_id AND a.id = r.agent_id
          AND a.generation = r.agent_generation AND a.status IN ${LIVE_AGENT_STATUSES}))`
      : `r.coding_phase != 'AGENT'`;
    const order = before ? 'AND r.id != ? AND (r.coding_started_at < ? OR (r.coding_started_at = ? AND r.id < ?))' : '';
    const parameters = before ? [principalId, before.id, before.startedAt, before.startedAt, before.id] : [principalId];
    const row = this.database.prepare(`SELECT COUNT(*) AS count FROM interactive_coding_runs r WHERE r.owner_id = ?
      AND r.state IN ('RUNNING', 'WAITING_FOR_HUMAN') AND ${live} ${order}`).get(...parameters) as { count: number };
    return row.count;
  }

  private agentsPresent = false;
  private agentsTablePresent(): boolean {
    if (!this.agentsPresent) {
      this.agentsPresent = this.database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get() !== undefined;
    }
    return this.agentsPresent;
  }

  /**
   * Admits an interactive `agent_spawn` that names a capability preset, inside the spawn's reservation
   * transaction (the caller inserts the agent row in the same transaction, so a refusal leaves nothing).
   * Fails closed: coding and policies must be enabled, the workspace must hold exactly one GitHub
   * checkout, its environment's project (if any) must be active, the policy heads must bind a preset,
   * the requested preset must be at or below it, and the pure gate must allow reading the repository
   * under the run budget's concurrency limit. The revisions it was admitted under are pinned, so a later
   * policy edit stops the run. The project, repository and bound preset never come from the caller.
   */
  admitInteractive(request: InteractiveSpawnRequest): CodingBinding {
    const forbid = (code: string, message: string): never => {
      throw new HarnessError('FORBIDDEN', `${code}: ${message}`, 403, false);
    };
    const preset = CapabilityPresetSchema.parse(request.preset);
    const ship = request.ship === undefined ? null : CodingShipActionSchema.parse(request.ship);
    if (ship !== null && !presetWithin('ship-pr', preset)) forbid('ACTION_DENIED', `preset ${preset} does not publish; ship needs ship-pr or full-autonomy`);
    if (!this.enabled()) forbid('CODING_DISABLED', 'policy-governed agents are disabled on this instance');
    const presets = this.presets;
    if (!presets || !presets.isEnabled) return forbid('CODING_DISABLED', 'capability presets need agent policies, which are disabled on this instance');
    const project = this.workspaces.project?.(request.ownerId, request.workspaceId) ?? { state: 'unknown' as const };
    if (project.state === 'unknown') forbid('PROJECT_UNKNOWN', 'the workspace environment does not belong to an active project');
    const projectId = project.state === 'active' ? project.projectId : null;
    if (this.workspaces.repositoryCount(request.workspaceId) > 1) forbid('REPOSITORY_AMBIGUOUS', 'a preset agent needs a workspace with one repository');
    const repository = this.workspaces.repository?.(request.workspaceId) ?? null;
    if (repository === null) return forbid('REPOSITORY_AMBIGUOUS', 'a preset agent needs a workspace whose checkout is one GitHub repository');
    const bound = presets.boundPreset(request.ownerId, projectId);
    if (bound === null) return forbid('ACTION_DENIED', 'no capability preset is bound to the policy for this workspace; the owner activates one on the Dashboard');
    if (!presetWithin(preset, bound)) forbid('ACTION_DENIED', `preset ${preset} is wider than the bound preset ${bound}; a caller may only narrow it`);
    const now = this.now();
    const concurrentRuns = this.activeCodingRuns(request.ownerId);
    const decision = this.policies.evaluate(request.ownerId, projectId, AgentActionDescriptorSchema.parse({ version: 1, actionClass: 'read', repository }), {
      usage: { concurrentRuns }, preset
    });
    if (decision.decision !== 'ALLOW') forbid('ACTION_DENIED', `the policy gate refused the run (${decision.reasonCode})`);
    if (ship !== null) {
      // A verify command the gate would refuse could never let the run publish: refuse it before the agent works.
      const argv = plainArgv(ship.verifyCommand);
      if (!argv) return forbid('COMMAND_UNSUPPORTED', 'the verify command must be plain space-separated tokens');
      const verify = this.policies.evaluate(request.ownerId, projectId, AgentActionDescriptorSchema.parse({ version: 1, actionClass: 'test', repository, command: argv }), {
        usage: { concurrentRuns }, preset
      });
      if (verify.decision === 'DENY') forbid('ACTION_DENIED', `the policy gate refused the verify command (${verify.reasonCode})`);
    }
    const workflowId = `wfl_${createHash('sha256').update(`${request.ownerId}\0${request.agentId}\0${request.agentGeneration}`).digest('hex').slice(0, 32)}`;
    const pinned = { globalRevisionId: decision.policy.globalRevisionId, projectRevisionId: decision.policy.projectRevisionId };
    this.database.prepare(`INSERT INTO interactive_coding_runs
      (id, owner_id, workspace_id, workspace_generation, agent_id, agent_generation, project_id, repository, preset, rule_snapshot_json,
       state, coding_phase, coding_started_at, policy_revision_json, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', 'AGENT', ?, ?, ?, ?, ?)`).run(
      workflowId, request.ownerId, request.workspaceId, request.workspaceGeneration, request.agentId, request.agentGeneration,
      projectId, repository, preset, JSON.stringify({ name: 'interactive agent', match: { repository }, ...(ship ? { action: { coding: ship } } : {}) }),
      now, JSON.stringify(pinned), now, now, now
    );
    const binding = this.binding(request.ownerId, workflowId);
    if (!binding) throw new Error('the admitted interactive run could not be read back');
    return binding;
  }

  /** The interactive run an agent generation was admitted under, if any. */
  bindingForAgent(principalId: string, workspaceId: string, agentId: string, generation: number): CodingBinding | undefined {
    const row = this.database.prepare(`SELECT * FROM interactive_coding_runs WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? AND agent_generation = ?`)
      .get(principalId, workspaceId, agentId, generation) as InteractiveRow | undefined;
    return row ? this.interactiveBindingOf(row) : undefined;
  }

  /**
   * The auto-merge opt-in of the project an interactive run was admitted for (merge method and whether
   * an approving review is required); null without one. The gate still decides every merge, and denies
   * it without the opt-in.
   */
  autoMerge(binding: CodingBinding): PolicyAutoMerge | null {
    return this.presets?.autoMerge?.(binding.principalId, binding.projectId) ?? null;
  }

  /** The status of the interactive run an agent generation was admitted under, if any. */
  governedRun(principalId: string, workspaceId: string, agentId: string, generation: number): AgentGovernedRun | undefined {
    const row = this.database.prepare(`SELECT id, preset, state, coding_phase, rule_snapshot_json, branch, commit_sha, pr_number, pr_url, merge_commit_sha, error_code
      FROM interactive_coding_runs WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? AND agent_generation = ?`)
      .get(principalId, workspaceId, agentId, generation) as {
        id: string; preset: string; state: string; coding_phase: string; rule_snapshot_json: string; branch: string | null;
        commit_sha: string | null; pr_number: number | null; pr_url: string | null; merge_commit_sha: string | null; error_code: string | null;
      } | undefined;
    if (!row) return undefined;
    const snapshot = JSON.parse(row.rule_snapshot_json) as { action?: { coding?: unknown } };
    const parsed = AgentGovernedRunSchema.safeParse({
      runId: row.id, preset: row.preset, state: row.state, phase: row.coding_phase, ships: snapshot.action?.coding !== undefined,
      branch: row.branch, commitSha: row.commit_sha, prNumber: row.pr_number, prUrl: row.pr_url, mergeCommitSha: row.merge_commit_sha,
      errorCode: row.error_code
    });
    return parsed.success ? parsed.data : undefined;
  }

  /**
   * Holds the interactive run of a preset agent that parks on an owner approval: RUNNING to
   * WAITING_FOR_HUMAN, recording the approval and when the wait started, so the run neither fails when its
   * agent stops nor counts the wait against its time budget. False when the run is not running.
   */
  holdInteractiveRun(principalId: string, workspaceId: string, agentId: string, generation: number, approvalId: string): boolean {
    const now = this.now();
    const result = this.database.prepare(`UPDATE interactive_coding_runs SET state = 'WAITING_FOR_HUMAN', approval_id = ?,
      approval_generation = approval_generation + 1, waiting_since = ?, updated_at = ?
      WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? AND agent_generation = ? AND state = 'RUNNING' AND coding_phase = 'AGENT'`)
      .run(approvalId, now, now, principalId, workspaceId, agentId, generation);
    return Number(result.changes) === 1;
  }

  /**
   * Hands a waiting interactive run to the continuation of its parked agent: the run is rebound to the
   * continuation (so its brokered tools stay governed by the same admission and pinned policy) and runs
   * again, with the wait added to its paused time. Runs inside the continuation's spawn transaction.
   */
  resumeInteractiveRun(principalId: string, workspaceId: string, agentId: string, generation: number, successorId: string, successorGeneration: number): boolean {
    const now = this.now();
    const result = this.database.prepare(`UPDATE interactive_coding_runs SET state = 'RUNNING', agent_id = ?, agent_generation = ?,
      paused_ms = paused_ms + MAX(0, ? - COALESCE(waiting_since, ?)), waiting_since = NULL, next_attempt_at = ?, updated_at = ?
      WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? AND agent_generation = ? AND state = 'WAITING_FOR_HUMAN'`)
      .run(successorId, successorGeneration, now, now, now, now, principalId, workspaceId, agentId, generation);
    return Number(result.changes) === 1;
  }

  /**
   * Moves the pin of the interactive run an approved Approve & Remember came from to the project revision
   * that remember wrote, so the rule the owner confirmed does not stop the run as a policy change would.
   * It moves only a live or waiting run of that agent generation in that project whose pin is exactly the
   * heads the remember was computed under; any other edit since admission still stops the run.
   */
  repinRemembered(
    principalId: string,
    target: { workspaceId: string; agentId: string; generation: number; projectId: string },
    written: { globalRevisionId: string | null; previousProjectRevisionId: string | null; projectRevisionId: string }
  ): boolean {
    const row = this.database.prepare(`SELECT id, policy_revision_json FROM interactive_coding_runs
      WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? AND agent_generation = ? AND project_id = ? AND state IN ('RUNNING', 'WAITING_FOR_HUMAN')`)
      .get(principalId, target.workspaceId, target.agentId, target.generation, target.projectId) as { id: string; policy_revision_json: string } | undefined;
    if (!row) return false;
    const pinned = JSON.parse(row.policy_revision_json) as { globalRevisionId?: string | null; projectRevisionId?: string | null };
    if ((pinned.globalRevisionId ?? null) !== written.globalRevisionId || (pinned.projectRevisionId ?? null) !== written.previousProjectRevisionId) return false;
    const next = JSON.stringify({ globalRevisionId: written.globalRevisionId, projectRevisionId: written.projectRevisionId });
    const result = this.database.prepare('UPDATE interactive_coding_runs SET policy_revision_json = ?, updated_at = ? WHERE id = ? AND policy_revision_json = ?')
      .run(next, this.now(), row.id, row.policy_revision_json);
    return Number(result.changes) === 1;
  }

  /** Fails the waiting interactive run of a parked agent whose approval was denied, expired or went stale. */
  failInteractiveRun(principalId: string, workspaceId: string, agentId: string, generation: number, code: string): boolean {
    const result = this.database.prepare(`UPDATE interactive_coding_runs SET state = 'FAILED', error_code = ?, waiting_since = NULL, updated_at = ?
      WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? AND agent_generation = ? AND state = 'WAITING_FOR_HUMAN'`)
      .run(code.slice(0, 100), this.now(), principalId, workspaceId, agentId, generation);
    return Number(result.changes) === 1;
  }

  /**
   * Records a step the gate already refused with that decision, so the receipt names the gate's reason.
   * A step recorded earlier but not yet dispatched is moved to REJECTED.
   */
  private reject(step: BrokeredStep, decision: GateDecision): CodingActionRecord {
    const descriptor = AgentActionDescriptorSchema.parse(step.descriptor);
    const recorded = this.actions.record({
      principalId: step.binding.principalId, workflowId: step.binding.workflowId, workspaceId: step.binding.workspaceId,
      agentId: step.binding.agentId, agentGeneration: step.binding.agentGeneration,
      idempotencyKey: step.idempotencyKey, origin: step.origin, step: step.step, descriptor, projectId: step.binding.projectId,
      decision, state: 'REJECTED'
    });
    if (recorded.replayed) this.actions.transition(recorded.record.actionId, ['INTENT'], 'REJECTED', { errorCode: decision.reasonCode });
    const record = this.actions.get(recorded.record.actionId) ?? recorded.record;
    this.trace(step.binding, record, undefined, this.now(), this.now());
    return record;
  }

  /**
   * Records and decides a lockfile install as one action. Every locked package is decided by the pure
   * gate under the run's live context; there is no advisor call, so a package that would need advisor
   * clearance is refused, never cleared in bulk. A refusal is recorded with the refused package's
   * descriptor and decision, so the receipt names it. Otherwise the receipt describes the install
   * itself (`step.descriptor`: the lockfile, with a reason naming the package count and digest) under
   * the gate's ALLOW, whose input fingerprint covers every package's, so a replay of the key over a
   * different package set is refused as IDEMPOTENCY_KEY_REUSED.
   */
  beginLockfileInstall(step: BrokeredStep, packages: readonly AgentActionDescriptorInput[]): BrokeredAdmission {
    const binding = step.binding;
    const replayed = this.actions.byKey(binding.principalId, binding.workflowId, step.idempotencyKey) !== undefined;
    const summary = AgentActionDescriptorSchema.parse(step.descriptor);
    const base = {
      principalId: binding.principalId, workflowId: binding.workflowId, workspaceId: binding.workspaceId,
      agentId: binding.agentId, agentGeneration: binding.agentGeneration,
      idempotencyKey: step.idempotencyKey, origin: step.origin, step: step.step, descriptor: summary, projectId: binding.projectId
    };
    if (!this.enabled()) {
      const recorded = this.actions.record({ ...base, decision: null, refusal: { reasonCode: 'CODING_DISABLED' }, state: 'REJECTED' });
      if (recorded.replayed) this.actions.transition(recorded.record.actionId, ['INTENT'], 'REJECTED', { errorCode: 'CODING_DISABLED' });
      return { record: this.actions.get(recorded.record.actionId) ?? recorded.record, replayed: recorded.replayed, decision: null, allowed: false, refusal: null };
    }
    if (packages.length === 0) throw new Error('a lockfile install covers at least one package');
    const context = this.context(binding, step.usage ?? binding.usage);
    const fingerprints: string[] = [];
    let allowed: GateDecision | undefined;
    for (const input of packages) {
      const decision = this.policies.evaluate(binding.principalId, binding.projectId, AgentActionDescriptorSchema.parse(input), context);
      if (decision.decision !== 'ALLOW') {
        const record = this.reject({ ...step, descriptor: { ...input, ...(summary.reason ? { reason: summary.reason } : {}) } }, decision);
        return { record, replayed, decision, allowed: false, refusal: null };
      }
      fingerprints.push(decision.inputFingerprint);
      allowed = decision;
    }
    // The free-text reason is a description, not part of what is decided.
    const install = { ...summary, reason: undefined };
    const inputFingerprint = createHash('sha256').update(JSON.stringify({ install, packages: fingerprints.sort() })).digest('hex');
    const decision: GateDecision = { ...allowed!, inputFingerprint };
    const recorded = this.actions.record({ ...base, decision, state: 'INTENT' });
    if (recorded.replayed && recorded.record.inputFingerprint !== null && recorded.record.inputFingerprint !== inputFingerprint) {
      return { record: recorded.record, replayed: true, decision, allowed: false, refusal: 'IDEMPOTENCY_KEY_REUSED' };
    }
    return { record: this.actions.get(recorded.record.actionId) ?? recorded.record, replayed: recorded.replayed, decision, allowed: true, refusal: null };
  }

  /**
   * The single execution-time gate call every brokered action goes through: the policy service's
   * `decide` on the evaluated descriptor. It consults the advisor only for a pending discretionary
   * action and takes the policy fallback when the advisor fails, so nothing here can lower a decision.
   * The stored decision carries the advisor's Decision Plane id, which the receipt reports.
   */
  private executionDecision(principalId: string, projectId: string | null, descriptor: AgentActionDescriptor, context: GateContext | undefined, signal?: AbortSignal): Promise<GateDecision> {
    return this.policies.decide(principalId, projectId, descriptor, context, signal ? { signal } : {});
  }

  /**
   * The workflow an agent's trace is labelled with: the interactive run the agent was admitted under, or
   * the automation workflow that holds this workspace, coding or not.
   */
  workflowFor(principalId: string, workspaceId: string, agentId?: string): string | null {
    if (agentId !== undefined) {
      const interactive = this.database.prepare('SELECT id FROM interactive_coding_runs WHERE owner_id = ? AND workspace_id = ? AND agent_id = ? ORDER BY agent_generation DESC LIMIT 1')
        .get(principalId, workspaceId, agentId) as { id: string } | undefined;
      if (interactive) return interactive.id;
    }
    const row = this.database.prepare(`SELECT id FROM automation_workflows WHERE owner_id = ? AND workspace_id = ?
      ORDER BY created_at DESC, id LIMIT 1`).get(principalId, workspaceId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** The coding workflow bound to a workspace, if any. */
  bindingForWorkspace(principalId: string, workspaceId: string): CodingBinding | undefined {
    const row = this.database.prepare(`SELECT * FROM automation_workflows WHERE owner_id = ? AND workspace_id = ? AND project_id IS NOT NULL
      ORDER BY created_at DESC, id LIMIT 1`).get(principalId, workspaceId) as BindingRow | undefined;
    return row ? this.bindingOf(row) : undefined;
  }

  binding(principalId: string, workflowId: string): CodingBinding | undefined {
    const row = this.database.prepare('SELECT * FROM automation_workflows WHERE owner_id = ? AND id = ? AND project_id IS NOT NULL')
      .get(principalId, workflowId) as BindingRow | undefined;
    if (row) return this.bindingOf(row);
    const interactive = this.database.prepare('SELECT * FROM interactive_coding_runs WHERE owner_id = ? AND id = ?')
      .get(principalId, workflowId) as InteractiveRow | undefined;
    return interactive ? this.interactiveBindingOf(interactive) : undefined;
  }

  /**
   * Whether an agent spawn may be granted the brokered-only operations: only a running coding workflow's
   * own workspace, and only while coding is enabled.
   */
  permitsBrokeredSpawn(principalId: string, workspaceId: string): boolean {
    if (!this.enabled()) return false;
    const binding = this.bindingForWorkspace(principalId, workspaceId);
    return binding !== undefined && ACTIVE_STATES.has(binding.state);
  }

  /**
   * Records a brokered step and decides whether it may run now. A first call evaluates the gate and
   * stores INTENT (allowed) or REJECTED (refused). A replay returns the stored record and evaluates the
   * gate again, so a step that has not finished cannot outlive a revocation or a policy change; an
   * undispatched replay that is now refused is moved to REJECTED.
   */
  async begin(step: BrokeredStep): Promise<BrokeredAdmission> {
    const descriptor = AgentActionDescriptorSchema.parse(step.descriptor);
    const base = {
      principalId: step.binding.principalId, workflowId: step.binding.workflowId, workspaceId: step.binding.workspaceId,
      agentId: step.agent?.agentId ?? step.binding.agentId, agentGeneration: step.agent?.generation ?? step.binding.agentGeneration,
      idempotencyKey: step.idempotencyKey, origin: step.origin, step: step.step, descriptor, projectId: step.binding.projectId
    };
    if (!this.enabled()) {
      const recorded = this.actions.record({ ...base, decision: null, refusal: { reasonCode: 'CODING_DISABLED' }, state: 'REJECTED' });
      if (recorded.replayed) this.actions.transition(recorded.record.actionId, ['INTENT'], 'REJECTED', { errorCode: 'CODING_DISABLED' });
      return { record: this.actions.get(recorded.record.actionId) ?? recorded.record, replayed: recorded.replayed, decision: null, allowed: false, refusal: null };
    }
    const decision = await this.decide(step.binding, descriptor, step.usage ?? step.binding.usage, step.signal);
    // An owner approval lifts only REQUIRE_APPROVAL, only for a runner step, and only for the exact input
    // it was granted for; the receipt keeps the gate's decision and names the approval.
    let approvalId = decision.decision === 'REQUIRE_APPROVAL' && step.origin === 'runner' && step.approvedFor
      ? step.approvedFor(decision.inputFingerprint) : null;
    let staleApprovalId: string | undefined;
    if (decision.decision === 'REQUIRE_APPROVAL' && step.origin === 'agent' && step.agentApproval) {
      const lift = step.agentApproval(decision.inputFingerprint);
      if (lift && 'approvalId' in lift) approvalId = lift.approvalId;
      else if (lift) staleApprovalId = lift.staleApprovalId;
    }
    const allowed = decision.decision === 'ALLOW' || approvalId !== null;
    const recorded = this.actions.record({
      ...base, decision, state: allowed ? 'INTENT' : 'REJECTED', ...(approvalId !== null ? { outcome: { approvalId } } : {})
    });
    const stored = recorded.record.inputFingerprint;
    if (recorded.replayed && stored !== null && stored !== decision.inputFingerprint) {
      // The key was recorded for different input: never let one receipt stand for two actions.
      return { record: recorded.record, replayed: true, decision, allowed: false, refusal: 'IDEMPOTENCY_KEY_REUSED' };
    }
    if (recorded.replayed && !allowed) {
      this.actions.transition(recorded.record.actionId, ['INTENT'], 'REJECTED', { errorCode: decision.reasonCode });
    }
    return {
      record: this.actions.get(recorded.record.actionId) ?? recorded.record, replayed: recorded.replayed, decision, allowed, refusal: null,
      ...(staleApprovalId !== undefined ? { staleApprovalId } : {})
    };
  }

  /**
   * Records a refusal decided outside the gate (unsupported input, ambiguous repository, an unverifiable
   * checkout). A step already recorded but not yet dispatched is moved to REJECTED with the reason.
   */
  refuse(step: BrokeredStep, reasonCode: CodingErrorCode): CodingActionRecord {
    const descriptor = AgentActionDescriptorSchema.parse(step.descriptor);
    const recorded = this.actions.record({
      principalId: step.binding.principalId, workflowId: step.binding.workflowId, workspaceId: step.binding.workspaceId,
      agentId: step.agent?.agentId ?? step.binding.agentId, agentGeneration: step.agent?.generation ?? step.binding.agentGeneration,
      idempotencyKey: step.idempotencyKey, origin: step.origin, step: step.step, descriptor, projectId: step.binding.projectId,
      decision: null, refusal: { reasonCode }, state: 'REJECTED'
    });
    if (recorded.replayed) this.actions.transition(recorded.record.actionId, ['INTENT'], 'REJECTED', { errorCode: reasonCode });
    const record = this.actions.get(recorded.record.actionId) ?? recorded.record;
    this.trace(step.binding, record, step.agent?.requestId, this.now(), this.now());
    return record;
  }

  dispatched(record: CodingActionRecord): boolean {
    return this.actions.transition(record.actionId, ['INTENT', 'DISPATCHED', 'UNKNOWN'], 'DISPATCHED');
  }

  /** Settles an action and writes its trace span. */
  settle(binding: CodingBinding, record: CodingActionRecord, state: CodingActionState, outcome: CodingActionOutcome, startedAt: number, requestId?: string): void {
    // REJECTED and the other settled states are terminal: a late writer cannot reopen them.
    this.actions.transition(record.actionId, ['INTENT', 'DISPATCHED', 'UNKNOWN'], state, outcome);
    const settled = this.actions.get(record.actionId) ?? record;
    this.trace(binding, settled, requestId, startedAt, this.now());
  }

  /** Writes the span of a refused action; refusals are settled when they are recorded. */
  traceRefusal(binding: CodingBinding, record: CodingActionRecord, requestId?: string): void {
    this.trace(binding, record, requestId, this.now(), this.now());
  }

  /**
   * Wraps the agent proxy executor. Reads pass through unchanged. Edits, commands and Git reads of an
   * agent admitted under a capability preset, or of a coding workspace, are brokered; the brokered-only
   * operations are refused for any other agent, so an ordinary interactive agent can never run a
   * command through the proxy.
   */
  async executeAgentTool(request: AgentToolRequest, inner: (request: AgentToolRequest) => Promise<RunnerResponse>): Promise<RunnerResponse> {
    const brokeredOnly = BROKERED_ONLY.has(request.operation);
    const binding = this.bindingForAgent(request.ownerId, request.workspaceId, request.agentId, request.agentGeneration)
      ?? this.bindingForWorkspace(request.ownerId, request.workspaceId);
    if (!binding) {
      if (brokeredOnly) return agentRefusal('ACTION_DENIED', `${request.operation} is available only to a coding workflow or preset agent`, undefined, { reasonCode: null, step: null, actionClass: null });
      return await inner(request);
    }
    if (!EDIT_OPERATIONS.has(request.operation) && !brokeredOnly) return await inner(request);
    if (!(CODING_PROXY_OPERATIONS as readonly string[]).includes(request.operation)) {
      return agentRefusal('ACTION_DENIED', `${request.operation} is not part of the coding tool set`, undefined, { reasonCode: null, step: null, actionClass: null });
    }
    const agent = { agentId: request.agentId, generation: request.agentGeneration, requestId: request.requestId };
    const key = `agent:${request.agentId}:${request.agentGeneration}:${request.requestId}`;
    const base = { binding, origin: 'agent' as const, idempotencyKey: key, usage: request.usage, agent };
    let toolInput = request.toolInput;
    let descriptor: AgentActionDescriptorInput;
    let step: CodingActionStep;
    let recipe: { name: TaskRecipeCandidate['name']; manifestDigest: string } | undefined;
    if (request.operation === 'exec_run' && toolInput.recipe !== undefined) {
      // A recipe runs the argv detection builds from the checkout's manifests now, never one the agent sends.
      const resolved = await this.resolveRecipe(request, toolInput);
      if (!resolved.ok) {
        return { ok: false, message: 'invalid tool input', error: { code: 'INVALID_INPUT', message: resolved.message, retryable: false }, truncated: false };
      }
      toolInput = resolved.toolInput;
      recipe = { name: resolved.candidate.name, manifestDigest: resolved.candidate.manifestDigest };
    }
    if (request.operation === 'exec_run') {
      step = 'exec_run';
      const plan = planBrokeredExec(binding.repository, toolInput);
      if (!plan.ok) {
        if (plan.code === 'INVALID_INPUT') {
          return { ok: false, message: 'invalid tool input', error: { code: 'INVALID_INPUT', message: plan.message, retryable: false }, truncated: false };
        }
        const record = this.refuse({ ...base, step, descriptor: plan.descriptor }, plan.code);
        return agentRefusal(plan.code, plan.message, { actionId: record.actionId }, { reasonCode: null, step, actionClass: plan.descriptor.actionClass });
      }
      descriptor = recipe ? { ...plan.descriptor, recipe } : plan.descriptor;
      const parsed = AgentActionDescriptorSchema.safeParse(descriptor);
      // The executor receives the argv the gate analyzes, never the agent's original array, and the
      // broker owns the rest: an agent command never runs privileged, detached or with a grant.
      toolInput = brokeredExecInput(toolInput, plan.form, plan.cwd, parsed.success ? parsed.data.command ?? [] : [], {
        keys: parsed.success ? parsed.data.envKeys ?? [] : [], values: plan.env
      });
    } else if (BROKERED_READS.has(request.operation)) {
      step = request.operation as CodingActionStep;
      descriptor = { version: 1, actionClass: 'read', repository: binding.repository };
    } else {
      step = request.operation as CodingActionStep;
      const paths = pathsOf(request.operation, toolInput);
      descriptor = { version: 1, actionClass: editActionClass(paths), repository: binding.repository, paths };
    }
    if (!AgentActionDescriptorSchema.safeParse(descriptor).success) {
      return { ok: false, message: 'invalid tool input', error: { code: 'INVALID_INPUT', message: 'the tool input does not name valid paths', retryable: false }, truncated: false };
    }
    if (this.workspaces.repositoryCount(request.workspaceId) > 1) {
      const record = this.refuse({ ...base, step, descriptor }, 'REPOSITORY_AMBIGUOUS');
      return agentRefusal('REPOSITORY_AMBIGUOUS', 'the coding workspace holds more than one repository', { actionId: record.actionId }, { reasonCode: null, step, actionClass: descriptor.actionClass });
    }
    if (binding.kind === 'interactive' && (binding.workspaceId !== request.workspaceId || binding.agentGeneration !== request.agentGeneration)) {
      return agentRefusal('ACTION_DENIED', 'the tool request does not belong to the admitted agent', undefined, { reasonCode: null, step, actionClass: descriptor.actionClass });
    }
    const startedAt = this.now();
    // Approvals bind the lineage, the described action and the exact payload (the original tool input).
    const approvals = this.agentApprovals?.enabled() === true && request.rootAgentId !== undefined ? this.agentApprovals : undefined;
    const rootAgentId = request.rootAgentId ?? request.agentId;
    const payloadHash = effectPayloadHash(request.operation, request.toolInput);
    const agentApproval = approvals
      ? (fingerprint: string) => approvals.lift(binding.principalId, rootAgentId, `agent:${fingerprint}`, agentActionDigest(fingerprint, payloadHash))
      : undefined;
    const admission = await this.begin({ ...base, step, descriptor, signal: request.signal, agentApproval });
    if (admission.refusal !== null) {
      return agentRefusal('ACTION_DENIED', admission.refusal, { actionId: admission.record.actionId }, { reasonCode: null, step, actionClass: descriptor.actionClass });
    }
    if (!admission.allowed) {
      this.traceRefusal(binding, admission.record, request.requestId);
      if (admission.staleApprovalId !== undefined) {
        return agentRefusal('APPROVAL_STALE', 'the owner approved a different version of this action; nothing ran', {
          actionId: admission.record.actionId, approvalId: admission.staleApprovalId
        }, { reasonCode: admission.decision?.reasonCode ?? null, step, actionClass: descriptor.actionClass });
      }
      const code = admission.decision === null ? 'CODING_DISABLED'
        : admission.decision.decision === 'REQUIRE_APPROVAL' ? 'ACTION_REQUIRES_APPROVAL' : 'ACTION_DENIED';
      const decision = admission.decision;
      // A held call asks the owner: the refusal names the PENDING approval, and the agent waits for it.
      // A recipe or package plan is the owner's way to allow those actions, so they are hinted at, not asked for.
      const askable = code === 'ACTION_REQUIRES_APPROVAL'
        && hintFor({ refusalCode: code, reasonCode: decision?.reasonCode ?? null, step, actionClass: descriptor.actionClass }).code === 'not_available';
      const pending = askable && approvals && decision
        ? approvals.request({
          principalId: binding.principalId, agentRootId: rootAgentId, agentId: request.agentId, agentGeneration: request.agentGeneration,
          workspaceId: request.workspaceId, workspaceGeneration: request.workspaceGeneration, record: admission.record, decision,
          stepKey: `agent:${decision.inputFingerprint}`, actionDigest: agentActionDigest(decision.inputFingerprint, payloadHash), payloadHash
        })
        : null;
      return agentRefusal(code, decision?.reasonCode ?? 'coding is disabled on this instance', {
        actionId: admission.record.actionId, decision: decision?.decision ?? 'DENY', reasonCode: admission.record.reasonCode,
        ...(pending ? { approvalId: pending.approvalId } : {})
      }, { reasonCode: decision?.reasonCode ?? null, step, actionClass: descriptor.actionClass, ...(pending ? { approvalId: pending.approvalId } : {}) });
    }
    if (admission.replayed && admission.record.state !== 'INTENT') {
      return agentRefusal('ACTION_DENIED', 'this tool request was already brokered', { actionId: admission.record.actionId }, { reasonCode: null, step, actionClass: descriptor.actionClass });
    }
    if (!this.dispatched(admission.record)) {
      // Another writer settled this action first; dispatching it again could act twice.
      return agentRefusal('ACTION_DENIED', 'this tool request was already brokered', { actionId: admission.record.actionId }, { reasonCode: null, step, actionClass: descriptor.actionClass });
    }
    try {
      const result = await inner({ ...request, toolInput });
      const exitCode = (result.data as { exitCode?: unknown } | undefined)?.exitCode;
      this.settle(binding, admission.record, result.ok ? 'APPLIED' : 'REJECTED', {
        ...(typeof exitCode === 'number' ? { exitCode } : {}),
        ...(result.ok ? {} : { errorCode: result.error?.code ?? 'TOOL_ERROR' })
      }, startedAt, request.requestId);
      return result;
    } catch (error) {
      // The executor did not answer; the working tree is re-read by the publish steps, which never trust this outcome.
      this.settle(binding, admission.record, 'UNKNOWN', { errorCode: (error as { code?: unknown })?.code === undefined ? 'UNKNOWN' : String((error as { code: unknown }).code).slice(0, 100) }, startedAt, request.requestId);
      throw error;
    }
  }

  private decide(binding: CodingBinding, descriptor: AgentActionDescriptor, usage: CodingUsage | null, signal: AbortSignal | undefined): Promise<GateDecision> {
    return this.executionDecision(binding.principalId, binding.projectId, descriptor, this.context(binding, usage, descriptor), signal);
  }

  /**
   * Turns an agent's `recipe` input into the argv input the rest of exec_run brokering analyzes. The
   * recipe runs at the checkout root with the detected argv; `command`, `argv` and `cwd` are refused
   * with it so nothing the agent sends changes what runs.
   */
  private async resolveRecipe(request: AgentToolRequest, toolInput: Record<string, unknown>): Promise<
    { ok: true; toolInput: Record<string, unknown>; candidate: TaskRecipeCandidate } | { ok: false; message: string }
  > {
    if (!this.recipes) return { ok: false, message: 'project recipes are not available on this instance' };
    const plan = recipeExecInput(toolInput);
    if (!plan.ok) return plan;
    let candidates: TaskRecipeCandidate[];
    try {
      candidates = await this.recipes.detect(request.ownerId, request.workspaceId, request.signal);
    } catch (error) {
      // Uncommitted manifest changes are the agent's to resolve, so that refusal says which files.
      const conflict = error instanceof HarnessError && error.code === 'CONFLICT' ? error.message : undefined;
      return { ok: false, message: conflict ?? 'the repository manifests could not be read' };
    }
    const candidate = candidates.find((entry) => entry.name === plan.name);
    if (!candidate) return { ok: false, message: `the repository does not define a ${plan.name} recipe` };
    return { ok: true, toolInput: { ...plan.toolInput, argv: [...candidate.argv] }, candidate };
  }

  /** Runtime facts the gate re-checks: usage, pinned revisions, workspace generation, revocation and a recipe's approval pin. */
  private context(binding: CodingBinding, usage: CodingUsage | null, descriptor?: AgentActionDescriptor): GateContext {
    // Only runs admitted before this one count, so the run admitted first keeps its slot at every action.
    const automations = this.database.prepare(`SELECT COUNT(*) AS count FROM automation_workflows WHERE owner_id = ? AND id != ?
      AND project_id IS NOT NULL AND state IN ('STARTING', 'RUNNING', 'WAITING_FOR_HUMAN')
      AND (COALESCE(coding_started_at, created_at) < ? OR (COALESCE(coding_started_at, created_at) = ? AND id < ?))`)
      .get(binding.principalId, binding.workflowId, binding.startedAt, binding.startedAt, binding.workflowId) as { count: number };
    const others = { count: automations.count + this.activeInteractiveRuns(binding.principalId, { id: binding.workflowId, startedAt: binding.startedAt }) };
    const current = binding.workspaceId === null ? null : this.workspaces.generation(binding.workspaceId);
    const revoked = !ACTIVE_STATES.has(binding.state) || (binding.workspaceId !== null && current === null);
    return {
      usage: {
        ...(usage ? { costMicros: usage.costMicros, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
        elapsedSeconds: Math.max(0, Math.floor((this.now() - binding.startedAt - binding.pausedMs) / 1_000)),
        concurrentRuns: others.count
      },
      ...(binding.pinned ? { pinned: binding.pinned } : {}),
      ...(binding.workspaceGeneration !== null && current !== null
        ? { workspaceGeneration: { pinned: binding.workspaceGeneration, current } }
        : {}),
      revoked,
      ...(descriptor?.recipe ? { recipePin: this.recipePin(binding, descriptor.recipe.name) } : {}),
      ...(binding.preset ? { preset: binding.preset } : {})
    };
  }

  /** Read at every decision, so a revoked or re-approved recipe takes effect on the next action. */
  private recipePin(binding: CodingBinding, name: TaskRecipeCandidate['name']): GateContext['recipePin'] {
    const repository = TaskRecipeRepositorySchema.safeParse(binding.repository.toLowerCase());
    if (!this.recipes || !repository.success) return null;
    return this.recipes.pins.pin(binding.principalId, repository.data, name);
  }

  private trace(binding: CodingBinding, record: CodingActionRecord, requestId: string | undefined, startedAt: number, endedAt: number): void {
    const agentId = record.agentId ?? binding.agentId;
    const generation = record.agentGeneration ?? binding.agentGeneration;
    if (!this.traces || agentId === null || generation === null) return;
    const consult = this.actions.advisorConsult(record.actionId);
    const placed = this.traces.action({ agentId, generation }, {
      actionId: record.actionId, step: record.step, actionClass: record.descriptor.actionClass, decision: record.decision,
      reasonCode: record.reasonCode, state: record.state, requestId,
      ...(record.outcome.branch ? { branch: record.outcome.branch } : record.descriptor.branch ? { branch: record.descriptor.branch } : {}),
      ...(record.outcome.commitSha ? { commitSha: record.outcome.commitSha } : {}),
      ...(record.outcome.prNumber ? { prNumber: record.outcome.prNumber } : {}),
      inputDigest: traceInputDigest(record.descriptor),
      ...(consult ? {
        advisor: { decisionId: consult.decisionId, effect: consult.effect, risk: consult.risk, confidence: consult.confidence, fallbackReason: consult.fallbackReason }
      } : {}),
      startedAt, endedAt
    });
    if (placed) this.actions.attachTrace(record.actionId, placed.traceId, placed.spanId);
  }

  private bindingOf(row: BindingRow): CodingBinding | undefined {
    const snapshot = JSON.parse(row.rule_snapshot_json) as { match?: { repository?: unknown }; action?: { coding?: unknown } };
    const coding = CodingRuleActionSchema.safeParse(snapshot.action?.coding);
    const repository = snapshot.match?.repository;
    if (!coding.success || typeof repository !== 'string') return undefined;
    let pinned: CodingBinding['pinned'] = null;
    if (row.policy_revision_json) {
      const parsed = JSON.parse(row.policy_revision_json) as { globalRevisionId?: string | null; projectRevisionId?: string | null };
      pinned = { globalRevisionId: parsed.globalRevisionId ?? null, projectRevisionId: parsed.projectRevisionId ?? null };
    }
    let usage: CodingUsage | null = null;
    if (row.usage_json) {
      const parsed = JSON.parse(row.usage_json) as Partial<CodingUsage>;
      if (typeof parsed.inputTokens === 'number' && typeof parsed.outputTokens === 'number' && typeof parsed.costMicros === 'number') {
        usage = { inputTokens: parsed.inputTokens, outputTokens: parsed.outputTokens, costMicros: parsed.costMicros };
      }
    }
    return {
      kind: 'automation', workflowId: row.id, principalId: row.owner_id, repository, projectId: row.project_id, coding: coding.data, preset: null, state: row.state,
      workspaceId: row.workspace_id, workspaceGeneration: row.workspace_generation, agentId: row.agent_id, agentGeneration: row.agent_generation,
      startedAt: row.coding_started_at ?? row.created_at, pausedMs: row.paused_ms ?? 0, pinned, usage
    };
  }

  private interactiveBindingOf(row: InteractiveRow): CodingBinding | undefined {
    const preset = CapabilityPresetSchema.safeParse(row.preset);
    if (!preset.success) return undefined;
    const snapshot = JSON.parse(row.rule_snapshot_json) as { action?: { coding?: unknown } };
    const coding = snapshot.action?.coding === undefined ? null : CodingShipActionSchema.safeParse(snapshot.action.coding);
    if (coding !== null && !coding.success) return undefined;
    const parsed = JSON.parse(row.policy_revision_json) as { globalRevisionId?: string | null; projectRevisionId?: string | null };
    let usage: CodingUsage | null = null;
    if (row.usage_json) {
      const value = JSON.parse(row.usage_json) as Partial<CodingUsage>;
      if (typeof value.inputTokens === 'number' && typeof value.outputTokens === 'number' && typeof value.costMicros === 'number') {
        usage = { inputTokens: value.inputTokens, outputTokens: value.outputTokens, costMicros: value.costMicros };
      }
    }
    return {
      kind: 'interactive', workflowId: row.id, principalId: row.owner_id, repository: row.repository, projectId: row.project_id,
      coding: coding === null ? null : coding.data, preset: preset.data, state: row.state,
      workspaceId: row.workspace_id, workspaceGeneration: row.workspace_generation, agentId: row.agent_id, agentGeneration: row.agent_generation,
      startedAt: row.coding_started_at, pausedMs: row.paused_ms, usage,
      pinned: { globalRevisionId: parsed.globalRevisionId ?? null, projectRevisionId: parsed.projectRevisionId ?? null }
    };
  }
}
