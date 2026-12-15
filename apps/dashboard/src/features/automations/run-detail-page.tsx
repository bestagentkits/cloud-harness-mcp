import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { SearchXIcon } from 'lucide-react';
import { useRef, useState } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { EmptyState } from '@/components/feedback/empty-state';
import { ErrorState } from '@/components/feedback/error-state';
import { PageSkeleton } from '@/components/feedback/page-skeleton';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { toast } from '@/components/ui/toast-store';
import { ApiError } from '@/lib/api-client';
import { bffPrefix } from '@/lib/bff-mutation';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { ResourceLink, WorkspaceLinks } from './automation-links';
import { AUTOMATION_READS, automationQueries, automationsApi, fetchWorkflowPage, workflowPath } from './automations-api';
import { links, resourceText, usageText, type WorkflowDetail, workflowIsTerminal, workflowStateLabel } from './automations-model';
import { AutomationsFrame } from './automations-shell';
import { CodingSection } from './coding-section';
import { PublishStateBadge, WorkflowStateBadge } from './runs-page';

/**
 * One run: facts, the correlated workspace, agent, trace and approval, a coding run's receipts
 * (newest first, one page at a time), the agent's answer as plain text, and the state timeline.
 * Receipts already shown stay above an older page; nothing here polls.
 */
export function AutomationRunDetailPage({ workflowId }: { workflowId: string }) {
  const queryClient = useQueryClient();
  const detail = useInfiniteQuery({
    queryKey: ['bff', workflowPath(workflowId), { pages: 'actions' }],
    queryFn: ({ pageParam, signal }) => fetchWorkflowPage(workflowId, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.actionsCursor ?? undefined
  });
  // The rule read only names the rule; its failure never hides the run.
  const rules = useQuery({ ...automationQueries.rules(), select: (body) => body.data.rules ?? [] });
  const [cancelling, setCancelling] = useState(false);
  const olderButton = useRef<HTMLButtonElement>(null);
  const codingHeading = useRef<HTMLHeadingElement>(null);

  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: bffPrefix(workflowPath(workflowId)) }),
    queryClient.invalidateQueries({ queryKey: bffPrefix(AUTOMATION_READS.workflows) })
  ]);

  async function loadOlder() {
    await detail.fetchNextPage();
    (olderButton.current ?? codingHeading.current)?.focus();
  }

  const first: WorkflowDetail | undefined = detail.data?.pages[0];
  const notFound = detail.error instanceof ApiError && detail.error.status === 404;
  let body;
  if (detail.isPending) body = <PageSkeleton label="Loading automation run" />;
  else if (notFound || (!first && !detail.isError)) {
    body = <EmptyState icon={SearchXIcon} title="Automation run not found." description="It may have been purged after the retention window or belong to another identity." action={<Button asChild size="sm" variant="outline"><Link to="/automations">All runs</Link></Button>} />;
  } else if (!first) body = <ErrorState error={detail.error} onRetry={() => detail.refetch()} />;
  else {
    const { workflow, result, transitions } = first;
    const actions = detail.data?.pages.flatMap((page) => page.actions) ?? [];
    const ruleName = rules.data?.find((rule) => rule.id === workflow.ruleId)?.name;
    const terminal = workflowIsTerminal(workflow.state);
    const traceAgentId = links.agentTraces(workflow.agentId);
    body = (
      <>
        {detail.isError ? <ErrorState error={detail.error} onRetry={() => detail.refetch()} /> : null}
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1">
            <h2 className="text-lg font-semibold"><ResourceLink workflow={workflow} /></h2>
            <p className="flex flex-wrap items-center gap-2"><WorkflowStateBadge state={workflow.state} /><CopyButton value={workflow.id} label="Copy run ID" /></p>
          </div>
          {terminal ? null : <Button variant="destructive" size="sm" aria-haspopup="dialog" onClick={() => setCancelling(true)}>Cancel run</Button>}
        </header>
        {workflow.state === 'WAITING_FOR_HUMAN' ? (
          <div role="status" className="rounded-lg border border-warning/60 bg-warning/10 p-3 text-sm" data-testid="automation-run-waiting">
            <p className="font-medium">Waiting for your decision.</p>
            <p className="text-muted-foreground">A step of this run needs approval before it continues. <Link className="underline" to="/approvals">Review it on the Approvals page</Link>.</p>
          </div>
        ) : null}
        <Section title="Run" testId="automation-run-facts">
          <DetailList items={[
            { label: 'Label', value: workflow.label, mono: true },
            { label: 'Event', value: workflow.eventType, mono: true },
            { label: 'Rule', value: <>{ruleName ?? workflow.ruleId} <span className="font-mono text-xs">(generation {workflow.ruleGeneration})</span></> },
            { label: 'Delivery', value: workflow.deliveryId, mono: true },
            { label: 'Workspace / agent', value: <WorkspaceLinks workflow={workflow} full /> },
            { label: 'Agent status', value: workflow.agentStatus ?? 'Not started', mono: true },
            { label: 'Trace', value: traceAgentId ? <Link className="underline" to="/traces" search={{ agentId: traceAgentId }}>View trace</Link> : 'Not started' },
            { label: 'Error', value: workflow.errorCode ?? 'None', mono: true },
            ...(workflow.approvalId ? [{ label: 'Approval', value: <span className="grid"><span className="font-mono text-xs break-all">{workflow.approvalId}</span><Link className="underline" to="/approvals">Approvals</Link></span> }] : []),
            { label: 'Publish', value: <PublishStateBadge state={workflow.publishState} /> },
            { label: 'Usage', value: usageText(workflow.usage) },
            { label: 'Created', value: formatTime(workflow.createdAt) },
            { label: 'Updated', value: formatTime(workflow.updatedAt) },
            { label: 'Finished', value: workflow.terminalAt ? formatTime(workflow.terminalAt) : 'Not finished' }
          ]} />
        </Section>
        {workflow.coding ? (
          <CodingSection
            coding={workflow.coding}
            actions={actions}
            headingRef={codingHeading}
            olderRef={olderButton}
            older={detail.hasNextPage ? { pending: detail.isFetchingNextPage, load: () => { void loadOlder(); } } : undefined}
          />
        ) : null}
        <Section title="Result" description="The agent's answer, shown as plain text exactly as recorded.">
          {typeof result === 'string' && result
            ? <pre className="max-h-[32rem] overflow-auto rounded-md border bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-words" data-testid="automation-run-result">{result}</pre>
            : <p className="text-sm text-muted-foreground">{terminal ? 'This run recorded no result.' : 'The result appears here when the agent finishes.'}</p>}
        </Section>
        <Section title="Transitions">
          {transitions.length ? (
            <ol className="grid gap-2">
              {transitions.map((step, index) => (
                <li key={`${step.at}-${index}`} className="grid gap-1 rounded-md border p-3">
                  <span className="flex flex-wrap items-center gap-2"><span className="font-mono text-xs">{formatTime(step.at)}</span><WorkflowStateBadge state={step.toState} /></span>
                  <p className="text-sm font-medium">{step.fromState ? `${workflowStateLabel(step.fromState)[0]} → ` : ''}{workflowStateLabel(step.toState)[0]}</p>
                  <p className="text-xs text-muted-foreground">{step.actor === 'owner' ? 'Owner' : 'System'}{step.code ? <> · <span className="font-mono break-all">{step.code}</span></> : null}</p>
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-muted-foreground">No transitions recorded.</p>}
        </Section>
        <ConfirmDialog
          open={cancelling}
          onOpenChange={setCancelling}
          title="Cancel this run?"
          description="The run stops and ends as cancelled. A cancelled run is not retried."
          target={`${resourceText(workflow)} · ${workflow.id}`}
          confirmLabel="Cancel run"
          pendingLabel="Cancelling…"
          onConfirm={async () => {
            await automationsApi.cancelWorkflow(workflow.id);
            toast({ title: 'Automation run cancelled.', variant: 'success' });
            await refresh();
          }}
          onError={(error) => { reportActionError('The run could not be cancelled', error); void refresh(); }}
        />
      </>
    );
  }
  return <AutomationsFrame section="runs" reads={[detail]} testId="automation-run-detail"><div className="grid gap-(--stack-gap)">{body}</div></AutomationsFrame>;
}
