import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { type TraceCohort, type TraceListSummary, traceCost, traceCount, traceLatency, UNKNOWN } from './trace-model';

/**
 * The KPI strip over the filtered window. A figure the runner did not observe reads
 * "unknown", never 0: a window whose traces all have an unknown cost reads "unknown", not
 * $0.00. `asOf` labels a strip that stays fixed while the rows below keep refreshing.
 */
export function TraceKpis({ summary, asOf }: { summary: TraceListSummary; asOf?: string | undefined }) {
  const tokens = summary.tokens ?? {};
  const unknownCost = Number(summary.unknownCostTraces ?? 0);
  const tiles: Array<{ label: string; value: string; note: string }> = [
    { label: 'Traces', value: traceCount(summary.traces), note: summary.sampled ? 'Most recent sample of the window' : 'In the selected window' },
    { label: 'Errors', value: traceCount(summary.errorTraces), note: `${traceCount(summary.partialTraces)} partial · ${traceCount(summary.unreconciledTraces)} unreconciled` },
    { label: 'Tokens', value: `${traceCount(tokens.prompt)} in`, note: `${traceCount(tokens.output)} out` },
    { label: 'Cost', value: traceCost(summary.costMicros), note: unknownCost > 0 ? `${traceCount(unknownCost)} trace(s) with unknown cost excluded` : 'Estimated from reported usage' },
    { label: 'Model latency', value: traceLatency(summary.modelLatency), note: `${traceCount(summary.modelLatency?.samples)} timed call(s)` },
    { label: 'Time to first token', value: traceLatency(summary.ttft), note: `${traceCount(summary.ttft?.samples)} streamed call(s)` }
  ];
  return (
    <div className="grid gap-2">
      <ul aria-label="Trace summary" className="grid grid-cols-2 gap-3 xl:grid-cols-3">
        {tiles.map((tile) => (
          <li key={tile.label} className="grid min-w-0 content-start gap-1 rounded-lg border bg-surface p-3 sm:p-4" data-testid="trace-kpi">
            <span className="text-xs text-muted-foreground">{tile.label}</span>
            <span className="text-lg font-semibold tabular-nums">{tile.value}</span>
            <span className="text-xs text-muted-foreground">{tile.note}</span>
          </li>
        ))}
      </ul>
      {asOf ? <p className="text-xs text-muted-foreground">Summary as of {asOf} (page load); the rows below keep refreshing.</p> : null}
    </div>
  );
}

const COHORT_COLUMNS: DataTableColumn<TraceCohort>[] = [
  { id: 'profile', header: 'Profile', cell: (cohort) => <span className="break-all">{cohort.profileId ?? UNKNOWN}</span> },
  { id: 'traces', header: 'Traces', className: 'tabular-nums', cell: (cohort) => traceCount(cohort.traces) },
  { id: 'latency', header: 'Model latency', cell: (cohort) => (cohort.status === 'ok' ? traceLatency(cohort.modelLatency) : 'Too few traces to compare') },
  { id: 'ttft', header: 'Time to first token', cell: (cohort) => (cohort.status === 'ok' ? traceLatency(cohort.ttft) : '—') }
];

/** Per-profile percentiles, shown for profiles with at least 20 traces. */
export function TraceCohorts({ cohorts }: { cohorts: readonly TraceCohort[] }) {
  return (
    <DataTable
      caption="Percentiles are shown for profiles with at least 20 traces."
      columns={COHORT_COLUMNS}
      rows={cohorts}
      rowKey={(cohort) => cohort.profileId ?? '(none)'}
    />
  );
}
