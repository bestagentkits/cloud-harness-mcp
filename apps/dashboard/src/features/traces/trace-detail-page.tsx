import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { DownloadIcon, PowerOffIcon, SearchXIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { DetailList } from '@/components/data/detail-list';
import { Section } from '@/components/data/section';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { POLL_INTERVALS } from '@/lib/query-client';
import { isTracesDisabledError, setTracesDisabled } from '@/lib/traces-status';
import {
  isRunningTrace, TRACE_EXPORT_FORMATS, type TraceDetail, traceCost, traceCount, traceDetailOf, traceDuration, traceExportHref, traceLatency,
  tracePollAllowed, type TraceReconciliation, UNKNOWN
} from './trace-model';
import { TraceLink, TraceStateBadges } from './trace-parts';
import { traceDetailQuery, traceReadOptions, traceSpansQuery } from './trace-queries';
import { TraceWaterfall } from './trace-waterfall';

/** The automation run that started this trace: a router link only when the id is a well-formed run id. */
function AutomationRunValue({ workflowId }: { workflowId: string | null | undefined }) {
  if (!workflowId) return <>None</>;
  if (!RESOURCE_ID_PATTERNS.workflowId.test(workflowId)) return <span className="break-all">{workflowId}</span>;
  return <Link to="/automations/runs/$workflowId" params={{ workflowId }} className="hover:underline" aria-label={`Open automation run ${workflowId}`}>{workflowId}</Link>;
}

const time = (value: string | null | undefined) => (value ? <time dateTime={value}>{formatDateTime(value)}</time> : UNKNOWN);

/**
 * One trace: its facts, the reconciliation against the usage ledger and the gateway
 * settlement, export links and the span waterfall. While the trace is RUNNING the detail
 * and its spans refresh at the live interval (one owner each); both stop on a terminal state,
 * a failed read, unmount and, as in the classic page, after 120 refreshes of the detail. The
 * spans are read once more when the run ends so the last spans are not left behind. Focus
 * never reads a trace again, and a finished trace's reads stay fresh: it changes only by
 * expiring.
 */
export function TraceDetailPage({ traceId }: { traceId: string }) {
  const queryClient = useQueryClient();
  const detailKey = traceDetailQuery(traceId).queryKey;
  // The refresh budget counts from the view's first trace: a cached read, or the first read made here.
  const [readsAtMount] = useState(() => {
    const cached = queryClient.getQueryState(detailKey);
    return cached?.data === undefined ? 1 : cached.dataUpdateCount;
  });
  const detail = useQuery({
    ...traceDetailQuery(traceId),
    ...traceReadOptions((query) => isRunningTrace(traceDetailOf(query.state.data))),
    refetchInterval: (query) => (
      query.state.status !== 'error' && isRunningTrace(traceDetailOf(query.state.data)) && tracePollAllowed(query.state.dataUpdateCount, readsAtMount)
        ? POLL_INTERVALS.live
        : false
    ),
    refetchIntervalInBackground: false
  });
  const trace = traceDetailOf(detail.data);
  const running = isRunningTrace(trace) && detail.status !== 'error';
  const live = running && tracePollAllowed(queryClient.getQueryState(detailKey)?.dataUpdateCount ?? 0, readsAtMount);
  const spans = useQuery({
    ...traceSpansQuery(traceId),
    ...traceReadOptions(() => running),
    refetchInterval: (query) => (live && query.state.status !== 'error' ? POLL_INTERVALS.live : false),
    refetchIntervalInBackground: false
  });

  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running && trace) void queryClient.invalidateQueries({ queryKey: traceSpansQuery(traceId).queryKey });
    wasRunning.current = running;
  }, [queryClient, running, trace, traceId]);

  const disabled = isTracesDisabledError(detail.error);
  useEffect(() => {
    if (disabled) setTracesDisabled(queryClient);
  }, [disabled, queryClient]);

  if (!trace && detail.error instanceof ApiError) {
    if (disabled) return <EmptyState icon={PowerOffIcon} title="Agent traces are turned off" description="The operator has not enabled agent traces on this server (AGENT_TRACES_ENABLED)." />;
    if (detail.error.status === 404 || detail.error.status === 410) {
      return (
        <EmptyState
          icon={SearchXIcon}
          title={detail.error.status === 410 ? 'Trace removed by retention' : 'Trace not found'}
          description={detail.error.status === 410 ? 'This trace passed its retention period and was removed.' : 'It may have passed its retention period or belong to another identity.'}
          action={<Button asChild variant="outline" size="sm"><Link to="/traces">Back to traces</Link></Button>}
        />
      );
    }
  }

  return (
    <AsyncStatus query={detail} label="trace">
      {() => (trace ? (
        <div className="grid gap-(--stack-gap) animate-in fade-in-0 duration-(--motion-base)">
          <TraceFacts trace={trace} />
          {trace.reconciliation ? <ReconciliationSection reconciliation={trace.reconciliation} /> : null}
          <Section
            title="Spans"
            id="trace-spans"
            description={live ? 'Refreshing while the run is in progress.' : running ? 'Refreshing stopped after 10 minutes; reload the page for newer spans.' : undefined}
          >
            <AsyncStatus query={spans} label="spans">
              {(read) => (
                <div className="grid gap-2">
                  {read.truncated ? <p className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">Only the first spans are drawn; export the trace for every span.</p> : null}
                  <TraceWaterfall trace={trace} spans={read.spans} />
                </div>
              )}
            </AsyncStatus>
          </Section>
        </div>
      ) : <EmptyState icon={SearchXIcon} title="Trace not found" description="It may have passed its retention period or belong to another identity." />)}
    </AsyncStatus>
  );
}

/** The export formats as native download links: the BFF sends an attachment, never inline content. */
function TraceExports({ traceId }: { traceId: string }) {
  return (
    <nav aria-label="Export trace" className="flex flex-wrap items-center gap-2">
      {TRACE_EXPORT_FORMATS.map(({ format, label }) => {
        const href = traceExportHref(traceId, format);
        return href ? (
          <Button key={format} asChild variant="outline" size="sm">
            <a href={href} download data-testid="trace-export"><DownloadIcon aria-hidden="true" />{label}</a>
          </Button>
        ) : null;
      })}
    </nav>
  );
}

function TraceFacts({ trace }: { trace: TraceDetail }) {
  const tokens = trace.tokens ?? {};
  return (
    <Section title="Trace" id="trace-facts" actions={<><TraceStateBadges trace={trace} /><TraceExports traceId={trace.traceId} /></>}>
      <DetailList items={[
        { label: 'Trace', value: trace.traceId, mono: true },
        {
          label: 'Agent',
          mono: true,
          value: <Link to="/agents/$agentId" params={{ agentId: trace.agentId }} search={{ workspaceId: trace.workspaceId }} className="hover:underline">{trace.agentId}</Link>
        },
        { label: 'Generation', value: String(trace.generation) },
        {
          label: 'Workspace',
          mono: true,
          value: <Link to="/workspaces/$workspaceId" params={{ workspaceId: trace.workspaceId }} className="hover:underline">{trace.workspaceId}</Link>
        },
        { label: 'Run', value: trace.runId ?? 'Not reported', mono: Boolean(trace.runId) },
        { label: 'Parent trace', value: trace.parentTraceId ? <TraceLink traceId={trace.parentTraceId} /> : 'None' },
        { label: 'Automation run', value: <AutomationRunValue workflowId={trace.workflowId} />, mono: Boolean(trace.workflowId) },
        { label: 'Profile', value: trace.profileRevisionId ? `${trace.profileId ?? UNKNOWN} (${trace.profileRevisionId})` : trace.profileId ?? UNKNOWN },
        { label: 'Started', value: time(trace.startedAt) },
        { label: 'Ended', value: trace.endedAt ? time(trace.endedAt) : 'Still running' },
        { label: 'Duration', value: traceDuration(trace.durationMs) },
        { label: 'Finish reason', value: trace.finishReason ?? UNKNOWN },
        { label: 'Model calls', value: `${traceCount(trace.modelCalls)} · ${traceLatency(trace.modelLatency)}` },
        { label: 'Time to first token', value: traceLatency(trace.ttft) },
        { label: 'Tool calls', value: traceCount(trace.toolCalls) },
        { label: 'Errors', value: traceCount(trace.errors) },
        { label: 'Tokens', value: `${traceCount(tokens.prompt)} in · ${traceCount(tokens.output)} out · ${traceCount(tokens.cacheRead)} cache read · ${traceCount(tokens.cacheWrite)} cache write · ${traceCount(tokens.reasoning)} reasoning` },
        { label: 'Requests', value: `${traceCount(trace.requests)} · ${traceCount(trace.requestsWithoutUsage)} without usage` },
        { label: 'Cost', value: `${traceCost(trace.costMicros)} (${trace.costProvenance ?? UNKNOWN})` },
        { label: 'Spans', value: `${traceCount(trace.spanCount)}${trace.truncated ? ' (truncated at the span cap)' : ''}` },
        { label: 'Expires', value: time(trace.expiresAt) },
        {
          label: 'Other runs',
          value: <Link to="/traces" search={{ agentId: trace.agentId }} className="hover:underline">Every trace of this agent</Link>
        }
      ]} />
    </Section>
  );
}

function ReconciliationSection({ reconciliation }: { reconciliation: TraceReconciliation }) {
  const { ledger, gateway } = reconciliation;
  const reasons = Array.isArray(reconciliation.reasons) ? reconciliation.reasons : [];
  return (
    <Section
      title="Reconciliation"
      id="trace-reconciliation"
      description={`${reconciliation.status}: span sums compared with the agent usage ledger. Tokens must match exactly; cost may differ by ${traceCount(reconciliation.toleranceMicros)} micro-dollar(s) of rounding.`}
    >
      <DetailList items={[
        { label: 'Spans', value: `${traceCount(reconciliation.spans?.inputTokens)} in · ${traceCount(reconciliation.spans?.outputTokens)} out · ${traceCost(reconciliation.spans?.costMicros)}` },
        { label: 'Usage ledger', value: ledger ? `${traceCount(ledger.inputTokens)} in · ${traceCount(ledger.outputTokens)} out · ${traceCost(ledger.costMicros)}` : UNKNOWN },
        {
          label: 'Gateway settlement',
          value: gateway
            ? `${traceCount(gateway.promptTokens)} in · ${traceCount(gateway.outputTokens)} out · ${traceCount(gateway.requests)} request(s), ${traceCount(gateway.requestsWithoutUsage)} without usage · ${traceCost(gateway.costMicros)}`
            : UNKNOWN
        },
        { label: 'Reasons', value: reasons.length ? <ul className="grid gap-0.5 font-mono text-xs">{reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul> : 'None' }
      ]} />
    </Section>
  );
}
