import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import { bffPrefix } from '@/lib/bff-mutation';
import { bffQuery } from '@/lib/bff-query';
import { agentApprovalIsActionable } from '@/lib/approvals-summary';

export type GrantStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CONSUMED' | 'EXPIRED';
export type PrivilegeGrant = {
  id: string;
  workspaceId: string;
  command: string;
  cwd?: string | null;
  commandSha256?: string | null;
  status: GrantStatus | string;
  createdAt?: string | number | null;
  expiresAt?: string | number | null;
  consumedAt?: string | number | null;
};

export type PlanStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'CONSUMED';
export type PackagePlan = {
  planId: string;
  planDigest: string;
  status: PlanStatus | string;
  scope?: string | null;
  workspaceId?: string | null;
  ecosystem?: string | null;
  name: string;
  version: string;
  requestedSpec?: string | null;
  integrity?: string | null;
  sizeEstimateBytes?: number | null;
  lifecycleScripts?: boolean | null;
  binaries?: string[] | null;
  conflicts?: Array<{ binary?: string; name?: string; scope?: string }> | null;
  stale?: boolean;
  dependencyCount?: number | null;
  affectedWorkspaces?: string[] | null;
  source?: { resolved?: string | null; registry?: string | null } | null;
  runtime?: Partial<Record<'node' | 'npm' | 'python' | 'uv', string | null>> | null;
  currentRelease?: { version?: string | null } | null;
  decidedBy?: string | null;
  createdAt?: string | number | null;
  expiresAt?: string | number | null;
};
export type PackagePlans = { enabled: boolean; approvalMode?: string | null; plans: PackagePlan[] };

export const GRANT_STATUS_LABELS: Record<string, string> = { PENDING: 'Pending', APPROVED: 'Approved', REJECTED: 'Rejected', CONSUMED: 'Used', EXPIRED: 'Expired' };
export const PLAN_STATUS_LABELS: Record<string, string> = { PENDING_APPROVAL: 'Pending', APPROVED: 'Approved, awaiting apply', REJECTED: 'Rejected', EXPIRED: 'Expired', CONSUMED: 'Applied' };
export const ECOSYSTEM_LABELS: Record<string, string> = { npm: 'npm', uv: 'Python (uv)' };

function expired(expiresAt: string | number | null | undefined, now: number): boolean {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return false;
  const time = new Date(expiresAt).getTime();
  return Number.isFinite(time) && time <= now;
}

export function grantIsActionable(grant: PrivilegeGrant, now = Date.now()): boolean {
  return grant.status === 'PENDING' && !expired(grant.expiresAt, now);
}

/** A pending grant past its expiry reads "Expired", like the classic Dashboard. */
export function grantStatusLabel(grant: PrivilegeGrant, now = Date.now()): string {
  if (grant.status === 'PENDING' && expired(grant.expiresAt, now)) return 'Expired';
  return GRANT_STATUS_LABELS[grant.status] ?? grant.status;
}

/** Only an unexpired plan still waiting for a decision offers Approve and counts toward the badge. */
export function planIsActionable(plan: PackagePlan, now = Date.now()): boolean {
  return plan.status === 'PENDING_APPROVAL' && !expired(plan.expiresAt, now);
}

export function planCanWithdraw(plan: PackagePlan, now = Date.now()): boolean {
  return plan.status === 'APPROVED' && !expired(plan.expiresAt, now);
}

/** An open plan past its expiry reads "Expired", like the classic Dashboard. */
export function planStatusLabel(plan: PackagePlan, now = Date.now()): string {
  const open = plan.status === 'PENDING_APPROVAL' || plan.status === 'APPROVED';
  if (open && !planIsActionable(plan, now) && !planCanWithdraw(plan, now)) return 'Expired';
  return PLAN_STATUS_LABELS[plan.status] ?? 'Unknown';
}

/** The leading and trailing characters identify a digest at a glance; the full value stays one focus away. */
export function shortDigest(digest: string): string {
  return digest.length > 20 ? `${digest.slice(0, 12)}…${digest.slice(-6)}` : digest;
}

/** Binary units, because quotas are configured in powers of two. */
export function formatPackageBytes(value: unknown): string {
  const bytes = Number(value);
  if (value === null || value === undefined || !Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit += 1; }
  return `${unit === 0 ? amount : amount.toFixed(amount >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function runtimeText(runtime: PackagePlan['runtime']): string {
  if (!runtime || typeof runtime !== 'object') return 'Not reported';
  const parts = ([['Node', runtime.node], ['npm', runtime.npm], ['Python', runtime.python], ['uv', runtime.uv]] as const)
    .filter(([, version]) => typeof version === 'string' && version)
    .map(([name, version]) => `${name} ${version}`);
  return parts.length ? parts.join(' · ') : 'Not reported';
}

export function planRisks(plan: PackagePlan): string[] {
  const risks: string[] = [];
  if (plan.lifecycleScripts) risks.push('Runs npm lifecycle scripts while building. Install scripts execute package code in the builder.');
  const conflicts = Array.isArray(plan.conflicts) ? plan.conflicts : [];
  if (conflicts.length) {
    risks.push(`Binary name collisions: ${conflicts.map((conflict) => `${conflict.binary} (already provided by ${conflict.name}${conflict.scope === 'workspace' ? ' in a workspace' : ''})`).join(', ')}. The apply is refused until they are resolved.`);
  }
  if (plan.stale) risks.push('The package changed after this plan was made. Approval will be refused; create a new plan.');
  return risks;
}

/** The approvals count the nav badge shows: actionable grants, plans and agent actions. */
export function pendingApprovals(
  grants: readonly PrivilegeGrant[], plans: readonly PackagePlan[], agentApprovals: readonly AgentApproval[] = [], now = Date.now()
): number {
  return grants.filter((grant) => grantIsActionable(grant, now)).length + plans.filter((plan) => planIsActionable(plan, now)).length
    + agentApprovals.filter((approval) => agentApprovalIsActionable(approval, now)).length;
}

// ---------------------------------------------------------------------------
// Agent action approvals: coding workflow steps the execution policy held for the owner. The shape is
// `AgentApprovalSummarySchema` (`packages/contracts/src/agent-approvals-api.ts`), which the BFF parses
// strictly before answering; every field is still treated as possibly missing so a partial answer
// renders as "Not reported" instead of breaking the page.

export type AgentApprovalState = 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED' | 'CONSUMED';
export type AgentApprovalDescriptor = {
  actionClass?: string | null;
  repository?: string | null;
  branch?: string | null;
  paths?: string[] | null;
  command?: string[] | null;
  package?: { ecosystem?: string; name?: string; registry?: string } | null;
  host?: string | null;
  platformEffects?: string[] | null;
  /** The agent's own free text; it is part of the digest but never verified. */
  reason?: string | null;
};
export type AgentApprovalGate = {
  decision?: string | null;
  reasonCode?: string | null;
  reasons?: Array<{ code?: string | null; source?: string | null; detail?: string | null }> | null;
  matchedRules?: string[] | null;
  advisor?: {
    required?: boolean | null;
    consulted?: boolean | null;
    effect?: string | null;
    decisionId?: string | null;
    risk?: number | null;
    confidence?: number | null;
    fallbackReason?: string | null;
  } | null;
};
export type AgentApproval = {
  approvalId: string;
  workflowId?: string | null;
  actionId?: string | null;
  step?: string | null;
  state: AgentApprovalState | string;
  descriptor?: AgentApprovalDescriptor | null;
  descriptorDigest?: string | null;
  gate?: AgentApprovalGate | null;
  generation?: number | null;
  diff?: { artifactId?: string | null; files?: number | null; additions?: number | null; deletions?: number | null } | null;
  expiresAt?: string | null;
  decidedAt?: string | null;
  decidedBy?: 'owner' | 'system' | string | null;
  consumedAt?: string | null;
  createdAt?: string | null;
};
export type AgentApprovals = { enabled: boolean; approvals: AgentApproval[] };

export const AGENT_APPROVAL_ID = /^apv_[a-f0-9]{32}$/u;
export const AGENT_WORKFLOW_ID = /^wfl_[a-f0-9]{32}$/u;
export const AGENT_APPROVAL_DIGEST = /^[a-f0-9]{64}$/u;
/** The longest path list a card prints before it says how many more there are. */
export const AGENT_APPROVAL_PATHS_SHOWN = 20;

export const AGENT_APPROVALS_DISABLED_COPY = 'A step that needs approval fails instead of waiting. Operators enable them with AGENT_APPROVALS_ENABLED=true on the runner.';

export const AGENT_APPROVAL_STEP_LABELS: Record<string, string> = {
  verify: 'Run the verify command', path_check: 'Commit the changed paths', commit: 'Commit the change',
  push: 'Push the branch', open_pr: 'Open the pull request', update_push: 'Update the pull request branch'
};
export const AGENT_APPROVAL_STATE_LABELS: Record<string, string> = {
  PENDING: 'Pending', APPROVED: 'Approved, resuming', DENIED: 'Denied', EXPIRED: 'Expired', CONSUMED: 'Approved and used'
};

export const agentApprovalStepLabel = (approval: AgentApproval): string => AGENT_APPROVAL_STEP_LABELS[approval.step ?? ''] ?? 'Coding step';

/**
 * Only an unexpired PENDING approval with a well-formed id and digest offers Approve and Deny and counts
 * toward the badge. One definition, shared with the badge count in `@/lib/approvals-summary`.
 */
export { agentApprovalIsActionable };

/** A PENDING approval that can no longer be decided reads "Expired"; an unknown state says so. */
export function agentApprovalStateLabel(approval: AgentApproval, now = Date.now()): string {
  if (approval.state === 'PENDING' && !agentApprovalIsActionable(approval, now)) return 'Expired';
  return AGENT_APPROVAL_STATE_LABELS[approval.state] ?? 'Unknown';
}

/**
 * An argv as the owner should read it: one token per word, and a token that is empty or holds
 * whitespace, quotes, a backslash or a comma is JSON-quoted, so `["a,b"]` and `["a", "b"]` never look
 * alike. Same rule as the classic `commandText`.
 */
export function agentCommandText(command: readonly unknown[] | unknown): string {
  const tokens = Array.isArray(command) ? command : [command];
  return tokens.map((token) => {
    const value = String(token ?? '');
    return value === '' || /[\s"'\\,]/u.test(value) ? JSON.stringify(value) : value;
  }).join(' ');
}

/** The gate's reasons, one line each; the top-level reason code when it listed none. */
export function agentGateReasons(gate: AgentApprovalGate | null | undefined): Array<{ code: string; detail: string | undefined }> {
  const reasons = Array.isArray(gate?.reasons) ? gate.reasons : [];
  if (reasons.length) return reasons.map((reason) => ({ code: String(reason?.code ?? 'unknown'), detail: reason?.detail ? String(reason.detail) : undefined }));
  return gate?.reasonCode ? [{ code: String(gate.reasonCode), detail: undefined }] : [];
}

/** What the advisor said, in the classic Dashboard's words; never a decision. */
export function agentAdvisorText(gate: AgentApprovalGate | null | undefined): string {
  const advisor = gate?.advisor;
  if (!advisor?.consulted) return advisor?.fallbackReason ? `Not consulted · fallback ${advisor.fallbackReason}` : 'Not consulted';
  const parts = [advisor.effect ?? 'No answer'];
  if (typeof advisor.risk === 'number') parts.push(`risk ${advisor.risk.toFixed(2)}`);
  if (typeof advisor.confidence === 'number') parts.push(`confidence ${advisor.confidence.toFixed(2)}`);
  if (advisor.fallbackReason) parts.push(`fallback ${advisor.fallbackReason}`);
  if (advisor.decisionId) parts.push(advisor.decisionId);
  return parts.join(' · ');
}

/** The snapshotted change; a diff the runner could not read is said plainly. */
export function agentDiffText(diff: AgentApproval['diff']): string {
  if (!diff || diff.files === null || diff.files === undefined) return 'The change could not be read when the run paused.';
  let text = `${diff.files} ${diff.files === 1 ? 'file' : 'files'}`;
  if (typeof diff.additions === 'number') text += `, +${diff.additions}`;
  if (typeof diff.deletions === 'number') text += ` −${diff.deletions}`;
  // The runner leaves line counts out when the diff was too large to read whole.
  if (typeof diff.additions !== 'number' || typeof diff.deletions !== 'number') text += ' (line counts not reported; the diff was cut short)';
  return text;
}

/**
 * The run detail lives at `/dashboard/automations/runs/:id`, the same path the runner's notifications
 * link to. It is a plain document link, not a client route: the React shell serves it once Automations
 * is ported, and until then the server's not-found page offers the classic Dashboard for that path.
 */
export function agentRunHref(workflowId: string | null | undefined): string | undefined {
  return workflowId && AGENT_WORKFLOW_ID.test(workflowId) ? `/dashboard/automations/runs/${encodeURIComponent(workflowId)}` : undefined;
}

/**
 * The owner-facing explanation of a refused decision, keyed by the BFF's error code
 * (`apps/api/src/dashboard-action-approvals-router.ts`). Undefined means "use the generic text".
 */
export function agentDecisionErrorText(code: string | undefined): string | undefined {
  switch (code) {
    case 'approval_stale': return 'The run changed since this request was shown, so the decision was refused. The list was refreshed; review the current request.';
    case 'approval_already_decided': return 'This request was already decided, possibly from another tab. The list was refreshed.';
    case 'approval_expired': return 'This request expired before the decision arrived, so the run failed. The list was refreshed.';
    case 'approval_not_found': return 'This request no longer exists. The list was refreshed.';
    case 'approval_forbidden': return 'This request belongs to another identity, so you cannot decide it.';
    case 'feature_disabled': return 'Agent action approvals were turned off on the runner, so no decision can be recorded.';
    default: return undefined;
  }
}

/** The runner's default page of the list; a full page may hide older decided requests. */
export const AGENT_APPROVALS_LIST_LIMIT = 50;

/** Reads the list body; anything that is not `{ enabled, approvals[] }` is treated as unreadable. */
export function agentApprovalsFrom(body: unknown): AgentApprovals | undefined {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  if (!data || typeof data !== 'object') return undefined;
  const { enabled, approvals } = data as { enabled?: unknown; approvals?: unknown };
  if (!Array.isArray(approvals)) return undefined;
  return {
    enabled: enabled === true,
    approvals: approvals.filter((item): item is AgentApproval => Boolean(item) && typeof item === 'object' && typeof (item as AgentApproval).approvalId === 'string')
  };
}

/** Bodies match the classic Dashboard: `{}` for grant decisions and plan rejection, `{ planDigest }` to approve a plan. */
export const approvalsApi = {
  decideGrant: (grant: PrivilegeGrant, decision: 'approve' | 'reject') =>
    apiClient.request(`/privilege-grants/${encodeURIComponent(grant.id)}/${decision}`, { method: 'POST', body: {} }),
  approvePlan: (plan: PackagePlan) =>
    apiClient.request(`/package-plans/${encodeURIComponent(plan.planId)}/approve`, { method: 'POST', body: { planDigest: plan.planDigest } }),
  rejectPlan: (plan: PackagePlan) =>
    apiClient.request(`/package-plans/${encodeURIComponent(plan.planId)}/reject`, { method: 'POST', body: {} }),
  /**
   * The exact BFF body `{ decision, expectedDigest }`: the digest is the one shown on the card, so a
   * decision can never cover an action the owner did not see. The runner alone decides whether it holds.
   */
  decideAgentApproval: (approval: AgentApproval, decision: 'approve' | 'deny') => {
    if (!AGENT_APPROVAL_ID.test(approval.approvalId) || !AGENT_APPROVAL_DIGEST.test(String(approval.descriptorDigest ?? ''))) {
      return Promise.reject(new Error('This request cannot be decided.'));
    }
    return apiClient.request(`/agent-approvals/${encodeURIComponent(approval.approvalId)}/decision`, {
      method: 'POST', body: { decision, expectedDigest: approval.descriptorDigest }
    });
  }
};

export const APPROVAL_READS = ['/approvals', '/privilege-grants', '/package-plans', '/agent-approvals'] as const;

/** Refetches every approvals read after a decision, wherever it was made (the Approvals page or the assistant pane). */
export function refreshApprovalReads(queryClient: QueryClient): Promise<unknown> {
  return Promise.all(APPROVAL_READS.map((path) => queryClient.invalidateQueries({ queryKey: bffPrefix(path) })));
}

// ---------------------------------------------------------------------------
// The unified approval feed (`/approvals`): one principal-scoped list over privilege grants, package
// plans, agent action approvals, and the link-only owner-activation and reauthorization items. The shape
// is `ApprovalItemSchema` (`packages/contracts/src/approvals-api.ts`), which the BFF parses strictly; an
// item carries ids, states, a digest and bounded server-written text, never a command, diff or token.

export const APPROVAL_FEED_KINDS = ['agent_action', 'privilege_grant', 'package_plan', 'activation', 'reauthorization'] as const;
export type ApprovalFeedKind = (typeof APPROVAL_FEED_KINDS)[number];
export type ApprovalFeedItem = {
  approvalId: string;
  kind: ApprovalFeedKind | string;
  state: string;
  title: string;
  summary?: string | null;
  subject?: { type?: string; id?: string } | null;
  workspaceId?: string | null;
  decidable?: boolean;
  digest?: string | null;
  dashboardUrl?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  decidedAt?: string | null;
  rememberable?: boolean;
  risk?: { level?: string; confidence?: number | null } | null;
};
export type ApprovalFeed = { items: ApprovalFeedItem[]; nextCursor: string | null };
export type ApprovalRememberPreview = {
  approvalId: string;
  scope: 'global' | 'project' | string;
  projectId: string | null;
  changes: Array<{ path: string; before?: string | null; after?: string | null }>;
  weakenings: string[];
  weakeningDigest: string;
  expectedVersion: number;
  scopeWarning: string;
};

/** Each kind's names: `group` heads a list grouped by kind, `item` names the kind on a single card. */
export const APPROVAL_FEED_KIND_NAMES: Record<ApprovalFeedKind, { group: string; item: string }> = {
  agent_action: { group: 'Agent actions', item: 'Agent action' },
  privilege_grant: { group: 'Privilege requests', item: 'Privilege request' },
  package_plan: { group: 'Package plans', item: 'Package plan' },
  activation: { group: 'Activation requests', item: 'Activation request' },
  reauthorization: { group: 'Reconnect requests', item: 'Reconnect request' }
};
export const approvalItemKindLabel = (item: ApprovalFeedItem): string => APPROVAL_FEED_KIND_NAMES[item.kind as ApprovalFeedKind]?.item ?? 'Other request';
export const APPROVAL_FEED_STATE_LABELS: Record<string, string> = {
  PENDING: 'Pending', APPROVED: 'Approved', DENIED: 'Denied', EXPIRED: 'Expired', CONSUMED: 'Approved and used', RESOLVED: 'Resolved'
};
/** Item ids by kind, the same prefixes the runner issues; anything else is never sent back to the BFF. */
export const APPROVAL_FEED_ITEM_ID = /^(?:apv|pvg|pkp|oar|rea)_[a-f0-9]{32}$/u;
/** The Dashboard pages an item may link to; the server picks one, and the page still checks it. */
export const APPROVAL_FEED_LINKS = ['/dashboard/approvals', '/dashboard/models', '/dashboard/automations', '/dashboard/integrations/github', '/dashboard/mcp-servers'] as const;
export const APPROVAL_FEED_LIST_LIMIT = 50;
/** The pending feed read; one cache entry shared by the Approvals page and the assistant pane. */
export const pendingApprovalFeedQuery = () => bffQuery<unknown>('/approvals', { state: 'PENDING' });

/** Reads the list body; anything that is not `{ items[] }` is treated as unreadable. */
export function approvalFeedFrom(body: unknown): ApprovalFeed | undefined {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  if (!data || typeof data !== 'object') return undefined;
  const { items, nextCursor } = data as { items?: unknown; nextCursor?: unknown };
  if (!Array.isArray(items)) return undefined;
  return {
    items: items.filter((item): item is ApprovalFeedItem => Boolean(item) && typeof item === 'object'
      && typeof (item as ApprovalFeedItem).approvalId === 'string' && typeof (item as ApprovalFeedItem).title === 'string'),
    nextCursor: typeof nextCursor === 'string' ? nextCursor : null
  };
}

function itemExpired(item: ApprovalFeedItem, now: number): boolean {
  if (!item.expiresAt) return false;
  const time = Date.parse(item.expiresAt);
  return Number.isFinite(time) && time <= now;
}

/** Only an unexpired PENDING, decidable item with a well-formed id and digest offers Approve and Deny. */
export function approvalItemIsDecidable(item: ApprovalFeedItem, now = Date.now()): boolean {
  return item.state === 'PENDING' && item.decidable === true && APPROVAL_FEED_ITEM_ID.test(item.approvalId)
    && AGENT_APPROVAL_DIGEST.test(String(item.digest ?? '')) && !itemExpired(item, now);
}

/** Approve & Remember is offered only on an item the runner marked rememberable and that can be decided now. */
export function approvalItemIsRememberable(item: ApprovalFeedItem, now = Date.now()): boolean {
  return item.rememberable === true && item.kind === 'agent_action' && approvalItemIsDecidable(item, now);
}

/** A pending item past its deadline reads "Expired"; an unknown state says so. */
export function approvalItemStateLabel(item: ApprovalFeedItem, now = Date.now()): string {
  if (item.state === 'PENDING' && itemExpired(item, now)) return 'Expired';
  return APPROVAL_FEED_STATE_LABELS[item.state] ?? 'Unknown';
}

/** The settings page a link-only item points at, or undefined when it names a page the Dashboard does not know. */
export function approvalItemHref(item: ApprovalFeedItem): string | undefined {
  const url = item.dashboardUrl ?? '';
  return (APPROVAL_FEED_LINKS as readonly string[]).includes(url) && url !== '/dashboard/approvals' ? url : undefined;
}

/** Pending items grouped by kind, in a fixed order, with empty groups left out. */
export function groupApprovalItems(items: readonly ApprovalFeedItem[]): Array<{ kind: string; label: string; items: ApprovalFeedItem[] }> {
  const known = APPROVAL_FEED_KINDS as readonly string[];
  const groups = APPROVAL_FEED_KINDS.map((kind) => ({ kind, label: APPROVAL_FEED_KIND_NAMES[kind].group, items: items.filter((item) => item.kind === kind) }));
  const other = items.filter((item) => !known.includes(item.kind));
  return [...groups, { kind: 'other', label: 'Other requests', items: other }].filter((group) => group.items.length > 0);
}

/** The owner-facing explanation of a refused feed decision, keyed by the BFF's error code. Undefined means "use the generic text". */
export function approvalFeedErrorText(code: string | undefined): string | undefined {
  switch (code) {
    case 'approval_stale': return 'The request changed since it was shown, so the decision was refused. The list was refreshed; review the current request.';
    case 'approval_already_decided': return 'This request was already decided, possibly from another tab. The list was refreshed.';
    case 'approval_expired': return 'This request expired before the decision arrived. The list was refreshed.';
    case 'approval_not_found': return 'This request no longer exists. The list was refreshed.';
    case 'approval_not_decidable': return 'This request is resolved from its settings page, not here.';
    case 'remember_not_allowed': return 'This request cannot become a policy rule. Approve it once instead.';
    case 'conflict': return 'The policy changed since the preview, so nothing was written and the request is still pending. Review the new preview.';
    case 'confirmation_required': return 'The weakenings changed since the preview, so nothing was written and the request is still pending. Review the new preview.';
    case 'feature_disabled': return 'This kind of approval was turned off on the runner, so no decision can be recorded.';
    default: return undefined;
  }
}

/**
 * The owner-only detail of an agent action approval (`GET /approvals/:id`): the redacted, bounded argv,
 * the paths, the payload hash the decision binds and line counts of an edit. The runner bounds every
 * list; the counts say how much was cut.
 */
export type ApprovalAgentDetail = {
  actionClass: string;
  repository: string;
  branch: string | null;
  command: string[];
  commandTokenCount: number;
  paths: string[];
  pathCount: number;
  payloadHash: string | null;
  diff: { files: number | null; additions: number | null; deletions: number | null } | null;
  /**
   * A review bundle's staged entries: path, whether the edit creates the file, its line counts and the
   * runner's bounded, redacted diff preview. Present only on a bundle approval while its entries are kept.
   */
  bundle?: { entryCount: number; entries: ApprovalBundleEntry[] };
};

export type ApprovalBundleEntry = {
  path: string; created: boolean; additions: number | null; deletions: number | null;
  /** Absent when the runner sent none (an older runner) or an unrecognized shape. */
  preview?: ApprovalDiffPreview;
};

/** Why a staged edit shows no diff; the runner's reasons, in words for the owner. */
export const APPROVAL_PREVIEW_WITHHELD_TEXT = {
  credential_path: 'Diff hidden: the path looks like a credential file.',
  credential_content: 'Diff hidden: the change contains a private key block.',
  binary: 'Diff hidden: binary content.',
  unavailable: 'Diff unavailable: the original file was too large to keep.',
  budget: 'Diff not shown: the preview limit for this bundle is used up.'
} as const;

export type ApprovalDiffPreview =
  | { state: 'shown'; text: string; truncated: boolean }
  | { state: 'withheld'; reason: keyof typeof APPROVAL_PREVIEW_WITHHELD_TEXT };

/** The contract's bound on one preview; a longer text is refused rather than rendered. */
const MAX_PREVIEW_CHARS = 4_000;

function previewFrom(value: unknown): ApprovalDiffPreview | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.state === 'shown' && typeof raw.text === 'string' && raw.text.length <= MAX_PREVIEW_CHARS) {
    return { state: 'shown', text: raw.text, truncated: raw.truncated === true };
  }
  if (raw.state === 'withheld' && typeof raw.reason === 'string' && Object.hasOwn(APPROVAL_PREVIEW_WITHHELD_TEXT, raw.reason)) {
    return { state: 'withheld', reason: raw.reason as keyof typeof APPROVAL_PREVIEW_WITHHELD_TEXT };
  }
  return undefined;
}

/** How one preview line reads: a hunk header, an added, a removed or a context line. */
export function approvalPreviewLineKind(line: string): 'hunk' | 'add' | 'remove' | 'context' {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'remove';
  return 'context';
}

const count = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const nullableCount = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null);

/** The detail of a `GET /approvals/:id` body; undefined when the item has none (every kind but agent actions). */
export function approvalAgentDetailFrom(body: unknown): ApprovalAgentDetail | undefined {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  const detail = data && typeof data === 'object' ? (data as { detail?: unknown }).detail : undefined;
  if (!detail || typeof detail !== 'object' || (detail as { kind?: unknown }).kind !== 'agent_action') return undefined;
  const raw = detail as Record<string, unknown>;
  const command = strings(raw.command);
  const paths = strings(raw.paths);
  const diff = raw.diff && typeof raw.diff === 'object' ? raw.diff as Record<string, unknown> : null;
  return {
    actionClass: String(raw.actionClass ?? ''),
    repository: String(raw.repository ?? ''),
    branch: typeof raw.branch === 'string' ? raw.branch : null,
    command, commandTokenCount: Math.max(count(raw.commandTokenCount, command.length), command.length),
    paths, pathCount: Math.max(count(raw.pathCount, paths.length), paths.length),
    payloadHash: typeof raw.payloadHash === 'string' && AGENT_APPROVAL_DIGEST.test(raw.payloadHash) ? raw.payloadHash : null,
    diff: diff ? { files: nullableCount(diff.files), additions: nullableCount(diff.additions), deletions: nullableCount(diff.deletions) } : null,
    ...bundleFrom(raw.bundle)
  };
}

function bundleFrom(value: unknown): Pick<ApprovalAgentDetail, 'bundle'> {
  if (!value || typeof value !== 'object') return {};
  const raw = value as { entryCount?: unknown; entries?: unknown };
  const entries: ApprovalBundleEntry[] = (Array.isArray(raw.entries) ? raw.entries : []).flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const fields = entry as Record<string, unknown>;
    if (typeof fields.path !== 'string') return [];
    const preview = previewFrom(fields.preview);
    return [{
      path: fields.path, created: fields.created === true, additions: nullableCount(fields.additions), deletions: nullableCount(fields.deletions),
      ...(preview ? { preview } : {})
    }];
  });
  return { bundle: { entryCount: Math.max(count(raw.entryCount, entries.length), entries.length), entries } };
}

/** One bundle entry's change in words: a new file, and its added and removed lines. */
export function approvalBundleEntryText(entry: ApprovalBundleEntry): string {
  const parts = [entry.created ? 'new file' : 'modified'];
  if (entry.additions !== null) parts.push(`+${entry.additions}`);
  if (entry.deletions !== null) parts.push(`−${entry.deletions}`);
  return parts.join(' ');
}

/** Line counts of a held edit in words; an overwrite reports the lines it writes, not those it replaces. */
export function approvalEditText(diff: ApprovalAgentDetail['diff']): string | undefined {
  if (!diff || diff.files === null) return undefined;
  let text = `${diff.files} ${diff.files === 1 ? 'file' : 'files'}`;
  if (diff.additions !== null) text += `, +${diff.additions} ${diff.additions === 1 ? 'line' : 'lines'}`;
  if (diff.deletions !== null) text += `, −${diff.deletions} ${diff.deletions === 1 ? 'line' : 'lines'}`;
  else if (diff.additions !== null) text += ' (lines replaced not known)';
  return text;
}

export const approvalFeedApi = {
  /**
   * The exact BFF body `{ decision, digest }`, plus the preview's `{ expectedVersion, weakeningDigest }`
   * for Approve & Remember. The browser never sends a policy patch: the runner recomputes the change.
   */
  decide: (item: ApprovalFeedItem, decision: 'approve' | 'deny', remember?: Pick<ApprovalRememberPreview, 'expectedVersion' | 'weakeningDigest'>) => {
    if (!APPROVAL_FEED_ITEM_ID.test(item.approvalId) || !AGENT_APPROVAL_DIGEST.test(String(item.digest ?? ''))) {
      return Promise.reject(new Error('This request cannot be decided.'));
    }
    return apiClient.request(`/approvals/${encodeURIComponent(item.approvalId)}/decision`, {
      method: 'POST',
      body: { decision, digest: item.digest, ...(remember ? { remember: { expectedVersion: remember.expectedVersion, weakeningDigest: remember.weakeningDigest } } : {}) }
    });
  },
  rememberPreview: async (item: ApprovalFeedItem): Promise<ApprovalRememberPreview> => {
    if (!APPROVAL_FEED_ITEM_ID.test(item.approvalId)) throw new Error('This request cannot be remembered.');
    const body = await apiClient.request(`/approvals/${encodeURIComponent(item.approvalId)}/remember-preview`, { method: 'POST', body: {} });
    const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
    const preview = data as Partial<ApprovalRememberPreview> | undefined;
    if (!preview || typeof preview.weakeningDigest !== 'string' || typeof preview.expectedVersion !== 'number' || !Array.isArray(preview.changes)) {
      throw new Error('The policy preview could not be read.');
    }
    return { approvalId: item.approvalId, scope: String(preview.scope ?? ''), projectId: preview.projectId ?? null, changes: preview.changes,
      weakenings: Array.isArray(preview.weakenings) ? preview.weakenings : [], weakeningDigest: preview.weakeningDigest,
      expectedVersion: preview.expectedVersion, scopeWarning: String(preview.scopeWarning ?? '') };
  }
};

export type AdvisoryRisk = { level: 'low' | 'medium' | 'high' | 'critical'; confidence: number | null };

const RISK_LEVELS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'critical']);

/**
 * The Decision Plane's advisory risk for an approval, as the scalar projection the feed carries (a level
 * and a confidence, never prompt or answer text). Undefined when the item has none or an unknown shape:
 * a missing assessment is shown as nothing, never as a default level.
 */
export function advisoryRiskOf(value: unknown): AdvisoryRisk | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { level?: unknown; confidence?: unknown };
  if (typeof raw.level !== 'string' || !RISK_LEVELS.has(raw.level)) return undefined;
  const confidence = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence) && raw.confidence >= 0 && raw.confidence <= 1
    ? raw.confidence : null;
  return { level: raw.level as AdvisoryRisk['level'], confidence };
}
