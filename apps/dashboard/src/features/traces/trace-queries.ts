import { queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import { type BffEnvelope, bffPath, bffQuery } from '@/lib/bff-query';
import { AGENT_PANEL_LIMIT, MAX_SPAN_PAGES, SPAN_PAGE_SIZE, type TraceFilters, type TraceSpan, traceListParams } from './trace-model';

/**
 * One list page. The unfiltered first page has the key of the registry read
 * (`pageReadQuery('traces', {})`: `/traces` with `limit: 50`), so the route's warm prefetch
 * is reused. `since` is the filter set's window bound, computed once by the page.
 */
export function traceListQuery(filters: TraceFilters, options: { since?: string | undefined; cursor?: string | undefined; summary?: boolean } = {}) {
  return bffQuery<unknown>('/traces', traceListParams(filters, options));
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
