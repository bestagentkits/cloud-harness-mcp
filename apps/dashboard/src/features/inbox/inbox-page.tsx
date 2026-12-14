import { type QueryClient, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { BellOffIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EmptyState } from '@/components/feedback/empty-state';
import { ErrorState } from '@/components/feedback/error-state';
import { PageSkeleton } from '@/components/feedback/page-skeleton';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast-store';
import { mutationErrorText } from '@/lib/bff-mutation';
import { setInboxDisabled, setInboxUnread, useInboxStatus } from '@/lib/inbox-status';
import { Section } from '../shared/section';
import { InboxList } from './inbox-list';
import { isFeatureDisabled, markableId, markAllEnabled, type Notification } from './inbox-model';
import { inboxApi, inboxListKey, inboxListQuery, markRowRead, rereadFirstPage } from './inbox-query';
import { InboxPreferences } from './inbox-preferences';

/**
 * A mark changes what the other filter's cached list would show (its rows and its count), so
 * that cache is dropped and the filter reads fresh when it is opened next.
 */
async function forgetOtherFilter(queryClient: QueryClient, unreadOnly: boolean): Promise<void> {
  // Abort a read of the other filter still in flight (a hover prefetch, say): its answer may
  // predate the mark and would otherwise write the old unread count back to the badge.
  await queryClient.cancelQueries({ queryKey: inboxListKey(!unreadOnly), exact: true });
  queryClient.removeQueries({ queryKey: inboxListKey(!unreadOnly), exact: true });
}

/**
 * The notification inbox (classic `createInboxView`): newest first, read state, where each
 * notification was delivered, and the per-kind delivery preferences. `?unread=1` filters the
 * list. Nothing polls: the list reads on load, and every fresh first-page read and mark-read answer
 * writes the server's unread count into the shell's status query, which the nav badge shows.
 */
export function InboxPage({ unreadOnly }: { unreadOnly: boolean }) {
  const queryClient = useQueryClient();
  const list = useInfiniteQuery(inboxListQuery(queryClient, unreadOnly));
  const status = useInboxStatus().data;
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const first = list.data?.pages[0];
  const disabled = list.isError && isFeatureDisabled(list.error);

  useEffect(() => { if (disabled) setInboxDisabled(queryClient); }, [disabled, queryClient]);

  if (disabled) {
    return (
      <EmptyState
        icon={BellOffIcon}
        title="Notifications are turned off on this instance."
        description="The operator has not enabled notifications (NOTIFICATIONS_ENABLED), so nothing is recorded in the inbox."
      />
    );
  }

  const unread = status?.availability === 'enabled' ? status.unread : first?.unread ?? 0;
  const readThrough = first?.readThrough ?? null;
  const notifications = list.data?.pages.flatMap((page) => page.notifications) ?? [];

  async function markRead(notification: Notification) {
    const id = markableId(notification);
    if (!id || pendingId) return;
    setPendingId(id);
    try {
      const result = await inboxApi.markOne(id);
      queryClient.setQueryData(inboxListKey(unreadOnly), (data: Parameters<typeof markRowRead>[0]) => markRowRead(data, id, new Date().toISOString(), result.unread));
      setInboxUnread(queryClient, result.unread);
      await forgetOtherFilter(queryClient, unreadOnly);
      toast({ title: 'Notification marked read.', variant: 'success' });
    } catch (error) {
      toast({ title: 'The notification could not be marked read.', description: mutationErrorText(error), variant: 'destructive' });
    } finally {
      setPendingId(null);
    }
  }

  /**
   * "Mark all read" covers what existed when the first page was listed: the server's insertion
   * watermark, so a notification written later stays unread. The rows are then re-read rather
   * than guessed, because a page loaded later through "Load more" can hold newer rows.
   */
  async function markAll() {
    if (readThrough === null || markingAll) return;
    setMarkingAll(true);
    try {
      const result = await inboxApi.markAll(readThrough);
      setInboxUnread(queryClient, result.unread);
      await forgetOtherFilter(queryClient, unreadOnly);
      toast({ title: `${result.updated} notification(s) marked read.`, variant: 'success' });
      await rereadFirstPage(queryClient, unreadOnly);
    } catch (error) {
      toast({ title: 'Notifications could not be marked read.', description: mutationErrorText(error), variant: 'destructive' });
    } finally {
      setMarkingAll(false);
    }
  }

  return (
    <div className="grid gap-(--stack-gap)">
      <Section
        title="Notifications"
        testId="inbox-list"
        description={<span data-testid="inbox-unread-count">{`${unread} unread`}</span>}
        actions={(
          <>
            <Button asChild variant="outline" size="sm">
              {unreadOnly
                ? <Link to="/inbox" search={{}}>Show all</Link>
                : <Link to="/inbox" search={{ unread: 1 }}>Show unread only</Link>}
            </Button>
            <Button size="sm" disabled={!markAllEnabled(unread, readThrough) || markingAll} aria-busy={markingAll || undefined} onClick={() => { void markAll(); }}>
              {markingAll ? 'Marking…' : 'Mark all read'}
            </Button>
          </>
        )}
      >
        {list.isPending ? <PageSkeleton label="Loading notifications" /> : null}
        {list.isError && !list.data ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : null}
        {list.data ? (
          <div className="grid gap-3" aria-busy={list.isFetching || undefined}>
            {list.isError && !list.isFetchNextPageError ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : null}
            <InboxList notifications={notifications} unreadOnly={unreadOnly} pendingId={pendingId} onMarkRead={(notification) => { void markRead(notification); }} />
            {list.isFetchNextPageError ? <p role="alert" className="text-sm">{`More notifications could not load. ${mutationErrorText(list.error)}`}</p> : null}
            {list.hasNextPage ? (
              <div>
                <Button variant="outline" size="sm" disabled={list.isFetchingNextPage} aria-busy={list.isFetchingNextPage || undefined} onClick={() => { void list.fetchNextPage(); }}>
                  {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Section>
      <InboxPreferences />
    </div>
  );
}
