import { type QueryClient, useQuery } from '@tanstack/react-query';
import { ApiError, apiClient } from './api-client';
import { bffKey } from './bff-query';

/**
 * Whether notifications are on, and the unread count, from the cheap `GET /inbox/status`
 * (classic `inboxStatus` in `apps/api/dashboard/dashboard-inbox.js`).
 *
 * - `enabled`: the server answered that notifications are on;
 * - `disabled`: it answered that they are off (`enabled: false`, or `503 feature_disabled`);
 * - `unavailable`: any other failure or an unreadable answer. Like the classic shell, only
 *   an answer that the feature is off hides the Inbox entry, so a transient failure keeps it.
 */
export type InboxAvailability = 'enabled' | 'disabled' | 'unavailable';
export type InboxStatus = { availability: InboxAvailability; unread: number };

export const INBOX_STATUS_KEY = bffKey('/inbox/status');

export function inboxStatusFrom(body: unknown): InboxStatus {
  const data = body && typeof body === 'object' ? (body as { data?: unknown }).data : undefined;
  const record = data && typeof data === 'object' ? data as { enabled?: unknown; unread?: unknown } : {};
  if (record.enabled === false) return { availability: 'disabled', unread: 0 };
  const unread = typeof record.unread === 'number' && Number.isSafeInteger(record.unread) && record.unread > 0 ? record.unread : 0;
  return record.enabled === true ? { availability: 'enabled', unread } : { availability: 'unavailable', unread: 0 };
}

export async function readInboxStatus(signal?: AbortSignal): Promise<InboxStatus> {
  try {
    return inboxStatusFrom(await apiClient.get('/inbox/status', signal ? { signal } : {}));
  } catch (error) {
    if (error instanceof ApiError && error.code === 'feature_disabled') return { availability: 'disabled', unread: 0 };
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return { availability: 'unavailable', unread: 0 };
  }
}

/**
 * The shell's one status read. Like the classic shell it reads once per document: no
 * timer, no refetch on focus, no retry. The inbox page keeps the count current by writing
 * the unread count of every fresh first-page list read and mark-read answer here (`setInboxUnread`).
 */
export function useInboxStatus() {
  return useQuery({
    queryKey: INBOX_STATUS_KEY,
    queryFn: ({ signal }) => readInboxStatus(signal),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false
  });
}

/** Writes the server's latest unread count; a page that read the inbox proves notifications are on. */
export function setInboxUnread(queryClient: QueryClient, unread: number): void {
  queryClient.setQueryData<InboxStatus>(INBOX_STATUS_KEY, { availability: 'enabled', unread: Math.max(0, unread) });
}

/** A list read answered `feature_disabled`: the entry hides, as it would after a fresh status read. */
export function setInboxDisabled(queryClient: QueryClient): void {
  queryClient.setQueryData<InboxStatus>(INBOX_STATUS_KEY, { availability: 'disabled', unread: 0 });
}

/**
 * A feature-gated nav entry appears only once its feature answers, like the classic sidebar:
 * the Inbox stays hidden while `/inbox/status` is unanswered or reports notifications off, and
 * a transient failure keeps it, so an outage never looks like the feature was turned off.
 */
export function navPageShown(page: { feature?: 'notifications' | 'agentTraces' | undefined }, inbox: InboxStatus | undefined): boolean {
  if (page.feature !== 'notifications') return true;
  return inbox !== undefined && inbox.availability !== 'disabled';
}
