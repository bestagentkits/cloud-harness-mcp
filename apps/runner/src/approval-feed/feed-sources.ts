import type { DatabaseSync } from 'node:sqlite';
import {
  APPROVAL_DETAIL_LIMITS,
  APPROVAL_LIMITS,
  type AgentApprovalState,
  type ApprovalAgentActionDetail,
  type ApprovalDecision,
  type ApprovalItem,
  type ApprovalItemState,
  type ApprovalKind,
  type PackagePlanStatus
} from '@cloud-harness/contracts';
import type { AgentApprovalRecord } from '../agent-governance/approval-store.js';
import { redactTraceText } from '../agent-trace-recorder.js';
import type { PackagePlanRecord } from '../package-store.js';
import type { PrivilegeGrantRecord, PrivilegeGrantStatus } from '../state-store.js';
import {
  ACTIVATION_DASHBOARD_PATHS,
  ActivationRequestStore,
  type ActivationRequestRecord,
  type ActivationSubjectState,
  type ActivationSubjectType
} from './activation-requests.js';
import { reauthorizationItemId } from './reauthorization.js';

/**
 * The adapters of the approval feed, one per source. Each one reads only the given principal's rows and
 * projects them into an `ApprovalItem` with server-written text: a privilege item names its workspace and a
 * short prefix of the command's SHA-256, never the command; an agent item names the action class and how
 * many paths it touches, never the paths, the diff or the command. Only the owner's `get` of one agent item
 * adds a bounded, redacted detail (`agentActionDetail`); lists, decisions and events never carry it.
 */

export class ApprovalFeedError extends Error {
  constructor(readonly code: 'APPROVAL_NOT_FOUND' | 'APPROVAL_EXPIRED' | 'APPROVAL_STALE' | 'APPROVAL_ALREADY_DECIDED'
    | 'APPROVAL_NOT_DECIDABLE' | 'REMEMBER_NOT_ALLOWED' | 'CONFLICT' | 'CONFIRMATION_REQUIRED' | 'FEATURE_DISABLED' | 'UNAVAILABLE', message: string) {
    super(message);
  }
}

export type FeedSource = {
  kind: ApprovalKind;
  /** The principal's newest items of this source, open ones first; at most the feed's page bound. */
  list(principalId: string, now: number): ApprovalItem[];
  /** One item of the principal, or null when the id does not exist or belongs to another principal. */
  get(principalId: string, id: string, now: number): ApprovalItem | null;
  /** The owner-only detail of one item, read by `approval_feed_get`; absent for kinds that have none. */
  detail?(principalId: string, id: string): ApprovalAgentActionDetail | null;
  /** The source's own compare-and-set decision; absent for link-only kinds. */
  decide?(principalId: string, id: string, decision: ApprovalDecision, digest: string, now: number): ApprovalItem;
};

const iso = (value: number) => new Date(value).toISOString();
const bounded = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);
const LIST_BOUND = APPROVAL_LIMITS.maxListLimit;

type ItemFields = Omit<ApprovalItem, 'title' | 'summary'> & { title: string; summary: string };
function item(fields: ItemFields): ApprovalItem {
  return { ...fields, title: bounded(fields.title, APPROVAL_LIMITS.maxTitleChars), summary: bounded(fields.summary, APPROVAL_LIMITS.maxSummaryChars) };
}

// ---------------------------------------------------------------------------
// Privilege grants

export type PrivilegeGrantPort = {
  list(principalId: string, limit: number): PrivilegeGrantRecord[];
  get(grantId: string): PrivilegeGrantRecord | undefined;
  /** The existing audited decision; false when the grant is no longer PENDING (or expired). */
  approve(principalId: string, grantId: string): boolean;
  reject(principalId: string, grantId: string): boolean;
};

const PRIVILEGE_STATES: Record<PrivilegeGrantStatus, ApprovalItemState> = {
  PENDING: 'PENDING', APPROVED: 'APPROVED', REJECTED: 'DENIED', CONSUMED: 'CONSUMED', EXPIRED: 'EXPIRED'
};

function privilegeItem(grant: PrivilegeGrantRecord, now: number): ApprovalItem {
  const status = (grant.status === 'PENDING' || grant.status === 'APPROVED') && grant.expiresAt <= now ? 'EXPIRED' : grant.status;
  return item({
    approvalId: grant.id, kind: 'privilege_grant', state: PRIVILEGE_STATES[status],
    title: 'Privileged command',
    summary: `A command asked to run with elevated privileges in its workspace. Command SHA-256 ${grant.commandSha256.slice(0, 12)}; review the full command on the approvals page.`,
    subject: { type: 'workspace', id: grant.workspaceId }, workspaceId: grant.workspaceId,
    decidable: status === 'PENDING', digest: grant.commandSha256, dashboardUrl: '/dashboard/approvals',
    createdAt: iso(grant.createdAt), expiresAt: iso(grant.expiresAt), decidedAt: null, rememberable: false, risk: null
  });
}

export function privilegeGrantSource(port: PrivilegeGrantPort): FeedSource {
  const owned = (principalId: string, id: string) => {
    const grant = port.get(id);
    return grant && grant.ownerId === principalId ? grant : undefined;
  };
  return {
    kind: 'privilege_grant',
    list: (principalId, now) => port.list(principalId, LIST_BOUND).map((grant) => privilegeItem(grant, now)),
    get: (principalId, id, now) => {
      const grant = owned(principalId, id);
      return grant ? privilegeItem(grant, now) : null;
    },
    decide: (principalId, id, decision, digest, now) => {
      const grant = owned(principalId, id);
      if (!grant) throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
      // The grant is bound to the command it was requested for; the decision must name the same command.
      if (grant.commandSha256 !== digest) throw new ApprovalFeedError('APPROVAL_STALE', 'the command changed since it was shown');
      const current = privilegeItem(grant, now);
      if (current.state === 'EXPIRED') throw new ApprovalFeedError('APPROVAL_EXPIRED', 'the approval expired');
      if (current.state !== 'PENDING') throw new ApprovalFeedError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
      const moved = decision === 'approve' ? port.approve(principalId, id) : port.reject(principalId, id);
      const after = owned(principalId, id);
      if (!moved) {
        if (after && privilegeItem(after, now).state === 'EXPIRED') throw new ApprovalFeedError('APPROVAL_EXPIRED', 'the approval expired');
        throw new ApprovalFeedError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
      }
      return { ...privilegeItem(after ?? grant, now), decidedAt: iso(now) };
    }
  };
}

// ---------------------------------------------------------------------------
// Package plans

export type PackagePlanPort = {
  enabled(): boolean;
  list(principalId: string, limit: number): PackagePlanRecord[];
  get(principalId: string, planId: string): PackagePlanRecord | undefined;
  /** The existing digest-bound, audited decisions; they throw the package store's typed errors. */
  approve(principalId: string, planId: string, digest: string): PackagePlanRecord;
  reject(principalId: string, planId: string): PackagePlanRecord;
};

const PACKAGE_STATES: Record<PackagePlanStatus, ApprovalItemState> = {
  PENDING_APPROVAL: 'PENDING', APPROVED: 'APPROVED', REJECTED: 'DENIED', EXPIRED: 'EXPIRED', CONSUMED: 'CONSUMED'
};

function packageItem(plan: PackagePlanRecord, now: number): ApprovalItem {
  const open = plan.status === 'PENDING_APPROVAL' || plan.status === 'APPROVED';
  const state = open && plan.expiresAt <= now ? 'EXPIRED' : PACKAGE_STATES[plan.status];
  return item({
    approvalId: plan.id, kind: 'package_plan', state,
    title: `Install ${plan.ecosystem} package ${plan.packageName}@${plan.version}`,
    summary: `A package plan for ${plan.packageName}@${plan.version} (${plan.scope === 'workspace' ? 'one workspace' : 'every workspace'}) waits for review.`,
    subject: plan.workspaceId ? { type: 'workspace', id: plan.workspaceId } : { type: 'workspace', id: 'global' },
    workspaceId: plan.workspaceId,
    decidable: state === 'PENDING', digest: plan.digest, dashboardUrl: '/dashboard/approvals',
    createdAt: iso(plan.createdAt), expiresAt: iso(plan.expiresAt),
    decidedAt: plan.decidedAt === null ? null : iso(plan.decidedAt), rememberable: false, risk: null
  });
}

function packageFailure(error: unknown): never {
  const code = (error as { code?: unknown })?.code;
  if (code === 'NOT_FOUND') throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
  if (code === 'EXPIRED') throw new ApprovalFeedError('APPROVAL_EXPIRED', 'the approval expired');
  if (code === 'STALE_GENERATION') throw new ApprovalFeedError('APPROVAL_STALE', 'the package plan changed since it was shown');
  if (code === 'CONFLICT') throw new ApprovalFeedError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
  throw error;
}

export function packagePlanSource(port: PackagePlanPort): FeedSource {
  return {
    kind: 'package_plan',
    list: (principalId, now) => (port.enabled() ? port.list(principalId, LIST_BOUND).map((plan) => packageItem(plan, now)) : []),
    get: (principalId, id, now) => {
      const plan = port.enabled() ? port.get(principalId, id) : undefined;
      return plan ? packageItem(plan, now) : null;
    },
    decide: (principalId, id, decision, digest, now) => {
      if (!port.enabled()) throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
      const plan = port.get(principalId, id);
      if (!plan) throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
      if (plan.digest !== digest) throw new ApprovalFeedError('APPROVAL_STALE', 'the package plan changed since it was shown');
      const current = packageItem(plan, now);
      if (current.state === 'EXPIRED') throw new ApprovalFeedError('APPROVAL_EXPIRED', 'the approval expired');
      if (current.state !== 'PENDING') throw new ApprovalFeedError('APPROVAL_ALREADY_DECIDED', 'the approval was already decided');
      try {
        return packageItem(decision === 'approve' ? port.approve(principalId, id, digest) : port.reject(principalId, id), now);
      } catch (error) {
        packageFailure(error);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Agent action approvals

export type AgentActionPort = {
  list(principalId: string, limit: number): AgentApprovalRecord[];
  get(approvalId: string): AgentApprovalRecord | undefined;
  /** The approval service's single-use decision; throws its typed errors. */
  decide(principalId: string, approvalId: string, decision: ApprovalDecision, digest: string): AgentApprovalRecord;
  /** Whether Approve & Remember can cover this approval. */
  rememberable(record: AgentApprovalRecord): boolean;
  /** The staged entries of a review bundle approval, while they are kept; undefined for any other approval. */
  bundle?: ((record: AgentApprovalRecord) => ApprovalAgentActionDetail['bundle']) | undefined;
};

const isBundle = (record: AgentApprovalRecord): boolean => record.stepKey.startsWith('bundle:');

const AGENT_STATES: Record<AgentApprovalState, ApprovalItemState> = {
  PENDING: 'PENDING', APPROVED: 'APPROVED', DENIED: 'DENIED', EXPIRED: 'EXPIRED', CONSUMED: 'CONSUMED'
};

/** The advisor's [0, 1] risk score as the coarse level the inbox shows; null when the advisor did not answer. */
export function riskOf(gate: AgentApprovalRecord['gate']): ApprovalItem['risk'] {
  const risk = gate.advisor.risk;
  if (typeof risk !== 'number' || !Number.isFinite(risk) || risk < 0 || risk > 1) return null;
  const level = risk < 0.25 ? 'low' : risk < 0.5 ? 'medium' : risk < 0.75 ? 'high' : 'critical';
  const confidence = gate.advisor.confidence;
  return { level, confidence: typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? confidence : null };
}

function agentItem(record: AgentApprovalRecord, port: AgentActionPort, now: number): ApprovalItem {
  const state = record.state === 'PENDING' && record.expiresAt <= now ? 'EXPIRED' : AGENT_STATES[record.state];
  const paths = record.descriptor.paths?.length ?? 0;
  const subject = record.workflowId
    ? { type: 'workflow' as const, id: record.workflowId }
    : { type: 'agent' as const, id: record.agentId ?? record.agentRootId ?? 'unknown' };
  const bundle = isBundle(record);
  const counts = record.diff.additions === null ? '' : ` (+${record.diff.additions}${record.diff.deletions === null ? '' : ` -${record.diff.deletions}`})`;
  return item({
    approvalId: record.approvalId, kind: 'agent_action', state,
    title: bundle
      ? `Review bundle: ${paths} deferred edit${paths === 1 ? '' : 's'}${counts}`
      : `Agent action: ${record.descriptor.actionClass}${record.step ? ` (${record.step})` : ''}`,
    summary: bundle
      ? `A coding agent finished and staged ${paths} held edit${paths === 1 ? '' : 's'} outside the checkout in ${record.descriptor.repository}. `
        + `Approve applies exactly these bytes once, after the gate re-checks each; deny discards them. Gate reason: ${record.gate.reasonCode}.`
      : `${record.workflowId ? 'An automation workflow' : 'A coding agent'} waits for approval of a ${record.descriptor.actionClass} action`
        + `${paths > 0 ? ` touching ${paths} path${paths === 1 ? '' : 's'}` : ''} in ${record.descriptor.repository}. Gate reason: ${record.gate.reasonCode}.`,
    subject, workspaceId: record.workspaceId,
    decidable: state === 'PENDING', digest: record.descriptorDigest, dashboardUrl: '/dashboard/approvals',
    createdAt: iso(record.createdAt), expiresAt: iso(record.expiresAt),
    decidedAt: record.decidedAt === null ? null : iso(record.decidedAt),
    rememberable: state === 'PENDING' && !bundle && port.rememberable(record),
    risk: riskOf(record.gate)
  });
}

const REDACTED = '[REDACTED]';
/** A flag whose next argv token is a credential (`--token abc`, `-H "Authorization: …"` is caught by the text patterns). */
const SECRET_FLAG = /^-{1,2}[A-Za-z0-9_-]{0,64}(?:key|token|secret|password|passwd|credential|auth)[A-Za-z0-9_-]{0,64}$/iu;
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@]{1,512}@/giu;
// Flags whose value is a credential although their name does not say so: `curl -u user:pass`, `mysql -pSECRET`.
const CREDENTIAL_VALUE_FLAG = /^(?:-u|-p|--user|--pass|--password|--proxy-user)$/u;
const ATTACHED_CREDENTIAL = /^(-p|-u|--user=|--pass=|--password=|--proxy-user=)(.+)$/u;
// Authorization schemes other than the Bearer and Basic ones the trace redactor already covers, e.g. GitHub's `token`.
const AUTH_SCHEME = /\b(token|digest|bearer|basic|negotiate)(\s{1,8})[A-Za-z0-9._~+/=-]{6,}/giu;

/**
 * The argv an owner sees for a held call: a token after a credential flag (named so, or a value flag such as
 * `-u`/`-p`) is dropped, an attached `-pSECRET` value, URL user info, authorization schemes and other
 * credential-shaped text are redacted, and each token and the list are cut to the detail bounds.
 */
export function redactArgv(argv: readonly string[]): string[] {
  const shown: string[] = [];
  for (let index = 0; index < argv.length && shown.length < APPROVAL_DETAIL_LIMITS.maxCommandTokens; index += 1) {
    const token = argv[index]!;
    const previous = index > 0 ? argv[index - 1]!.slice(0, 130) : '';
    const afterSecretFlag = index > 0 && (SECRET_FLAG.test(previous) || CREDENTIAL_VALUE_FLAG.test(previous));
    const attached = ATTACHED_CREDENTIAL.exec(token);
    const redacted = afterSecretFlag
      ? REDACTED
      : attached
        ? `${attached[1]}${REDACTED}`
        : redactTraceText(token.replace(URL_USERINFO, `$1${REDACTED}@`).replace(AUTH_SCHEME, `$1$2${REDACTED}`));
    shown.push(bounded(redacted, APPROVAL_DETAIL_LIMITS.maxTokenChars));
  }
  return shown;
}

/** The owner-only detail of an agent approval; bounded and redacted, never content. */
export function agentActionDetail(record: AgentApprovalRecord, bundle?: ApprovalAgentActionDetail['bundle']): ApprovalAgentActionDetail {
  const descriptor = record.descriptor;
  const command = descriptor.command ?? [];
  const paths = descriptor.paths ?? [];
  const diff = record.diff;
  const hasDiff = diff.files !== null || diff.additions !== null || diff.deletions !== null;
  return {
    kind: 'agent_action',
    actionClass: descriptor.actionClass,
    repository: bounded(descriptor.repository, 200),
    branch: descriptor.branch === undefined ? null : bounded(redactTraceText(descriptor.branch), 255),
    command: redactArgv(command),
    commandTokenCount: command.length,
    paths: paths.slice(0, APPROVAL_DETAIL_LIMITS.maxPaths).map((path) => bounded(redactTraceText(path), APPROVAL_DETAIL_LIMITS.maxPathChars)),
    pathCount: paths.length,
    payloadHash: record.subjectKind === 'agent' && record.contentDigest !== null && /^[a-f0-9]{64}$/u.test(record.contentDigest) ? record.contentDigest : null,
    diff: hasDiff ? { files: diff.files, additions: diff.additions, deletions: diff.deletions } : null,
    ...(bundle ? {
      bundle: {
        entryCount: bundle.entryCount,
        entries: bundle.entries.slice(0, APPROVAL_DETAIL_LIMITS.maxPaths)
          .map((entry) => ({ ...entry, path: bounded(redactTraceText(entry.path), APPROVAL_DETAIL_LIMITS.maxPathChars) }))
      }
    } : {})
  };
}

export function agentActionSource(port: AgentActionPort): FeedSource {
  const owned = (principalId: string, id: string) => {
    const record = port.get(id);
    return record && record.principalId === principalId ? record : undefined;
  };
  return {
    kind: 'agent_action',
    list: (principalId, now) => port.list(principalId, LIST_BOUND).map((record) => agentItem(record, port, now)),
    get: (principalId, id, now) => {
      const record = owned(principalId, id);
      return record ? agentItem(record, port, now) : null;
    },
    detail: (principalId, id) => {
      const record = owned(principalId, id);
      return record ? agentActionDetail(record, isBundle(record) ? port.bundle?.(record) : undefined) : null;
    },
    decide: (principalId, id, decision, digest, now) => {
      if (!owned(principalId, id)) throw new ApprovalFeedError('APPROVAL_NOT_FOUND', 'approval not found');
      return agentItem(port.decide(principalId, id, decision, digest), port, now);
    }
  };
}

// ---------------------------------------------------------------------------
// Owner activation requests (link-only)

export type ActivationSubjectPort = (principalId: string, type: ActivationSubjectType, id: string) => ActivationSubjectState;

const ACTIVATION_LABELS = { model_profile: 'model profile', automation_rule: 'automation rule', task_recipe: 'task recipe' } as const;

export function activationSource(database: DatabaseSync, subjectState: ActivationSubjectPort): FeedSource {
  const store = new ActivationRequestStore(database);
  const project = (record: ActivationRequestRecord, now: number): ApprovalItem => {
    let resolvedAt = record.resolvedAt;
    if (resolvedAt === null && subjectState(record.principalId, record.subjectType, record.subjectId) !== 'disabled') {
      store.resolve(record.requestId, now);
      resolvedAt = now;
    }
    const label = ACTIVATION_LABELS[record.subjectType];
    return item({
      approvalId: record.requestId, kind: 'activation', state: resolvedAt === null ? 'PENDING' : 'RESOLVED',
      title: `Enable ${label} ${record.subjectName}`,
      summary: `An MCP client saved the ${label} "${record.subjectName}" disabled. Review and enable it on its settings page; it stays inactive until you do.`,
      subject: { type: record.subjectType, id: record.subjectId }, workspaceId: null,
      decidable: false, digest: null, dashboardUrl: ACTIVATION_DASHBOARD_PATHS[record.subjectType],
      createdAt: iso(record.createdAt), expiresAt: null, decidedAt: resolvedAt === null ? null : iso(resolvedAt), rememberable: false, risk: null
    });
  };
  return {
    kind: 'activation',
    list: (principalId, now) => store.list(principalId, LIST_BOUND).map((record) => project(record, now)),
    get: (principalId, id, now) => {
      const record = store.get(id);
      return record && record.principalId === principalId ? project(record, now) : null;
    }
  };
}

// ---------------------------------------------------------------------------
// Broken authorizations (link-only)

type OAuthRow = { server_id: string; state: 'reauthorization_required' | 'error'; updated_at: number };
type GitHubRow = { status: 'revoked'; updated_at: number };

function tableExists(database: DatabaseSync, name: string): boolean {
  return database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * Reads the MCP gateway OAuth grants and the GitHub user authorization that need the owner to reconnect.
 * These are not approvals: an item is open while its connection is broken and disappears when it is
 * reconnected or removed. Only ids, states and times are read; tokens are never selected.
 */
export function reauthorizationSource(database: DatabaseSync): FeedSource {
  const items = (principalId: string): ApprovalItem[] => {
    const result: ApprovalItem[] = [];
    if (tableExists(database, 'mcp_oauth_grants')) {
      const rows = database.prepare(`SELECT server_id, state, updated_at FROM mcp_oauth_grants
        WHERE principal_id = ? AND state IN ('reauthorization_required', 'error') ORDER BY updated_at DESC LIMIT ?`).all(principalId, LIST_BOUND) as OAuthRow[];
      for (const row of rows) {
        result.push(item({
          approvalId: reauthorizationItemId(principalId, { type: 'mcp', serverId: row.server_id }), kind: 'reauthorization', state: 'PENDING',
          title: `Reconnect MCP server ${row.server_id}`,
          summary: row.state === 'error'
            ? 'The MCP server authorization failed. Reconnect it on the MCP servers page.'
            : 'The MCP server needs you to authorize it again. Reconnect it on the MCP servers page.',
          subject: { type: 'mcp_connection', id: row.server_id }, workspaceId: null, decidable: false, digest: null,
          dashboardUrl: '/dashboard/mcp-servers', createdAt: iso(row.updated_at), expiresAt: null, decidedAt: null, rememberable: false, risk: null
        }));
      }
    }
    if (tableExists(database, 'github_user_authorizations')) {
      const row = database.prepare("SELECT status, updated_at FROM github_user_authorizations WHERE principal_id = ? AND status = 'revoked'")
        .get(principalId) as GitHubRow | undefined;
      if (row) {
        result.push(item({
          approvalId: reauthorizationItemId(principalId, { type: 'github_user' }), kind: 'reauthorization', state: 'PENDING',
          title: 'Reconnect your GitHub account',
          summary: 'GitHub refused to renew your user authorization. Reconnect it on the GitHub integration page.',
          subject: { type: 'github_user', id: 'github' }, workspaceId: null, decidable: false, digest: null,
          dashboardUrl: '/dashboard/integrations/github', createdAt: iso(row.updated_at), expiresAt: null, decidedAt: null, rememberable: false, risk: null
        }));
      }
    }
    return result;
  };
  return {
    kind: 'reauthorization',
    list: (principalId) => items(principalId),
    get: (principalId, id) => items(principalId).find((entry) => entry.approvalId === id) ?? null
  };
}
