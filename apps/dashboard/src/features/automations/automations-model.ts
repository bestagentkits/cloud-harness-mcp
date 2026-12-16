import { ForbiddenError, ServerError } from '@/lib/api-client';
import type { BadgeTone } from '../shared/status-badge';
import { DELIVERY_STATES, type DeliveryState, type PublishState, type WorkflowState } from './automations-search';

export { DELIVERY_STATES, type DeliveryState, METRICS_WINDOWS, PUBLISH_STATES, type PublishState, WORKFLOW_STATES, type WorkflowState } from './automations-search';

/*
 * Webhook automations. The shapes are the Dashboard BFF payloads owned by
 * `packages/contracts/src/automations-api.ts` (and `coding-actions.ts` for coding runs).
 * Repository, label, result, error and outcome strings come from a provider webhook or the
 * agent, so they are rendered as text only, and a provider URL becomes a link only when it
 * parses as https (`httpsHref`).
 */

export type AutomationProvider = 'github' | 'linear' | 'jira' | 'custom';

export type AutomationConnection = {
  id: string;
  provider: AutomationProvider;
  name: string;
  enabled: boolean;
  generation: number;
  webhookPath: string;
  secretRotatedAt: string;
  lastDeliveryAt: string | null;
  outboundConfigured?: boolean;
  secretSource?: 'generated' | 'supplied';
  config?: { baseUrl?: string };
  createdAt: string;
  updatedAt: string;
};

export type AutomationMatch = {
  provider?: AutomationProvider;
  repository?: string;
  events?: string[];
  label?: string;
  event?: string;
  teamKey?: string;
  projectKey?: string;
  trigger?: string;
  toState?: string;
  toStatus?: string;
  ignoreBots?: boolean;
  actorAllowlist?: string[];
};

export type AutomationCoding = { projectId: string; verifyCommand: string; baseBranch: string };

export type AutomationAction = {
  repository?: string;
  ref?: string;
  profileId: string;
  instructions: string;
  proxyOperations: string[];
  budget: { ttlSeconds: number; maxInputTokens: number; maxOutputTokens: number; maxCostMicros: number };
  publishComment: boolean;
  cooldownSeconds: number;
  maxConcurrent: number;
  coding?: AutomationCoding;
};

export type AutomationRule = {
  id: string;
  connectionId: string;
  name: string;
  enabled: boolean;
  generation: number;
  match: AutomationMatch;
  action: AutomationAction;
  createdAt: string;
  updatedAt: string;
};

export type CodingSummary = {
  projectId: string;
  phase: string;
  branch: string | null;
  commitSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  traceId: string | null;
};

export type AutomationWorkflow = {
  id: string;
  ruleId: string;
  ruleGeneration: number;
  connectionId: string;
  deliveryId: string;
  eventType: string;
  provider?: AutomationProvider;
  repository: string;
  resourceNumber: number | null;
  resourceRef?: string;
  resourceUrl: string;
  label: string;
  state: WorkflowState;
  workspaceId: string | null;
  agentId: string | null;
  agentStatus: string | null;
  errorCode: string | null;
  publishState: PublishState;
  usage: { inputTokens: number; outputTokens: number; costMicros: number } | null;
  coding?: CodingSummary | null;
  approvalId?: string | null;
  createdAt: string;
  updatedAt: string;
  terminalAt: string | null;
};

export type WorkflowTransition = { fromState: WorkflowState | null; toState: WorkflowState; actor: 'system' | 'owner'; code: string | null; at: string };

export type CodingReceipt = {
  actionId: string;
  origin: string;
  step: string;
  actionClass: string;
  repository: string;
  branch: string | null;
  paths: string[];
  command: string[] | null;
  decision: string;
  reasonCode: string;
  state: string;
  projectId: string | null;
  globalRevisionId: string | null;
  projectRevisionId: string | null;
  inputFingerprint: string | null;
  decisionId?: string | null;
  traceId: string | null;
  outcome: { exitCode?: number | null; commitSha?: string; branch?: string; prNumber?: number; prUrl?: string; artifactId?: string; approvalId?: string; errorCode?: string; packageCount?: number };
  createdAt: string;
};

export type WorkflowDetail = {
  workflow: AutomationWorkflow;
  result: string | null;
  transitions: WorkflowTransition[];
  actions: CodingReceipt[];
  actionsCursor: string | null;
};

export type AutomationDelivery = {
  id: string;
  connectionId: string;
  providerDeliveryId: string;
  providerEvent: string;
  eventType: string | null;
  provider?: AutomationProvider;
  repository: string | null;
  resourceNumber: number | null;
  resourceRef?: string | null;
  label: string | null;
  state: DeliveryState;
  outcome: string | null;
  workflowsCreated: number;
  replayable?: boolean;
  receivedAt: string;
};

export type DeliveryCounts = Record<DeliveryState, number>;
export type ConnectionHealth = {
  connectionId: string;
  lastDeliveryAt: string | null;
  lastQuarantine: { at: string; reason: string | null } | null;
  last24h: DeliveryCounts;
  last7d: DeliveryCounts;
};

export type MetricsEntry = {
  workflows: number; active: number; completed: number; failed: number; cancelled: number; expired: number;
  successRate: number | null; costMicros: number; inputTokens: number; outputTokens: number;
  latencyP50Ms: number | null; latencyP95Ms: number | null;
};
export type AutomationMetrics = {
  windowDays: number;
  since: string;
  providers: Array<MetricsEntry & { provider: AutomationProvider }>;
  rules: Array<MetricsEntry & { ruleId: string; name: string; provider: AutomationProvider; deleted: boolean }>;
};

export const AUTOMATION_SECTIONS = [
  { id: 'runs', label: 'Runs', to: '/automations' },
  { id: 'rules', label: 'Rules', to: '/automations/rules' },
  { id: 'connections', label: 'Connections', to: '/automations/connections' },
  { id: 'deliveries', label: 'Deliveries', to: '/automations/deliveries' },
  { id: 'metrics', label: 'Metrics', to: '/automations/metrics' }
] as const;
export type AutomationSection = (typeof AUTOMATION_SECTIONS)[number]['id'];

export const PROVIDERS: ReadonlyArray<readonly [AutomationProvider, string]> = [['github', 'GitHub'], ['linear', 'Linear'], ['jira', 'Jira'], ['custom', 'Custom webhook']];
export const PROVIDER_EVENT_TYPES: Record<AutomationProvider, readonly string[]> = {
  github: ['github.issue.label_added', 'github.pull_request.label_added'],
  linear: ['linear.issue.label_added', 'linear.issue.state_changed'],
  jira: ['jira.issue.label_added', 'jira.issue.status_changed'],
  custom: ['custom.event']
};
export const STATE_TRIGGERS: Partial<Record<AutomationProvider, readonly [string, string]>> = {
  linear: ['state_changed', 'Moved to a workflow state'],
  jira: ['status_changed', 'Moved to a status']
};
/** Mirrors `AUTOMATION_DEFAULT_PROXY_OPERATIONS`: the read-only operation set; the runner refuses anything else. */
export const PROXY_OPERATIONS = ['files_list', 'files_read', 'grep_search', 'symbols_search', 'symbols_references'] as const;
export const GITHUB_EVENTS: ReadonlyArray<readonly [string, string]> = [['issues', 'Issues'], ['pull_request', 'Pull requests']];
export const SENDER_TYPES = ['User', 'Bot', 'Organization'] as const;
export const RULE_DEFAULTS = { ttlSeconds: 900, maxInputTokens: 200_000, maxOutputTokens: 32_000, maxCostMicros: 2_000_000, cooldownSeconds: 300, maxConcurrent: 1 } as const;
export const AUTOMATIONS_DISABLED_COPY = 'Automations are disabled on this instance (set AUTOMATIONS_ENABLED=true on api and runner).';

export const ID_PATTERNS = {
  connectionId: /^whc_[a-f0-9]{32}$/,
  ruleId: /^arl_[a-f0-9]{32}$/,
  workflowId: /^wfl_[a-f0-9]{32}$/,
  deliveryId: /^dlv_[a-f0-9]{32}$/,
  approvalId: /^apv_[a-f0-9]{32}$/,
  traceId: /^trc_[a-z2-7]{26}$/,
  projectId: /^prj_[A-Za-z0-9_-]{20,80}$/,
  workspaceId: /^ws_[A-Za-z0-9_-]{20,80}$/,
  agentId: /^agent_[A-Za-z0-9_-]{20,80}$/,
  actionsCursor: /^[A-Za-z0-9_-]{1,64}$/
} as const;

const WORKFLOW_STATE_LABELS: Record<WorkflowState, readonly [string, BadgeTone]> = {
  QUEUED: ['Queued', 'neutral'], STARTING: ['Starting', 'info'], RUNNING: ['Running', 'info'],
  WAITING_FOR_HUMAN: ['Waiting for approval', 'warning'], COMPLETED: ['Completed', 'success'],
  FAILED: ['Failed', 'danger'], CANCELLED: ['Cancelled', 'neutral'], EXPIRED: ['Expired', 'warning']
};
const DELIVERY_STATE_LABELS: Record<DeliveryState, readonly [string, BadgeTone]> = {
  RECEIVED: ['Received', 'info'], PROCESSED: ['Processed', 'success'], IGNORED: ['Ignored', 'neutral'], QUARANTINED: ['Quarantined', 'danger']
};
const PUBLISH_STATE_LABELS: Record<PublishState, readonly [string, BadgeTone]> = {
  NONE: ['Not published', 'neutral'], PENDING: ['Publishing', 'warning'], DELIVERED: ['Comment posted', 'success'], FAILED: ['Publish failed', 'danger']
};
const TERMINAL = new Set<string>(['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED']);

const lookup = <K extends string>(table: Record<K, readonly [string, BadgeTone]>, value: string | null | undefined) =>
  (value && value in table ? table[value as K] : ['Unknown', 'neutral'] as const);

export const workflowStateLabel = (state: string | null | undefined) => lookup(WORKFLOW_STATE_LABELS, state);
export const deliveryStateLabel = (state: string | null | undefined) => lookup(DELIVERY_STATE_LABELS, state);
export const publishStateLabel = (state: string | null | undefined) => lookup(PUBLISH_STATE_LABELS, state);
export const workflowIsTerminal = (state: string | null | undefined) => TERMINAL.has(String(state));
export const providerLabel = (provider: string | null | undefined) => PROVIDERS.find(([id]) => id === provider)?.[1] ?? String(provider ?? 'Unknown');
/** A rule's provider: GitHub matches stored before the provider tag carry none. */
export const matchProvider = (match: AutomationMatch | undefined): AutomationProvider => (typeof match?.provider === 'string' ? match.provider : 'github');

/** A provider or PR URL becomes a link only when it is a well-formed https URL. */
export function httpsHref(value: unknown): string | undefined {
  try {
    const url = new URL(String(value ?? ''));
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch { return undefined; }
}

/** The payload URL a provider posts to: the Dashboard's origin plus the connection's relative path. */
export function webhookUrl(origin: string, webhookPath: string | undefined): string {
  const path = String(webhookPath ?? '');
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  try { return new URL(path, origin).toString(); } catch { return path; }
}

/**
 * The source a run or delivery is about: `owner/name#12` for GitHub, and the provider reference
 * with the checked-out repository (`ENG-12 · acme/widgets`) for the others.
 */
export function resourceText(item: { repository?: string | null; resourceRef?: string | null; resourceNumber?: number | null } | undefined): string {
  const repository = item?.repository || '';
  const ref = item?.resourceRef || (item?.resourceNumber ? `#${item.resourceNumber}` : '');
  if (!ref) return repository || 'Unknown resource';
  if (ref.startsWith('#')) return `${repository || 'Unknown repository'}${ref}`;
  return repository ? `${ref} · ${repository}` : ref;
}

/**
 * Which blocked state a read error puts the page in. The BFF answers 503 both when the feature
 * is switched off and when the runner is briefly unreachable; only the first is a configuration
 * the operator must change, so the two read differently. Undefined: an ordinary failure.
 */
export type BlockedState = 'disabled' | 'denied' | 'unavailable';
export function blockedState(error: unknown): BlockedState | undefined {
  if (error instanceof ForbiddenError) return 'denied';
  if (!(error instanceof ServerError) || error.status !== 503) return undefined;
  const message = error.message.toLowerCase();
  return message.startsWith('automations are disabled') || message.startsWith('automations are not available') ? 'disabled' : 'unavailable';
}

/** One line per receipt outcome: what the action produced, or why it stopped. */
export function receiptOutcomeText(outcome: CodingReceipt['outcome'] | undefined): string {
  if (!outcome || typeof outcome !== 'object') return '';
  const parts: string[] = [];
  if (outcome.exitCode !== undefined && outcome.exitCode !== null) parts.push(`exit ${outcome.exitCode}`);
  if (outcome.commitSha) parts.push(String(outcome.commitSha).slice(0, 12));
  if (outcome.prNumber) parts.push(`PR #${outcome.prNumber}`);
  if (outcome.artifactId) parts.push(String(outcome.artifactId));
  if (outcome.errorCode) parts.push(String(outcome.errorCode));
  return parts.join(' · ');
}

/** An unobserved figure reads "Not reported", never 0. */
export const countText = (value: number | null | undefined) => (Number.isFinite(value) ? String(value) : 'Not reported');
export const costText = (micros: number | null | undefined) => (Number.isFinite(micros) ? `$${(Number(micros) / 1_000_000).toFixed(4)}` : 'Not reported');
export function usageText(usage: AutomationWorkflow['usage']): string {
  if (!usage) return 'Not reported';
  return `${countText(usage.inputTokens)} in · ${countText(usage.outputTokens)} out · ${costText(usage.costMicros)}`;
}
export const rateText = (value: number | null | undefined) => (Number.isFinite(value) ? `${(Number(value) * 100).toFixed(1)}%` : 'No finished runs');
export function latencyText(value: number | null | undefined): string {
  if (!Number.isFinite(value)) return '—';
  const ms = Number(value);
  return ms < 1_000 ? `${ms} ms` : ms < 120_000 ? `${(ms / 1_000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
}
export function deliveryCountsText(counts: DeliveryCounts | undefined): string {
  if (!counts) return 'Not reported';
  return DELIVERY_STATES.map((state) => `${countText(counts[state] ?? 0)} ${deliveryStateLabel(state)[0].toLowerCase()}`).join(' · ');
}

/** One rule's trigger in plain words, for every provider's match shape. */
export function matchSummary(rule: Pick<AutomationRule, 'match' | 'action'>): { primary: string; secondary: string } {
  const match = rule.match ?? {};
  const provider = matchProvider(match);
  const actors = Array.isArray(match.actorAllowlist) ? match.actorAllowlist.length : 0;
  const filters = `${match.ignoreBots === false ? ' · bots allowed' : ''}${actors ? ` · ${actors} allowed actors` : ''}`;
  const labelText = match.label ? `label ${match.label}` : '';
  if (provider === 'github') {
    const events = (match.events ?? []).map((event) => GITHUB_EVENTS.find(([id]) => id === event)?.[1] ?? event).join(', ');
    return { primary: match.repository ?? '', secondary: `${events} · ${labelText}${filters}` };
  }
  const checkout = rule.action?.repository ? ` · checks out ${rule.action.repository}` : '';
  if (provider === 'custom') return { primary: match.event ?? '', secondary: `Custom event${labelText ? ` · ${labelText}` : ''}${checkout}` };
  const scope = provider === 'jira' ? match.projectKey : match.teamKey;
  const target = provider === 'jira' ? match.toStatus : match.toState;
  const trigger = match.trigger === 'label_added' ? labelText : `moved to ${target ?? 'any state'}`;
  return { primary: `${providerLabel(provider)} ${scope ?? 'any team'}`, secondary: `${trigger}${filters}${checkout}` };
}

/**
 * Ids of correlated records, for router links. Each is returned only when it matches its own
 * pattern, so a provider-supplied value can never become a link. Run, deliveries, workspace,
 * agent, project, approvals and traces pages are all React routes.
 */
export const links = {
  run: (id: string) => (ID_PATTERNS.workflowId.test(id) ? id : undefined),
  connection: (id: string) => (ID_PATTERNS.connectionId.test(id) ? id : undefined),
  workspace: (id: string | null | undefined) => (id && ID_PATTERNS.workspaceId.test(id) ? id : undefined),
  agent: (id: string | null | undefined) => (id && ID_PATTERNS.agentId.test(id) ? id : undefined),
  project: (id: string | null | undefined) => (id && ID_PATTERNS.projectId.test(id) ? id : undefined),
  /** A trace id, for `/traces/$traceId`. */
  trace: (traceId: string | null | undefined) => (traceId && ID_PATTERNS.traceId.test(traceId) ? traceId : undefined),
  /** An agent id, for the traces list filtered by that agent (`/traces?agentId=`). */
  agentTraces: (agentId: string | null | undefined) => (agentId && ID_PATTERNS.agentId.test(agentId) ? agentId : undefined)
};
