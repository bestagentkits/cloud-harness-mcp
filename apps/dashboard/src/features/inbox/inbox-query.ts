import { type InfiniteData, type QueryClient, queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import { bffKey } from '@/lib/bff-query';
import { setInboxUnread } from '@/lib/inbox-status';
import { shouldRetryRead } from '@/lib/query-client';
import { count, INBOX_PAGE_SIZE, type InboxPage, inboxPageFrom, isFeatureDisabled, type NotificationPreference, preferenceMatrix, preferencesFrom } from './inbox-model';

/**
 * The inbox reads and writes (`apps/api/src/dashboard-inbox-router.ts`). Writes go through the
 * shared API client, so each one carries the session's CSRF header.
 */

/** The shell's read retry, except that "turned off" is an answer, not a failure to retry. */
function retryUnlessDisabled(failures: number, error: unknown): boolean {
  return !isFeatureDisabled(error) && shouldRetryRead(failures, error);
}

/** The infinite list. Page one is the classic first read; "Load more" appends further pages. */
export function inboxListKey(unreadOnly: boolean) {
  return ['bff', '/inbox', { unread: unreadOnly }] as const;
}

/**
 * Only a first page fresh from the server writes the shell's unread count: a cached page
 * (the other filter's, say) can predate the last mark and must never move the nav badge.
 * Like the classic page, the list reads on load and after a mark, not when the tab regains focus.
 */
export function inboxListQuery(queryClient: QueryClient, unreadOnly: boolean) {
  return {
    queryKey: inboxListKey(unreadOnly),
    queryFn: async ({ pageParam, signal }: { pageParam: string | undefined; signal: AbortSignal }) => {
      const page = inboxPageFrom(await apiClient.get('/inbox', {
        query: { limit: INBOX_PAGE_SIZE, ...(unreadOnly ? { unread: 'true' } : {}), ...(pageParam ? { cursor: pageParam } : {}) },
        signal
      }));
      if (!pageParam && !signal.aborted) setInboxUnread(queryClient, page.unread);
      return page;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: InboxPage) => page.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
    retry: retryUnlessDisabled
  };
}

export const preferencesQuery = () => queryOptions({
  queryKey: bffKey('/notification-preferences'),
  queryFn: async ({ signal }) => preferencesFrom(await apiClient.get('/notification-preferences', { signal })),
  retry: retryUnlessDisabled
});

type MarkResult = { updated: number; unread: number };
const markResult = (body: unknown): MarkResult => {
  const data = body && typeof body === 'object' ? (body as { data?: Record<string, unknown> }).data : undefined;
  return { updated: count(data?.updated), unread: count(data?.unread) };
};

export const inboxApi = {
  markOne: async (notificationId: string) => markResult(await apiClient.request('/inbox/read', { method: 'POST', body: { notificationIds: [notificationId] } })),
  markAll: async (through: number) => markResult(await apiClient.request('/inbox/read', { method: 'POST', body: { all: true, through } })),
  savePreferences: async (preferences: NotificationPreference[]) => {
    const body = await apiClient.request('/notification-preferences', { method: 'PUT', body: { preferences } }) as { data?: { revoked?: unknown; preferences?: unknown } };
    return { revoked: count(body?.data?.revoked), preferences: preferenceMatrix(body?.data?.preferences ?? preferences) };
  }
};

/**
 * Marks one loaded row read in place, as the classic page did (the unread filter keeps showing
 * it), and records the server's new unread count on the first page so a later render agrees.
 */
export function markRowRead(data: InfiniteData<InboxPage, string | undefined> | undefined, notificationId: string, readAt: string, unread: number) {
  if (!data) return data;
  return {
    ...data,
    pages: data.pages.map((page, index) => ({
      ...page,
      ...(index === 0 ? { unread } : {}),
      notifications: page.notifications.map((item) => (item.notificationId === notificationId && !item.readAt ? { ...item, readAt } : item))
    }))
  };
}

/**
 * After "Mark all read" the classic page re-read the first page instead of guessing which loaded
 * rows the watermark covered (a page loaded later can hold rows written after it). Dropping every
 * page but the first before the refetch does the same, and the fresh first page brings a new watermark.
 */
export async function rereadFirstPage(queryClient: QueryClient, unreadOnly: boolean): Promise<void> {
  const key = inboxListKey(unreadOnly);
  queryClient.setQueryData<InfiniteData<InboxPage, string | undefined>>(key, (data) => (data
    ? { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) }
    : data));
  await queryClient.refetchQueries({ queryKey: key, exact: true });
}
