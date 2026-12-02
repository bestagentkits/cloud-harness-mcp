import { type QueryClient, useQuery } from '@tanstack/react-query';
import { bffQuery } from './bff-query';
import { pageReadQuery } from './page-read';

/**
 * Pending approvals, as the legacy badge counts them (`pendingApprovals` in
 * `apps/api/dashboard/dashboard.js`): only an unexpired PENDING grant, PENDING_APPROVAL
 * package plan or PENDING agent action approval can still be decided.
 */
export type PrivilegeGrant = { id?: string; status?: string; expiresAt?: string };
export type PackagePlan = { planId?: string; status?: string; expiresAt?: string };
export type AgentApproval = { approvalId?: string; state?: string; descriptorDigest?: string | null; expiresAt?: string | null };

function unexpired(expiresAt: unknown, now: number): boolean {
  const at = Date.parse(String(expiresAt ?? ''));
  return Number.isNaN(at) || at > now;
}

export function grantIsActionable(grant: PrivilegeGrant | undefined, now = Date.now()): boolean {
  return String(grant?.status ?? '').toUpperCase() === 'PENDING' && unexpired(grant?.expiresAt, now);
}

export function planIsActionable(plan: PackagePlan | undefined, now = Date.now()): boolean {
  return String(plan?.status ?? '') === 'PENDING_APPROVAL' && unexpired(plan?.expiresAt, now);
}

/** The classic `agentApprovalIsActionable`, plus the id and digest a decision needs. */
export function agentApprovalIsActionable(approval: AgentApproval | undefined, now = Date.now()): boolean {
  return String(approval?.state ?? '') === 'PENDING'
    && /^apv_[a-f0-9]{32}$/u.test(String(approval?.approvalId ?? ''))
    && /^[a-f0-9]{64}$/u.test(String(approval?.descriptorDigest ?? ''))
    && unexpired(approval?.expiresAt, now);
}

function listOf<T>(body: unknown, key: string): T[] {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  const list = data && typeof data === 'object' ? (data as Record<string, unknown>)[key] : undefined;
  return Array.isArray(list) ? list.filter((item): item is T => Boolean(item) && typeof item === 'object') : [];
}

export function pendingGrantCount(body: unknown, now = Date.now()): number {
  return listOf<PrivilegeGrant>(body, 'grants').filter((grant) => grantIsActionable(grant, now)).length;
}

export function pendingPlanCount(body: unknown, now = Date.now()): number {
  return listOf<PackagePlan>(body, 'plans').filter((plan) => planIsActionable(plan, now)).length;
}

/**
 * Undefined when the body has no approvals list, so the count reads as unchecked rather than zero.
 * While approvals are off on the runner (`enabled: false`) no request can be decided, so none counts.
 */
export function pendingAgentApprovalCount(body: unknown, now = Date.now()): number | undefined {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  if (!data || typeof data !== 'object' || !Array.isArray((data as { approvals?: unknown }).approvals)) return undefined;
  if ((data as { enabled?: unknown }).enabled !== true) return 0;
  return listOf<AgentApproval>(body, 'approvals').filter((approval) => agentApprovalIsActionable(approval, now)).length;
}

/** The three reads behind every approvals count: the same keys the Approvals page reads, so its decisions refresh them. */
export function approvalsQueries() {
  return { grants: pageReadQuery('approvals', {}), plans: bffQuery<unknown>('/package-plans'), agentApprovals: bffQuery<unknown>('/agent-approvals') } as const;
}

/**
 * Call after any approval decision (P4a's Approvals page, or anything else that changes a
 * grant or plan): refetches the summary on Activity and the sidebar badge, and the Approvals
 * registry read, all of which share these keys.
 */
export function invalidateApprovals(queryClient: QueryClient): Promise<void> {
  const { grants, plans, agentApprovals } = approvalsQueries();
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: grants.queryKey }),
    queryClient.invalidateQueries({ queryKey: plans.queryKey }),
    queryClient.invalidateQueries({ queryKey: agentApprovals.queryKey })
  ]).then(() => undefined);
}

export type ApprovalsSummary = {
  loading: boolean;
  fetching: boolean;
  grantCount: number | undefined;
  planCount: number | undefined;
  agentCount: number | undefined;
  /** Pending grants, plans and agent actions that could be read; a lower bound when `partial`. */
  total: number;
  /** At least one of the three reads failed, so "nothing is waiting" cannot be claimed. */
  partial: boolean;
  /** Either read has answered (data or an error); false while nothing has been asked yet. */
  settled: boolean;
};

/**
 * The pending-approvals count, the React form of the legacy `refreshApprovalsBadge`. With
 * `enabled` false it only observes the cache (no request), which is how the sidebar keeps
 * the last count on pages that the legacy badge did not refresh on.
 */
export function useApprovalsSummary({ enabled = true }: { enabled?: boolean } = {}): ApprovalsSummary {
  const { grants: grantsQuery, plans: plansQuery, agentApprovals: agentQuery } = approvalsQueries();
  const grants = useQuery({ ...grantsQuery, enabled: enabled && grantsQuery.enabled !== false, refetchOnWindowFocus: true });
  const plans = useQuery({ ...plansQuery, enabled, refetchOnWindowFocus: true });
  // `retry: false` like the Approvals page's own read of this key, so an older runner without the
  // feature answers once instead of being retried on every page.
  const agent = useQuery({ ...agentQuery, enabled, refetchOnWindowFocus: true, retry: false });
  const grantCount = grants.data === undefined ? undefined : pendingGrantCount(grants.data);
  const planCount = plans.data === undefined ? undefined : pendingPlanCount(plans.data);
  const agentCount = agent.data === undefined ? undefined : pendingAgentApprovalCount(agent.data);
  const queries = [grants, plans, agent];
  return {
    loading: enabled && queries.some((query) => query.isPending),
    fetching: queries.some((query) => query.isFetching),
    grantCount,
    planCount,
    agentCount,
    total: (grantCount ?? 0) + (planCount ?? 0) + (agentCount ?? 0),
    partial: queries.some((query) => query.isError) || grantCount === undefined || planCount === undefined || agentCount === undefined,
    settled: queries.some((query) => query.data !== undefined || query.isError)
  };
}
