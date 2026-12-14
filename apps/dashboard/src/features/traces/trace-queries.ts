import { queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import { type BffEnvelope, bffPath, bffQuery } from '@/lib/bff-query';
import { DEFAULT_STALE_MS } from '@/lib/query-client';
import { AGENT_PANEL_LIMIT, MAX_SPAN_PAGES, SPAN_PAGE_SIZE, type TraceFilters, type TraceSpan, traceListParams } from './trace-model';

/**
 * One list page. The unfiltered first page has the key of the registry read
 * (`pageReadQuery('traces', {})`: `/traces` with `limit: 50`), so the route's warm prefetch
 * is reused. `since` is the filter set's window bound, computed once by the page.
 */
export function traceListQuery(filters: TraceFilters, options: { since?: string | undefined; cursor?: string | undefined; summary?: boolean } = {}) {
  return bffQuery<unknown>('/traces', traceListParams(filters, options));
}

/** The part of a cached query the freshness rules read. */
type CachedRead = { state: { data: unknown; dataUpdatedAt: number } };

/**
 * Freshness of a read a view treats as one snapshot (the list's first page with its KPI
 * summary). A cached read from before the view mounted is reused while it is fresh (a warm
 * preload) and read again otherwise; the view's own read never goes stale while it is
 * mounted, and neither focus nor a reconnect reads it again. Live rows come from the poll.
 */
export function snapshotOptions(mountedAt: number) {
  return {
    staleTime: (query: CachedRead) => (query.state.dataUpdatedAt >= mountedAt ? Number.POSITIVE_INFINITY : DEFAULT_STALE_MS),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  } as const;
}

/**
 * Freshness of a trace read (detail or spans): a finished trace changes only by expiring, so
 * its read stays fresh; a running one goes stale on the default schedule. Focus and reconnect
 * never read it again; a running view polls instead.
 */
export function traceReadOptions(running: (query: CachedRead) => boolean) {
  return {
    staleTime: (query: CachedRead) => (running(query) ? DEFAULT_STALE_MS : Number.POSITIVE_INFINITY),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  } as const;
}

/** The agent detail panel's read: the agent's ten newest traces, without a KPI summary. */
export function agentTracesQuery(agentId: string) {
  return bffQuery<unknown>('/traces', traceListParams({ agentId }, { limit: AGENT_PANEL_LIMIT }));
}

/** One trace; its key is the registry read of the trace page (`/traces/:traceId`). */
export function traceDetailQuery(traceId: string) {
  return bffQuery<unknown>(bffPath('traces', traceId));
}

export type TraceSpansRead = { spans: TraceSpan[]; truncated: boolean };

/**
 * The spans of one trace for its waterfall: up to four pages of 500, read in order. More
 * than that is reported as truncated (the export carries every span), so one view never
 * reads an unbounded number of pages.
 */
export function traceSpansQuery(traceId: string) {
  return queryOptions({
    queryKey: ['bff', bffPath('traces', traceId, 'spans'), { limit: SPAN_PAGE_SIZE, pages: MAX_SPAN_PAGES }] as const,
    queryFn: async ({ signal }): Promise<TraceSpansRead> => {
      const spans: TraceSpan[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_SPAN_PAGES; page += 1) {
        const body = await apiClient.get<BffEnvelope<{ spans?: TraceSpan[]; nextCursor?: string | null }>>(bffPath('traces', traceId, 'spans'), {
          query: { limit: SPAN_PAGE_SIZE, cursor },
          signal
        });
        spans.push(...(Array.isArray(body?.data?.spans) ? body.data.spans : []));
        cursor = typeof body?.data?.nextCursor === 'string' ? body.data.nextCursor : undefined;
        if (!cursor) return { spans, truncated: false };
      }
      return { spans, truncated: true };
    }
  });
}
