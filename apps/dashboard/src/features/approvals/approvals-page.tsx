import { type UseQueryResult, useQuery, useQueryClient } from '@tanstack/react-query';
import { BotIcon, PackageIcon, ShieldCheckIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { ErrorState } from '@/components/feedback/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/components/ui/toast-store';
import { ApiError } from '@/lib/api-client';
import { bffPrefix } from '@/lib/bff-mutation';
import { bffQuery } from '@/lib/bff-query';
import { Callout } from '../shared/callout';
import { usePageData } from '../shared/feature-read';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { ApprovalInbox } from './approval-inbox';
import { type BadgeTone, StatusBadge } from '../shared/status-badge';
import {
  AGENT_APPROVAL_PATHS_SHOWN, AGENT_APPROVALS_DISABLED_COPY, AGENT_APPROVALS_LIST_LIMIT, type AgentApproval, agentAdvisorText, agentApprovalIsActionable, agentApprovalsFrom,
  agentApprovalStateLabel, agentApprovalStepLabel, agentCommandText, agentDecisionErrorText, agentDiffText, agentGateReasons, agentRunHref,
  APPROVAL_READS, approvalsApi, ECOSYSTEM_LABELS, formatPackageBytes, grantIsActionable, grantStatusLabel, type PackagePlan,
  type PackagePlans, planCanWithdraw, planIsActionable, planRisks, planStatusLabel, type PrivilegeGrant, runtimeText, shortDigest
} from './approvals-model';

const GRANT_TONES: Record<string, BadgeTone> = { Pending: 'warning', Approved: 'success', Rejected: 'danger', Used: 'neutral', Expired: 'neutral' };
const PLAN_TONES: Record<string, BadgeTone> = { Pending: 'warning', 'Approved, awaiting apply': 'info', Rejected: 'danger', Expired: 'neutral', Applied: 'success' };
const AGENT_TONES: Record<string, BadgeTone> = { Pending: 'warning', 'Approved, resuming': 'info', Denied: 'danger', Expired: 'neutral', 'Approved and used': 'success' };
const NOT_REPORTED = 'Not reported';

type Decision =
  | { kind: 'grant'; decision: 'approve' | 'reject'; grant: PrivilegeGrant }
  | { kind: 'plan'; decision: 'approve' | 'reject'; plan: PackagePlan }
  | { kind: 'agent'; decision: 'approve' | 'deny'; approval: AgentApproval };

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </div>
  );
}

function Card({ children, testId, ...data }: { children: ReactNode; testId: string } & Record<`data-${string}`, string>) {
  return <li className="grid gap-3 rounded-lg border bg-card p-4" data-testid={testId} {...data}>{children}</li>;
}

function GrantCard({ grant, onDecide }: { grant: PrivilegeGrant; onDecide: (decision: Decision) => void }) {
  const label = grantStatusLabel(grant);
  return (
    <Card testId="grant-card" data-grant-id={grant.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-1 min-w-0">
          <h3 className="font-mono text-sm font-semibold break-all">{grant.command}</h3>
          <p className="text-xs text-muted-foreground">Workspace <code className="font-mono">{grant.workspaceId}</code></p>
        </div>
        <StatusBadge tone={GRANT_TONES[label] ?? 'neutral'}>{label}</StatusBadge>
      </div>
      <dl className="grid gap-3 sm:grid-cols-2">
        <Fact label="Requested">{formatTime(grant.createdAt, NOT_REPORTED)}</Fact>
        <Fact label="Expires">{formatTime(grant.expiresAt, NOT_REPORTED)}</Fact>
        <Fact label="Working directory">{grant.cwd ? <code className="font-mono text-xs">{grant.cwd}</code> : NOT_REPORTED}</Fact>
        <Fact label="Command digest"><Digest value={grant.commandSha256} label="Command digest" /></Fact>
      </dl>
      {grantIsActionable(grant) ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" aria-haspopup="dialog" onClick={() => onDecide({ kind: 'grant', decision: 'approve', grant })}>Approve</Button>
          <Button size="sm" variant="outline" className="text-destructive" aria-haspopup="dialog" onClick={() => onDecide({ kind: 'grant', decision: 'reject', grant })}>Reject</Button>
        </div>
      ) : null}
    </Card>
  );
}

function Digest({ value, label }: { value: string | null | undefined; label: string }) {
  if (!value) return <>{NOT_REPORTED}</>;
  return (
    <code className="font-mono text-xs break-all" tabIndex={0} title={`${label}: ${value}`} aria-label={`${label}: ${value}`} data-testid="digest">
      {shortDigest(value)}
    </code>
  );
}

function PlanCard({ plan, onDecide }: { plan: PackagePlan; onDecide: (decision: Decision) => void }) {
  const label = planStatusLabel(plan);
  const risks = planRisks(plan);
  const ref = `${plan.name}@${plan.version}`;
  const affected = Array.isArray(plan.affectedWorkspaces) ? plan.affectedWorkspaces.length : 0;
  return (
    <Card testId="plan-card" data-plan-id={plan.planId} data-plan-digest={plan.planDigest}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-1 min-w-0">
          <h3 className="text-sm font-semibold break-all">{plan.name}<span className="font-normal text-muted-foreground">@{plan.version}</span></h3>
          <p className="text-xs text-muted-foreground">
            {ECOSYSTEM_LABELS[plan.ecosystem ?? ''] ?? plan.ecosystem ?? ''}{' · '}
            {plan.scope === 'workspace' ? <>Workspace <code className="font-mono">{plan.workspaceId ?? 'not reported'}</code></> : 'Owner (every workspace)'}
          </p>
        </div>
        <StatusBadge tone={PLAN_TONES[label] ?? 'neutral'}>{label}</StatusBadge>
      </div>
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span>{plan.currentRelease ? <>Current <strong>{plan.currentRelease.version ?? 'unknown'}</strong></> : 'New install'}</span>
        <span aria-hidden="true">→</span>
        <span>Planned <strong>{plan.version}</strong></span>
      </p>
      {risks.length > 0 ? (
        <ul className="grid gap-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm list-disc ps-8" aria-label={`Risks for ${plan.name}`} data-testid="package-risks">
          {risks.map((risk) => <li key={risk}>{risk}</li>)}
        </ul>
      ) : null}
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Fact label="Plan digest"><Digest value={plan.planDigest} label="Plan digest" /></Fact>
        <Fact label="Requested"><code className="font-mono text-xs break-all">{plan.requestedSpec ?? plan.version}</code></Fact>
        <Fact label="Source"><code className="font-mono text-xs break-all">{plan.source?.resolved ?? plan.source?.registry ?? NOT_REPORTED}</code></Fact>
        <Fact label="Integrity">{plan.integrity ? <Digest value={plan.integrity} label="Integrity" /> : 'Not reported by the registry'}</Fact>
        <Fact label="Dependencies">{plan.dependencyCount ?? NOT_REPORTED}</Fact>
        <Fact label="Estimated size">{formatPackageBytes(plan.sizeEstimateBytes)}</Fact>
        <Fact label="Binaries"><span className="font-mono text-xs">{plan.binaries?.length ? plan.binaries.join(', ') : 'None'}</span></Fact>
        <Fact label="Lifecycle scripts">{plan.lifecycleScripts ? 'Allowed' : 'Not run'}</Fact>
        <Fact label="Affected">{`${affected} ${affected === 1 ? 'workspace' : 'workspaces'}`}</Fact>
        <Fact label="Runtime">{runtimeText(plan.runtime)}</Fact>
        <Fact label="Created">{formatTime(plan.createdAt, NOT_REPORTED)}</Fact>
        <Fact label="Expires">{formatTime(plan.expiresAt, NOT_REPORTED)}</Fact>
        {plan.decidedBy ? <Fact label="Decided by">{plan.decidedBy === 'policy' ? 'Policy (approval not required)' : 'Dashboard'}</Fact> : null}
      </dl>
      {planIsActionable(plan) ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" aria-haspopup="dialog" aria-label={`Approve ${ref}`} onClick={() => onDecide({ kind: 'plan', decision: 'approve', plan })}>Approve</Button>
          <Button size="sm" variant="outline" className="text-destructive" aria-haspopup="dialog" aria-label={`Reject ${ref}`} onClick={() => onDecide({ kind: 'plan', decision: 'reject', plan })}>Reject</Button>
        </div>
      ) : planCanWithdraw(plan) ? (
        <div><Button size="sm" variant="outline" className="text-destructive" aria-haspopup="dialog" onClick={() => onDecide({ kind: 'plan', decision: 'reject', plan })}>Withdraw approval</Button></div>
      ) : null}
    </Card>
  );
}

function PackagePlansSection({ plans, onDecide }: { plans: PackagePlans | undefined; onDecide: (decision: Decision) => void }) {
  if (!plans) return null;
  if (!plans.enabled) {
    return <Section title="Package plans" testId="package-plans"><Callout title="Managed packages are off.">Operators enable them with PACKAGES_ENABLED=true.</Callout></Section>;
  }
  const note = plans.approvalMode === 'not_required'
    ? <Callout title="Approval not required.">PACKAGES_APPROVAL_MODE=none, so plans are approved by policy and listed here for the record.</Callout>
    : plans.approvalMode === 'unavailable'
      ? <Callout tone="warning" title="Approval unavailable.">This runner cannot record Dashboard approvals, so applies are refused until PACKAGES_APPROVAL_MODE=none.</Callout>
      : <Callout title="Package plans.">Approving lets an agent apply exactly the plan whose digest is shown. A changed plan is refused. Both decisions are audited.</Callout>;
  return (
    <Section title="Package plans" testId="package-plans">
      {note}
      {plans.plans.length === 0
        ? <EmptyState icon={PackageIcon} title="No package plans are waiting." description="An agent creates a plan with packages_plan. It appears here until it is decided, applied, or expires." />
        : <ul className="grid gap-3">{plans.plans.map((plan) => <PlanCard key={plan.planId} plan={plan} onDecide={onDecide} />)}</ul>}
    </Section>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return <code className="font-mono text-xs break-all">{children}</code>;
}

/**
 * Every field of the descriptor the digest covers, in the card and again in the confirmation, so a
 * decision never covers a field the owner was not shown. Absent optional fields are left out; the
 * platform effects are always listed, "None" included.
 */
function DescriptorFacts({ descriptor }: { descriptor: AgentApproval['descriptor'] }) {
  const value = descriptor ?? {};
  const paths = Array.isArray(value.paths) ? value.paths : [];
  const effects = Array.isArray(value.platformEffects) ? value.platformEffects : [];
  return (
    <>
      <Fact label="Action class"><Mono>{value.actionClass || NOT_REPORTED}</Mono></Fact>
      <Fact label="Repository"><Mono>{value.repository || NOT_REPORTED}</Mono></Fact>
      {value.branch ? <Fact label="Branch"><Mono>{value.branch}</Mono></Fact> : null}
      {Array.isArray(value.command) && value.command.length > 0 ? <Fact label="Command"><Mono>{agentCommandText(value.command)}</Mono></Fact> : null}
      {paths.length > 0 ? (
        <Fact label="Paths">
          <Mono>{paths.slice(0, AGENT_APPROVAL_PATHS_SHOWN).join(', ')}</Mono>
          {paths.length > AGENT_APPROVAL_PATHS_SHOWN ? <> and {paths.length - AGENT_APPROVAL_PATHS_SHOWN} more</> : null}
        </Fact>
      ) : null}
      {value.package ? <Fact label="Package"><Mono>{`${value.package.ecosystem ?? '?'}:${value.package.name ?? '?'} from ${value.package.registry ?? '?'}`}</Mono></Fact> : null}
      {value.host ? <Fact label="Host"><Mono>{value.host}</Mono></Fact> : null}
      <Fact label="Platform effects"><Mono>{effects.length ? effects.join(', ') : 'None'}</Mono></Fact>
      {value.reason ? <Fact label="Agent's stated reason (unverified)">{value.reason}</Fact> : null}
    </>
  );
}

function AgentApprovalCard({ approval, enabled, onDecide }: { approval: AgentApproval; enabled: boolean; onDecide: (decision: Decision) => void }) {
  const label = agentApprovalStateLabel(approval);
  const step = agentApprovalStepLabel(approval);
  const reasons = agentGateReasons(approval.gate);
  const runHref = agentRunHref(approval.workflowId);
  return (
    <Card testId="agent-approval-card" data-approval-id={approval.approvalId}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-1 min-w-0">
          <h3 className="text-sm font-semibold">{step}</h3>
          <p className="text-xs text-muted-foreground">
            Run{' '}
            {runHref
              ? <a className="font-mono underline underline-offset-2" href={runHref}>{approval.workflowId}</a>
              : <code className="font-mono">{approval.workflowId || NOT_REPORTED}</code>}
          </p>
        </div>
        <StatusBadge tone={AGENT_TONES[label] ?? 'neutral'}>{label}</StatusBadge>
      </div>
      <dl className="grid gap-3 sm:grid-cols-2">
        <DescriptorFacts descriptor={approval.descriptor} />
        <Fact label="Why it waits">
          {reasons.length
            ? <ul className="grid gap-0.5">{reasons.map((reason, index) => <li key={`${reason.code}-${index}`}><Mono>{reason.code}</Mono>{reason.detail ? `: ${reason.detail}` : null}</li>)}</ul>
            : NOT_REPORTED}
        </Fact>
        <Fact label="Advisor">{agentAdvisorText(approval.gate)}</Fact>
        <Fact label="Change">
          {agentDiffText(approval.diff)}
          {approval.diff?.artifactId ? <> · diff artifact <Mono>{approval.diff.artifactId}</Mono></> : null}
        </Fact>
        <Fact label="Requested">{formatTime(approval.createdAt, NOT_REPORTED)}</Fact>
        <Fact label="Expires">{formatTime(approval.expiresAt, NOT_REPORTED)}</Fact>
        {approval.decidedAt
          ? <Fact label="Decided">{formatTime(approval.decidedAt, NOT_REPORTED)} by {approval.decidedBy === 'owner' ? 'you' : approval.decidedBy === 'system' ? 'the system' : 'an unreported actor'}</Fact>
          : null}
        {approval.consumedAt ? <Fact label="Used">{formatTime(approval.consumedAt, NOT_REPORTED)}</Fact> : null}
        <Fact label="Action digest"><Digest value={approval.descriptorDigest} label="Action digest" /></Fact>
      </dl>
      {/* While approvals are off the runner refuses every decision, so none is offered. */}
      {enabled && agentApprovalIsActionable(approval) ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" aria-haspopup="dialog" aria-label={`Approve: ${step}`} onClick={() => onDecide({ kind: 'agent', decision: 'approve', approval })}>Approve</Button>
          <Button size="sm" variant="outline" className="text-destructive" aria-haspopup="dialog" aria-label={`Deny: ${step}`} onClick={() => onDecide({ kind: 'agent', decision: 'deny', approval })}>Deny</Button>
        </div>
      ) : null}
    </Card>
  );
}

/**
 * Policy-held coding steps. Disabled (`enabled: false`), unreadable (a failed or malformed read) and
 * empty are three different states, so the page never says "nothing is waiting" when it could not ask.
 */
function AgentActionsSection({ query, onDecide }: {
  query: UseQueryResult<unknown>;
  onDecide: (decision: Decision) => void;
}) {
  const list = query.data === undefined ? undefined : agentApprovalsFrom(query.data);
  let body: ReactNode;
  if (query.isPending) {
    body = <div role="status" aria-label="Loading agent actions"><Skeleton className="h-24 w-full" /></div>;
  } else if (list === undefined) {
    body = (
      <div className="grid gap-2" data-testid="agent-approvals-unavailable">
        <p className="text-sm">Agent action approvals could not be loaded, so held runs may be waiting.</p>
        <ErrorState error={query.error ?? new Error('unreadable')} onRetry={() => query.refetch()} />
      </div>
    );
  } else {
    body = (
      <>
        {list.enabled ? null : <Callout title="Agent action approvals are off." testId="agent-approvals-disabled">{AGENT_APPROVALS_DISABLED_COPY}</Callout>}
        {query.isError ? <ErrorState error={query.error} onRetry={() => query.refetch()} /> : null}
        {list.approvals.length === 0
          ? <EmptyState icon={BotIcon} title="No agent actions are waiting." description="A coding run whose policy requires approval for a step pauses here until you approve or deny it. Decided and expired requests stay listed, without actions." />
          : <ul className="grid gap-3">{list.approvals.map((approval) => <AgentApprovalCard key={approval.approvalId} approval={approval} enabled={list.enabled} onDecide={onDecide} />)}</ul>}
        {list.approvals.length >= AGENT_APPROVALS_LIST_LIMIT
          ? <p className="text-xs text-muted-foreground">Showing the {AGENT_APPROVALS_LIST_LIMIT} most relevant requests; pending ones are listed first, older decided ones may be left out.</p>
          : null}
      </>
    );
  }
  return (
    <Section title="Agent actions" testId="agent-approvals" description="Coding steps the execution policy held for your decision. Approving lets exactly the action shown run once; the policy is checked again when it runs.">
      <div aria-busy={query.isFetching || undefined} className="grid gap-3">{body}</div>
    </Section>
  );
}

function confirmCopy(decision: Decision) {
  if (decision.kind === 'agent') {
    const step = agentApprovalStepLabel(decision.approval);
    const target = `Action digest ${decision.approval.descriptorDigest ?? ''}`;
    const details = (
      <dl className="grid max-h-64 gap-2 overflow-y-auto rounded-md border p-2" data-testid="agent-decision-descriptor">
        <DescriptorFacts descriptor={decision.approval.descriptor} />
      </dl>
    );
    return decision.decision === 'approve'
      ? { title: `Approve: ${step}?`, description: 'The coding run resumes and performs exactly this action once. The policy is checked again when it runs, so a deny added since still wins. The decision is audited.', confirmLabel: 'Approve', pendingLabel: 'Approving…', destructive: false, target, details, success: `Approved: ${step}.`, failure: `${step} could not be approved` }
      : { title: `Deny: ${step}?`, description: 'The coding run fails and the action is not performed; the diff stays available. The decision is audited.', confirmLabel: 'Deny', pendingLabel: 'Denying…', destructive: true, target, details, success: `Denied: ${step}.`, failure: `${step} could not be denied` };
  }
  if (decision.kind === 'grant') {
    return decision.decision === 'approve'
      ? { title: 'Approve this privilege request?', description: 'The command may then run in that workspace under your identity. The decision is audited.', confirmLabel: 'Approve', pendingLabel: 'Approving…', destructive: false, target: decision.grant.command, success: 'Privilege request approved.', failure: 'The privilege request could not be approved' }
      : { title: 'Reject this privilege request?', description: 'The request is discarded and the command stays blocked. The decision is audited.', confirmLabel: 'Reject', pendingLabel: 'Rejecting…', destructive: true, target: decision.grant.command, success: 'Privilege request rejected.', failure: 'The privilege request could not be rejected' };
  }
  const ref = `${decision.plan.name}@${decision.plan.version}`;
  return decision.decision === 'approve'
    ? { title: `Approve the plan for ${ref}?`, description: 'An agent may then apply exactly this plan. The runner refuses the approval if the plan digest no longer matches. The decision is audited.', confirmLabel: 'Approve plan', pendingLabel: 'Approving…', destructive: false, target: `Plan digest ${decision.plan.planDigest}`, success: `Plan for ${ref} approved.`, failure: `The plan for ${ref} could not be approved` }
    : { title: `Reject the plan for ${ref}?`, description: 'The plan can no longer be applied; an agent must create a new plan. The decision is audited.', confirmLabel: 'Reject plan', pendingLabel: 'Rejecting…', destructive: true, target: `Plan digest ${decision.plan.planDigest}`, success: `Plan for ${ref} rejected.`, failure: `The plan for ${ref} could not be rejected` };
}

export function ApprovalsPage() {
  const queryClient = useQueryClient();
  const grants = usePageData<{ grants: PrivilegeGrant[] }>('approvals');
  // A package-plan read failure must not hide the grants, matching the classic page.
  // The badge and Activity summary cache this key as the `{ data }` envelope (`bffQuery`), so the
  // page reads the same shape and unwraps it with `select` instead of caching a second shape.
  const plans = useQuery({ ...bffQuery<PackagePlans>('/package-plans'), select: (body) => body.data, retry: false });
  // Same key as the approvals badge and Activity summary (`approvalsQueries`), so one request serves all.
  const agentApprovals = useQuery({ ...bffQuery<unknown>('/agent-approvals'), retry: false });
  // The unified feed: every pending request, of every kind, with its digest and Approve & Remember.
  const feed = useQuery({ ...bffQuery<unknown>('/approvals', { state: 'PENDING' }), retry: false });
  const [pending, setPending] = useState<Decision | undefined>();
  const copy = pending ? confirmCopy(pending) : undefined;
  const refresh = () => Promise.all(APPROVAL_READS.map((path) => queryClient.invalidateQueries({ queryKey: bffPrefix(path) })));
  return (
    <div className="grid gap-(--stack-gap)" data-testid="approvals-page">
      <ApprovalInbox query={feed} onDecided={refresh} />
      <AgentActionsSection query={agentApprovals} onDecide={setPending} />
      <Callout title="Privilege grants.">Approving lets one command run in a workspace under your identity. Both decisions are audited.</Callout>
      <AsyncStatus query={grants} label="approvals">
        {({ grants: list }) => (
          <Section title="Privilege requests" testId="privilege-requests">
            {list.length === 0
              ? <EmptyState icon={ShieldCheckIcon} title="No approvals are waiting." description="Privilege requests appear here while they are pending. Decided and expired requests stay listed briefly, without actions." />
              : <ul className="grid gap-3">{list.map((grant) => <GrantCard key={grant.id} grant={grant} onDecide={setPending} />)}</ul>}
          </Section>
        )}
      </AsyncStatus>
      <PackagePlansSection plans={plans.data} onDecide={setPending} />
      <ConfirmDialog
        open={pending !== undefined}
        onOpenChange={(open) => { if (!open) setPending(undefined); }}
        title={copy?.title ?? ''}
        description={copy?.description ?? ''}
        target={copy?.target ?? ''}
        details={copy && 'details' in copy ? copy.details : undefined}
        confirmLabel={copy?.confirmLabel ?? ''}
        pendingLabel={copy?.pendingLabel ?? 'Working…'}
        destructive={copy?.destructive ?? true}
        onConfirm={async () => {
          if (!pending || !copy) return;
          if (pending.kind === 'agent') await approvalsApi.decideAgentApproval(pending.approval, pending.decision);
          else if (pending.kind === 'grant') await approvalsApi.decideGrant(pending.grant, pending.decision);
          else if (pending.decision === 'approve') await approvalsApi.approvePlan(pending.plan);
          else await approvalsApi.rejectPlan(pending.plan);
          toast({ title: copy.success, variant: 'success' });
          await refresh();
        }}
        onError={(error) => {
          // A stale, already-decided or expired request is refreshed so the card shows what the runner holds now.
          const agentText = pending?.kind === 'agent' && error instanceof ApiError ? agentDecisionErrorText(error.code) : undefined;
          if (copy && agentText) toast({ title: copy.failure, description: agentText, variant: 'destructive' });
          else if (copy) reportActionError(copy.failure, error);
          void refresh();
        }}
      />
    </div>
  );
}
