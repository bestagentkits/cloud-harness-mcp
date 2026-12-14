/**
 * The Traces list URL filters. The route's search validation runs in the initial chunk, so
 * this module stays small and imports nothing; the page and its helpers live in the route's
 * lazy chunk.
 */
export const TRACE_STATES = ['RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'EXPIRED', 'INCOMPLETE'] as const;
export type TraceState = (typeof TRACE_STATES)[number];
export const TRACE_WINDOWS = ['1h', '24h', '7d'] as const;
export type TraceWindow = (typeof TRACE_WINDOWS)[number];
export const PROFILE_FILTER_MAX = 128;

export type TraceFilters = {
  state?: TraceState | undefined;
  profileId?: string | undefined;
  agentId?: string | undefined;
  workspaceId?: string | undefined;
  window?: TraceWindow | undefined;
};

/** A stable key of one filter set: the list (its window bound and loaded pages) resets when it changes. */
export function traceFilterKey(filters: TraceFilters): string {
  return JSON.stringify([filters.state ?? '', filters.profileId ?? '', filters.agentId ?? '', filters.workspaceId ?? '', filters.window ?? '']);
}
