import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect } from 'react';
import { Section } from '@/components/data/section';
import { AsyncStatus } from '@/components/feedback/async-status';
import { isTracesDisabledError, setTracesDisabled, tracesShown, useTracesStatus } from '@/lib/traces-status';
import { isRunningTrace, traceCost, traceDuration, traceListOf } from './trace-model';
import { TraceLink, TraceStateBadges } from './trace-parts';
import { agentTracesQuery, traceReadOptions, traceSpansQuery } from './trace-queries';
import { TraceWaterfall } from './trace-waterfall';

/**
 * The Traces panel of an agent's detail page (classic `traceViews.loadAgentPanel`): the
 * agent's ten newest runs and the newest run's waterfall. It reads once and never polls.
 * It waits for the shell's `/traces/status` answer and stays hidden while traces are off,
 * so an instance without traces makes no trace read here; a `feature_disabled` answer hides
 * it as well.
 */
export function AgentTracesPanel({ agentId }: { agentId: string }) {
  const queryClient = useQueryClient();
  const shown = tracesShown(useTracesStatus().data);
  const list = useQuery({ ...agentTracesQuery(agentId), enabled: shown, refetchOnWindowFocus: false });
  const traces = traceListOf(list.data).traces;
  const latest = traces[0];
  // A finished run's spans do not change, so a remount reuses them instead of reading them again.
  const spans = useQuery({ ...traceSpansQuery(latest?.traceId ?? ''), ...traceReadOptions(() => isRunningTrace(latest)), enabled: shown && Boolean(latest) });
  const disabled = isTracesDisabledError(list.error);
  useEffect(() => {
    if (disabled) setTracesDisabled(queryClient);
  }, [disabled, queryClient]);

  if (!shown || disabled) return null;
  return (
    <Section
      title="Traces"
      id="agent-traces"
      description="This agent's recent runs and the newest run's span waterfall."
      actions={<Link to="/traces" search={{ agentId }} className="text-sm hover:underline">All traces of this agent</Link>}
    >
      <AsyncStatus query={list} label="traces">
        {() => (traces.length === 0 ? <p className="text-sm text-muted-foreground">No traces were recorded for this agent.</p> : (
          <div className="grid gap-3">
            <ul aria-label="Agent runs" className="grid gap-1.5">
              {traces.map((trace) => (
                <li key={trace.traceId} className="flex flex-wrap items-center gap-2 text-sm">
                  <TraceLink traceId={trace.traceId} />
                  <TraceStateBadges trace={trace} />
                  <span className="text-xs text-muted-foreground tabular-nums">gen {trace.generation} · {traceDuration(trace.durationMs)} · {traceCost(trace.costMicros)}</span>
                </li>
              ))}
            </ul>
            {latest ? (
              <AsyncStatus query={spans} label="newest run spans">
                {(read) => <TraceWaterfall trace={latest} spans={read.spans} label={`Span waterfall of ${latest.traceId}`} />}
              </AsyncStatus>
            ) : null}
          </div>
        ))}
      </AsyncStatus>
    </Section>
  );
}
