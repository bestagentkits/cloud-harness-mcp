import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChartGanttIcon, PowerOffIcon, SearchXIcon } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { RESOURCE_ID_PATTERNS } from '@/app/page-registry';
import { FilterBar, SelectFilter } from '@/components/data/filter-bar';
import { Section } from '@/components/data/section';
import { AsyncStatus } from '@/components/feedback/async-status';
import { EmptyState } from '@/components/feedback/empty-state';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { IdFilter } from '@/features/agents/id-filter';
import type { BffEnvelope } from '@/lib/bff-query';
import { formatDateTime } from '@/lib/format';
import { POLL_INTERVALS } from '@/lib/query-client';
import { isTracesDisabledError, setTracesDisabled } from '@/lib/traces-status';
import { TraceCohorts, TraceKpis } from './trace-kpis';
import {
  isRunningTrace, loadMoreError, PROFILE_FILTER_MAX, TRACE_MAX_PAGES, TRACE_PAGE_SIZE, TRACE_STATES, TRACE_WINDOWS, type TraceFilters,
  traceCost, traceCount, traceDuration, traceListOf, tracePollAllowed, traceStateLabel, type TraceSummary, traceWindowSince, type TraceWindow,
  UNKNOWN
} from './trace-model';
import { TraceLink, TraceStateBadges } from './trace-parts';
import { snapshotOptions, traceListQuery } from './trace-queries';

export type TracesSearch = TraceFilters;

const WINDOW_LABELS: Record<TraceWindow, string> = { '1h': 'Last hour', '24h': 'Last 24 hours', '7d': 'Last 7 days' };

const COLUMNS: DataTableColumn<TraceSummary>[] = [
  {
    id: 'trace',
    header: 'Trace',
    cell: (trace) => (
      <div className="grid w-52 gap-0.5">
        <TraceLink traceId={trace.traceId} />
        <span className="font-mono text-xs break-all text-muted-foreground">{trace.agentId} · gen {trace.generation}{trace.parentTraceId ? ' · child' : ''}</span>
      </div>
    )
  },
  { id: 'state', header: 'State', cell: (trace) => <TraceStateBadges trace={trace} /> },
  { id: 'profile', header: 'Profile', className: 'hidden md:table-cell', cell: (trace) => <span className="break-all">{trace.profileId ?? UNKNOWN}</span> },
  { id: 'started', header: 'Started', className: 'hidden lg:table-cell whitespace-nowrap', cell: (trace) => (trace.startedAt ? <time dateTime={trace.startedAt}>{formatDateTime(trace.startedAt)}</time> : UNKNOWN) },
  { id: 'duration', header: 'Duration', className: 'whitespace-nowrap tabular-nums', cell: (trace) => traceDuration(trace.durationMs) },
  { id: 'tokens', header: 'Tokens', className: 'hidden md:table-cell whitespace-nowrap tabular-nums', cell: (trace) => `${traceCount(trace.tokens?.prompt)} in · ${traceCount(trace.tokens?.output)} out` },
  { id: 'cost', header: 'Cost', className: 'whitespace-nowrap tabular-nums', cell: (trace) => traceCost(trace.costMicros) },
  { id: 'reconciliation', header: 'Reconciliation', className: 'hidden xl:table-cell', cell: (trace) => trace.reconciliationStatus ?? UNKNOWN }
];

type MorePages = { traces: TraceSummary[]; nextCursor: string | null; pages: number };

/**
 * The Traces page: KPI strip, filters, the trace list and the per-profile comparison. Every
 * filter is a URL search param; the route keys this component by its filter set, so a filter
 * change starts a fresh list.
 *
 * - The window bound (`since`) is computed once per filter set and reused by every later
 *   page and poll, so the runner's cursor (bound to the exact filters) stays valid.
 * - "Load more" pages forward with the opaque cursor, up to `TRACE_MAX_PAGES` pages.
 * - The first page and its KPI summary are one snapshot of the filter set: focus and
 *   reconnect never read them again, so the summary is computed once and rows loaded with
 *   "Load more" keep continuing from the first page they followed.
 * - While a row on the first page is running and no further page was loaded, the rows
 *   refresh at the live interval without recomputing the summary (`includeSummary=false`),
 *   as the classic page did. The poll stops on a terminal state, a failed read, "Load more",
 *   unmount and, as in the classic page, after 120 refreshes.
 */
export function TracesPage({ search, onSearch }: { search: TracesSearch; onSearch: (next: TracesSearch) => void }) {
  const queryClient = useQueryClient();
  const [since] = useState(() => traceWindowSince(search));
  const [mountedAt] = useState(Date.now);
  const first = useQuery({ ...traceListQuery(search, { since, summary: true }), ...snapshotOptions(mountedAt) });
  const [more, setMore] = useState<MorePages>({ traces: [], nextCursor: null, pages: 0 });
  const [loadingMore, setLoadingMore] = useState(false);
  const [notice, setNotice] = useState('');
  const firstList = traceListOf(first.data);
  const startedLive = first.data !== undefined && firstList.traces.some(isRunningTrace);
  const [polled, setPolled] = useState<{ body: unknown; at: number }>();
  const [pollSpent, setPollSpent] = useState(false);
  const onPolled = useCallback((body: unknown, at: number) => setPolled({ body, at }), []);
  const onPollSpent = useCallback(() => setPollSpent(true), []);

  const disabled = isTracesDisabledError(first.error);
  useEffect(() => {
    if (disabled) setTracesDisabled(queryClient);
  }, [disabled, queryClient]);

  const active = Object.values(search).some((value) => value !== undefined);
  const filters = (
    <FilterBar active={active} onClear={() => onSearch({})} label="Filter traces">
      <SelectFilter label="State" allLabel="All states" value={search.state} options={TRACE_STATES.map((value) => ({ value, label: traceStateLabel(value) }))} onChange={(state) => onSearch({ ...search, state })} />
      <SelectFilter label="Window" allLabel="Any time" value={search.window} options={TRACE_WINDOWS.map((value) => ({ value, label: WINDOW_LABELS[value] }))} onChange={(window) => onSearch({ ...search, window })} />
      <IdFilter label="Profile" placeholder="coding-fast" maxLength={PROFILE_FILTER_MAX} value={search.profileId} onChange={(profileId) => onSearch({ ...search, profileId })} />
      <IdFilter label="Agent" placeholder="agent_…" maxLength={86} pattern={RESOURCE_ID_PATTERNS.agentId} invalidMessage="An agent id looks like agent_ followed by 20 to 80 letters, digits, - or _." value={search.agentId} onChange={(agentId) => onSearch({ ...search, agentId })} />
      <IdFilter label="Workspace" placeholder="ws_…" maxLength={83} pattern={RESOURCE_ID_PATTERNS.workspaceId} invalidMessage="A workspace id looks like ws_ followed by 20 to 80 letters, digits, - or _." value={search.workspaceId} onChange={(workspaceId) => onSearch({ ...search, workspaceId })} />
    </FilterBar>
  );

  if (disabled) {
    return <EmptyState icon={PowerOffIcon} title="Agent traces are turned off" description="The operator has not enabled agent traces on this server (AGENT_TRACES_ENABLED)." />;
  }

  // The rows: the newer of the first read and its poll, then any further pages.
  const base = traceListOf(polled && polled.at > first.dataUpdatedAt ? polled.body : first.data);
  const seen = new Set(base.traces.map((trace) => trace.traceId));
  const rows = [...base.traces, ...more.traces.filter((trace) => !seen.has(trace.traceId))];
  const nextCursor = more.pages > 0 ? more.nextCursor : base.nextCursor;
  const atCap = 1 + more.pages >= TRACE_MAX_PAGES;
  const running = more.pages === 0 && base.traces.some(isRunningTrace);
  const live = running && !pollSpent;

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setNotice('');
    try {
      const page = traceListOf(await queryClient.fetchQuery({ ...traceListQuery(search, { since, cursor: nextCursor }), retry: false }));
      setMore((current) => ({ traces: [...current.traces, ...page.traces], nextCursor: page.nextCursor, pages: current.pages + 1 }));
      setNotice(`${page.traces.length} more trace(s) loaded.`);
    } catch (error) {
      setNotice(loadMoreError(error));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="grid gap-(--stack-gap)">
      <p className="rounded-lg border bg-surface p-3 text-sm text-muted-foreground">
        <strong className="font-medium text-foreground">Agent traces.</strong>{' '}
        One trace per coding agent run: model calls, tool calls, budget events and the gateway settlement, with identifiers, timings, tokens and cost. Prompts and model output are never recorded; tool arguments are recorded only as a digest, unless the operator turns on a bounded, redacted preview.
      </p>
      {filters}
      {startedLive && more.pages === 0 && first.data ? <TraceListPoll search={search} since={since} seed={first.data} seedAt={first.dataUpdatedAt} onRows={onPolled} onSpent={onPollSpent} /> : null}
      <AsyncStatus query={first} label="traces">
        {() => {
          const summary = firstList.summary;
          return (
            <div className="grid gap-(--stack-gap) animate-in fade-in-0 duration-(--motion-base)">
              {summary ? <TraceKpis summary={summary} asOf={startedLive ? new Date(first.dataUpdatedAt).toLocaleTimeString() : undefined} /> : null}
              <Section
                title="Traces"
                id="trace-list"
                description={live
                  ? `${rows.length} trace(s); refreshing while a run is in progress`
                  : running && pollSpent ? `${rows.length} trace(s); refreshing stopped after 10 minutes, reload for newer rows` : `${rows.length} trace(s)`}
              >
                <DataTable
                  caption={`${rows.length} trace(s)`}
                  columns={COLUMNS}
                  rows={rows}
                  rowKey={(trace) => trace.traceId}
                  empty={active
                    ? <EmptyState icon={SearchXIcon} title="No traces match" description="Try a wider window or fewer filters." action={<Button variant="outline" size="sm" onClick={() => onSearch({})}>Clear filters</Button>} />
                    : <EmptyState icon={ChartGanttIcon} title="No traces yet" description="A trace is recorded for every coding agent run while traces are enabled." />}
                />
                <div className="flex flex-wrap items-center justify-end gap-3">
                  <p role="status" className="text-xs text-muted-foreground">{notice}</p>
                  {nextCursor && !atCap ? <Button variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading…' : 'Load more'}</Button> : null}
                </div>
                {nextCursor && atCap ? (
                  <p className="text-xs text-muted-foreground">
                    Showing the newest {TRACE_MAX_PAGES * TRACE_PAGE_SIZE} traces. Narrow the filters or the window to reach older ones, or export a trace for its full record.
                  </p>
                ) : null}
              </Section>
              {summary?.cohorts?.length ? (
                <Section title="By profile" id="trace-cohorts">
                  <TraceCohorts cohorts={summary.cohorts} />
                </Section>
              ) : null}
            </div>
          );
        }}
      </AsyncStatus>
    </div>
  );
}

/**
 * The live refresh of the first page's rows, mounted only while a first-page row was running
 * and no further page was loaded. It stops on a terminal state, a failed read or after the
 * classic budget of 120 refreshes (reported through `onSpent`), and unmounting it ("Load
 * more", a filter change, leaving the page) stops it too. Its read starts from the first
 * page (`initialData`), so it makes no request before the first interval passes, and it asks
 * for no summary. A cached read older than that page (an earlier visit) is read again at once.
 */
function TraceListPoll({ search, since, seed, seedAt, onRows, onSpent }: {
  search: TracesSearch;
  since: string | undefined;
  seed: BffEnvelope<unknown>;
  seedAt: number;
  onRows: (body: unknown, at: number) => void;
  onSpent: () => void;
}) {
  const queryClient = useQueryClient();
  const options = traceListQuery(search, { since });
  const [readsAtMount] = useState(() => queryClient.getQueryState(options.queryKey)?.dataUpdateCount ?? 0);
  const poll = useQuery({
    ...options,
    initialData: seed,
    initialDataUpdatedAt: seedAt,
    staleTime: (query) => (query.state.dataUpdatedAt < seedAt ? 0 : Number.POSITIVE_INFINITY),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // A failed refresh ends the poll quietly: the page keeps the last good rows.
    refetchInterval: (query) => (
      query.state.status !== 'error' && traceListOf(query.state.data).traces.some(isRunningTrace) && tracePollAllowed(query.state.dataUpdateCount, readsAtMount)
        ? POLL_INTERVALS.live
        : false
    ),
    refetchIntervalInBackground: false
  });
  const reads = queryClient.getQueryState(options.queryKey)?.dataUpdateCount ?? 0;
  const spent = !tracePollAllowed(reads, readsAtMount) && traceListOf(poll.data).traces.some(isRunningTrace);
  useEffect(() => {
    if (poll.data !== undefined && poll.dataUpdatedAt > seedAt) onRows(poll.data, poll.dataUpdatedAt);
  }, [onRows, poll.data, poll.dataUpdatedAt, seedAt]);
  useEffect(() => {
    if (spent) onSpent();
  }, [onSpent, spent]);
  return null;
}
