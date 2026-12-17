/**
 * The agent projection the BFF returns (`agentProjection` in
 * `apps/api/src/dashboard-response.ts`) and the display helpers the list, the hierarchy
 * and the detail page share. Owner ids, credentials, prompts and raw transcripts never
 * reach this projection; log content arrives already bounded and redacted.
 */
import type { StatusTone } from '@/components/data/status-badge';
import { formatCostMicros, formatNumber } from '@/lib/format';

export const AGENT_STATUSES = ['SPAWNING', 'RUNNING', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED', 'WAITING_FOR_HUMAN', 'CONTINUED'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** The attention filter values the BFF understands (`agentNeedsAttention` in the router). */
export const AGENT_ATTENTION = ['needs-attention', 'clear'] as const;

/** Profile ids are short slugs; the route bounds the param to the same length. */
export const PROFILE_FILTER_MAX = 120;
export type AgentAttention = (typeof AGENT_ATTENTION)[number];

export type AgentBudget = { ttlSeconds?: number; maxOutputBytes?: number; maxInputTokens?: number; maxOutputTokens?: number; maxCostMicros?: number };
export type AgentUsage = { inputTokens?: number; outputTokens?: number; costMicros?: number; outputBytes?: number; eventCount?: number; toolTimeMs?: number; wallTimeMs?: number };

export type Agent = {
  agentId: string;
  commandReceipts?: CommandReceipt[];
  workspaceId?: string;
  parentAgentId?: string | null;
  profileId?: string | null;
  status?: string;
  generation?: number;
  createdAt?: string;
  startedAt?: string | null;
  terminalAt?: string | null;
  expiresAt?: string | null;
  terminalReason?: string | null;
  outcomeUnknown?: boolean;
  proxyOperations?: string[];
  /** The owner approval a parked agent waits for (status WAITING_FOR_HUMAN). */
  pendingApprovalId?: string | null;
  /** The continuation that carried the work on after an approve (status CONTINUED). */
  continuedBy?: string | null;
  budget?: AgentBudget;
  usage?: AgentUsage;
  mission?: AgentMission;
  worktree?: AgentWorktree;
  supervision?: AgentSupervision;
  /** A non-default engine; absent means Pi. */
  runtime?: string;
  /** What a managed CLI run ran on, as the runner recorded it at spawn. */
  runRecord?: AgentRunRecord;
};

/** The BFF's redacted run record: a version, a revision, a mode and an opaque account id. */
export type AgentRunRecord = {
  runtime?: string;
  cliVersion?: string;
  adapterRevision?: number;
  credentialMode?: 'api-key' | 'native-subscription';
  accountConnectionId?: string | null;
};

/** Pool amounts the runner reports for a mission (`missionProjection` in the BFF). */
export type MissionAmounts = { costMicros?: number; inputTokens?: number; outputTokens?: number };
export type AgentMission = {
  rootAgentId?: string;
  state?: string;
  activeChildren?: number;
  members?: number;
  deadlineAt?: string;
  budget?: { maxCostMicros?: number; maxInputTokens?: number; maxOutputTokens?: number; maxDurationSeconds?: number; maxConcurrentChildren?: number };
  reserved?: MissionAmounts;
  settled?: MissionAmounts;
  remaining?: MissionAmounts;
  definitionOfDone?: { recipes?: string[]; allowCiChanges?: boolean; timeoutMs?: number } | null;
};
export type AgentWorktree = { name?: string; branch?: string; baseSha?: string | null; state?: string };
/** An advisory Decision Plane suggestion: it never cancels or steers the run. */
export type AgentSupervisionAdvice = {
  advisory?: true;
  decisionId?: string;
  action?: 'continue' | 'steer' | 'cancel';
  confidence?: number;
  looping?: number;
  toolCalls?: number;
  evaluatedAt?: string;
};
export type AgentSupervision = { repeatedFailures?: number; steered?: boolean; advice?: AgentSupervisionAdvice };

export type AgentRecipeEvidence = { name?: string; ok?: boolean; exitCode?: number | null; errorCode?: string | null; durationMs?: number; outputTail?: string };
export type AgentVerification = {
  verificationId?: string;
  rootAgentId?: string;
  state?: string;
  code?: string | null;
  attempt?: number;
  baseSha?: string | null;
  headSha?: string | null;
  remediationAgentId?: string | null;
  stale?: boolean;
  startedAt?: string;
  finishedAt?: string | null;
  reconciled?: { agentId?: string; branch?: string | null; commitSha?: string | null; merged?: boolean }[];
  conflicts?: { agentId?: string; paths?: string[] }[];
  recipes?: AgentRecipeEvidence[];
  pathFindings?: { path?: string; rule?: string }[];
};

/** The runner verdict (`agentResultProjection` in the BFF). VERIFIED comes only from the runner-side verifier. */
export type AgentResult = {
  agentId?: string;
  status?: string;
  ready?: boolean;
  outcome?: string | null;
  nextAction?: string;
  terminalReasonCode?: string | null;
  mission?: AgentMission;
  verification?: AgentVerification | null;
};

/** A mission root the runner says is ready for the verifier, or for a remediating verification. */
export function canVerifyMission(agent: Agent, result: AgentResult | undefined): boolean {
  if (!agent.mission || agent.mission.rootAgentId !== agent.agentId) return false;
  return result?.nextAction === 'VERIFY' || result?.nextAction === 'REMEDIATE';
}

const VERIFICATION_CODE_LABELS: Record<string, string> = {
  MEMBERS_ACTIVE: 'A mission agent is still running',
  ROOT_NOT_SUCCEEDED: 'The root agent did not succeed',
  UNKNOWN_EFFECTS: 'A mission agent has workspace changes with unknown effects',
  NO_DEFINITION_OF_DONE: 'The mission has no Definition of Done',
  RECIPE_NOT_APPROVED: 'A Definition of Done recipe is not owner-approved',
  RECIPE_FAILED: 'A Definition of Done recipe failed',
  PATH_CHECK_FAILED: 'The change touches a refused path',
  MERGE_CONFLICT: 'A worktree branch conflicted; the runner commits were undone',
  WORKTREE_UNAVAILABLE: 'A worktree could not be prepared',
  GIT_FAILED: 'A Git step failed',
  RUNNER_RESTART: 'The runner restarted during verification',
  FAILED_MEMBER_CHANGES: 'A mission agent that did not succeed left changes in a reconciled tree',
  TOO_MANY_MEMBERS: 'The mission has more agents than the verifier reconciles'
};

export function verificationCodeLabel(code: unknown): string | undefined {
  return typeof code === 'string' ? VERIFICATION_CODE_LABELS[code] ?? code : undefined;
}

export type AgentLogEvent = { cursor?: string; timestamp?: number | string; type?: string; content?: string };
export type AgentLogPage = {
  cursor?: string;
  nextCursor?: string;
  retainedBaseCursor?: string;
  truncated?: boolean;
  hasMore?: boolean;
  events?: AgentLogEvent[];
};

export type AgentFilters = {
  status?: AgentStatus | undefined;
  workspaceId?: string | undefined;
  profileId?: string | undefined;
  parentAgentId?: string | undefined;
  attention?: AgentAttention | undefined;
};

const STATUS_LABELS: Record<AgentStatus, string> = {
  SPAWNING: 'Spawning', RUNNING: 'Running', CANCELLING: 'Cancelling', SUCCEEDED: 'Succeeded',
  FAILED: 'Failed', CANCELLED: 'Cancelled', TIMED_OUT: 'Timed out', LIMIT_EXCEEDED: 'Limit exceeded', INTERRUPTED: 'Interrupted',
  WAITING_FOR_HUMAN: 'Waiting for approval', CONTINUED: 'Continued'
};

export function agentStatusLabel(status: unknown): string {
  return STATUS_LABELS[status as AgentStatus] ?? 'Unknown';
}

/** States the runner can still move on its own; only these are worth polling. */
const LIVE_STATUSES = new Set<string>(['SPAWNING', 'RUNNING', 'CANCELLING']);
export function isLiveAgent(status: unknown): boolean {
  return LIVE_STATUSES.has(String(status));
}

/**
 * Lifecycle-command receipt states (`AgentMessageDeliveryStateSchema` in
 * `packages/contracts/src/runner-api.ts`). Only `APPLIED`, `REJECTED` and `UNKNOWN` are final;
 * states may grow, so a state this build does not know is treated as not final and followed.
 */
const FINAL_RECEIPT_STATES = new Set<string>(['APPLIED', 'REJECTED', 'UNKNOWN']);
const RECEIPT_STATE_DESCRIPTIONS: Record<string, string> = {
  RESERVED: 'Admitted, not yet written to the agent.',
  SENT: 'Written to the agent channel; the engine has not confirmed it yet.',
  ACKNOWLEDGED: 'The engine accepted it into its own queue.',
  APPLIED: 'The engine reports it took effect.',
  REJECTED: 'Refused, so it never took effect. Codex and Claude Code reject every message.',
  UNKNOWN: 'A restart, a lost transport or the run ending left the outcome unproven. It is never resent.'
};
const RECEIPT_TONES: Record<string, StatusTone> = {
  RESERVED: 'neutral', SENT: 'info', ACKNOWLEDGED: 'info', APPLIED: 'success', REJECTED: 'danger', UNKNOWN: 'warning'
};

/** A lifecycle-command receipt from the agent detail read (`commandReceipts` on `agent_status`). */
export type CommandReceipt = {
  kind: 'message' | 'cancel';
  mode?: 'steer' | 'followUp';
  generation: number;
  state: string;
  createdAt: string;
  updatedAt: string;
  reason: string | null;
};

export function isFinalReceiptState(state: unknown): boolean {
  return typeof state === 'string' && FINAL_RECEIPT_STATES.has(state);
}

export function receiptStateDescription(state: string): string {
  return RECEIPT_STATE_DESCRIPTIONS[state] ?? 'A state this Dashboard does not know yet, so it is treated as not final.';
}

export function receiptTone(state: string): StatusTone {
  return RECEIPT_TONES[state] ?? 'neutral';
}

export function hasOpenReceipts(receipts: readonly CommandReceipt[] | undefined): boolean {
  return (receipts ?? []).some((receipt) => !isFinalReceiptState(receipt.state));
}

/**
 * The hard cap on following open receipts by re-reading the agent: a count of reads and a time
 * since the follow (re)started. It applies to every non-final state, including one this build
 * does not know, so a receipt that never settles cannot poll forever.
 */
export const RECEIPT_FOLLOW_MAX_READS = 36;
export const RECEIPT_FOLLOW_MAX_MS = 180_000;
/** When the follow (re)started, and the detail read count at that moment (eads in the cap is relative to it). */
export type ReceiptFollow = { startedAt: number; reads: number };

export function receiptFollowWithinCap(follow: ReceiptFollow, now: number): boolean {
  return follow.reads < RECEIPT_FOLLOW_MAX_READS && now - follow.startedAt < RECEIPT_FOLLOW_MAX_MS;
}

/** States that accept a steering message or a cancel (a cancelling agent is already stopping). */
export function isControllableAgent(status: unknown): boolean {
  return status === 'SPAWNING' || status === 'RUNNING';
}

/**
 * The `/agents` query for a set of filters, exactly the keys the legacy loader sent.
 * Without a filter it is `{}`, the registry read the route warms.
 */
export function agentListQuery(filters: AgentFilters): Record<string, string> {
  const query: Record<string, string> = {};
  for (const key of ['status', 'workspaceId', 'profileId', 'parentAgentId', 'attention'] as const) {
    const value = filters[key];
    if (value) query[key] = value;
  }
  return query;
}

export type BudgetUtilization = { state: 'unknown' | 'ok' | 'close' | 'exhausted'; percent: number | undefined };

/**
 * Usage against a limit. A missing or unlimited budget is "unknown" rather than 0%, because
 * a zero would read as a measurement the runner never made. Over-spend clamps at 100%.
 */
export function budgetUtilization(used: unknown, max: unknown): BudgetUtilization {
  if (typeof used !== 'number' || typeof max !== 'number' || !Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return { state: 'unknown', percent: undefined };
  const percent = Math.min(100, Math.round((used / max) * 100));
  return { state: percent >= 100 ? 'exhausted' : percent >= 80 ? 'close' : 'ok', percent };
}

export function percentLabel(utilization: BudgetUtilization): string {
  return utilization.percent === undefined ? 'Not reported' : `${utilization.percent}%`;
}

/** "1,000 of 200,000" with "Not reported" for a side the runner did not send. */
export function usageOf(used: unknown, max: unknown, format: (value: unknown) => string = formatNumber): string {
  const show = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? format(value) : 'Not reported');
  return `${show(used)} of ${show(max)}`;
}

export function costOf(micros: unknown): string {
  return typeof micros === 'number' && Number.isFinite(micros) ? formatCostMicros(micros) : 'Not reported';
}

/** Age since start (or creation), as the legacy list reports it. */
export function agentAge(agent: Agent, now = Date.now()): string {
  const started = Date.parse(agent.startedAt ?? agent.createdAt ?? '');
  if (!Number.isFinite(started)) return 'Not reported';
  const minutes = Math.max(0, Math.round((now - started) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
}

export function agentTtl(agent: Agent, now = Date.now()): string {
  const expiresAt = Date.parse(agent.expiresAt ?? '');
  if (!Number.isFinite(expiresAt)) return 'Not reported';
  const remaining = expiresAt - now;
  return remaining <= 0 ? 'Expired' : `${Math.round(remaining / 60_000)} min`;
}

/**
 * The parent/child index. An agent whose parent is not in this list hangs off the root,
 * so a bounded or filtered page can never hide it from the hierarchy.
 */
export function agentTreeIndex(agents: readonly Agent[]): Map<string, Agent[]> {
  const known = new Set(agents.map((agent) => agent.agentId));
  const byParent = new Map<string, Agent[]>();
  for (const agent of agents) {
    const parent = agent.parentAgentId && known.has(agent.parentAgentId) && agent.parentAgentId !== agent.agentId ? agent.parentAgentId : 'root';
    const siblings = byParent.get(parent) ?? [];
    siblings.push(agent);
    byParent.set(parent, siblings);
  }
  return byParent;
}

/** The agents of a list response; a projection without the list reads as empty. */
export function agentsOf(data: unknown): Agent[] {
  const agents = data && typeof data === 'object' ? (data as { agents?: unknown }).agents : undefined;
  return Array.isArray(agents) ? agents.filter((agent): agent is Agent => Boolean(agent) && typeof (agent as Agent).agentId === 'string') : [];
}

/** The steering message bound: `boundedUtf8Text(65_536)` in the runner contract counts UTF-8 bytes. */
export const AGENT_MESSAGE_MAX_BYTES = 65_536;
/** `agent_cancel.reason` is at most 2,000 characters. */
export const AGENT_CANCEL_REASON_MAX = 2_000;

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}
