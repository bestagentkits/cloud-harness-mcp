import { createFileRoute } from '@tanstack/react-router';
import { InboxPage } from '@/features/inbox/inbox-page';
import { inboxListQuery } from '@/features/inbox/inbox-query';
import { exact } from '@/lib/search-params';

/** Only `?unread=1` filters, as in the classic page (`inboxUnreadOnly`); any other value shows everything. */
function unreadParam(raw: Record<string, unknown>): 1 | undefined {
  return raw.unread === 1 || raw.unread === '1' ? 1 : undefined;
}

export const Route = createFileRoute('/inbox')({
  staticData: { pageId: 'inbox' },
  validateSearch: (raw: Record<string, unknown>) => exact({ unread: unreadParam(raw) }),
  // Preload warms the first page of the linked filter, the same key the page reads.
  loader: ({ context, location, preload }) => {
    if (preload) void context.queryClient.prefetchInfiniteQuery(inboxListQuery(context.queryClient, unreadParam(location.search as Record<string, unknown>) === 1));
  },
  component: InboxRoute
});

function InboxRoute() {
  const { unread } = Route.useSearch();
  return <InboxPage unreadOnly={unread === 1} />;
}
