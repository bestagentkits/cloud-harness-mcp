import { type QueryClient, useQuery } from '@tanstack/react-query';
import { ApiError, apiClient } from './api-client';
import { bffKey } from './bff-query';

/**
 * Whether this server records agent traces, from the cheap `GET /traces/status` (classic
 * `tracesAvailable` in `apps/api/dashboard/dashboard-traces.js`).
 *
 * - `enabled`: the server answered that traces are on;
 * - `disabled`: it answered that they are off (`enabled: false`, or a `feature_disabled` error);
 * - `unavailable`: any other failure or an unreadable answer. Like the classic shell, only an
 *   answer that the feature is off hides the Traces views, so a transient failure keeps them.
 */
export type TracesAvailability = 'enabled' | 'disabled' | 'unavailable';

export const TRACES_STATUS_KEY = bffKey('/traces/status');

export function tracesAvailabilityFrom(body: unknown): TracesAvailability {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  const enabled = data && typeof data === 'object' ? (data as { enabled?: unknown }).enabled : undefined;
  if (enabled === false) return 'disabled';
  return enabled === true ? 'enabled' : 'unavailable';
}

/** True when an API error says traces are turned off on this server (409 `feature_disabled`). */
export function isTracesDisabledError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'feature_disabled';
}

export async function readTracesStatus(signal?: AbortSignal): Promise<TracesAvailability> {
  try {
    return tracesAvailabilityFrom(await apiClient.get('/traces/status', signal ? { signal } : {}));
  } catch (error) {
    if (isTracesDisabledError(error)) return 'disabled';
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return 'unavailable';
  }
}

/**
 * The shell's one status read. Like the classic shell it reads once per document: no timer,
 * no refetch on focus, no retry. A traces read answered `feature_disabled` writes `disabled`
 * here (`setTracesDisabled`), so the entry and the agent panel hide without another read.
 */
export function useTracesStatus() {
  return useQuery({
    queryKey: TRACES_STATUS_KEY,
    queryFn: ({ signal }) => readTracesStatus(signal),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false
  });
}

export function setTracesDisabled(queryClient: QueryClient): void {
  queryClient.setQueryData<TracesAvailability>(TRACES_STATUS_KEY, 'disabled');
}

/**
 * The Traces entry appears only once the feature answers, like the classic sidebar: it stays
 * hidden while `/traces/status` is unanswered or reports traces off, and a transient failure
 * keeps it, so an outage never looks like the feature was turned off.
 */
export function tracesShown(availability: TracesAvailability | undefined): boolean {
  return availability !== undefined && availability !== 'disabled';
}
