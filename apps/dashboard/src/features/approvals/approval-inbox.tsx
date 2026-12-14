import type { UseQueryResult } from '@tanstack/react-query';
import { InboxIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyState } from '@/components/feedback/empty-state';
import { ErrorState } from '@/components/feedback/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Section } from '../shared/section';
import { ApprovalItemCard, useApprovalDecisions } from './approval-item-card';
import { APPROVAL_FEED_LIST_LIMIT, approvalFeedFrom, groupApprovalItems } from './approvals-model';

/**
 * Everything waiting on the owner, from the unified approval feed, grouped by kind. Unavailable and empty
 * are different states, so the page never says "nothing is waiting" when it could not ask.
 */
export function ApprovalInbox({ query, onDecided }: { query: UseQueryResult<unknown>; onDecided: () => Promise<unknown> }) {
  const decisions = useApprovalDecisions(onDecided);
  const feed = query.data === undefined ? undefined : approvalFeedFrom(query.data);

  let body: ReactNode;
  if (query.isPending) {
    body = <div role="status" aria-label="Loading approvals"><Skeleton className="h-24 w-full" /></div>;
  } else if (feed === undefined) {
    body = (
      <div className="grid gap-2" data-testid="approval-inbox-unavailable">
        <p className="text-sm">The approval inbox could not be loaded, so requests may be waiting.</p>
        <ErrorState error={query.error ?? new Error('unreadable')} onRetry={() => query.refetch()} />
      </div>
    );
  } else {
    const groups = groupApprovalItems(feed.items);
    body = groups.length === 0
      ? <EmptyState icon={InboxIcon} title="Nothing is waiting on you." description="Agent actions, privilege requests, package plans, activation and reconnect requests appear here while they wait for you." />
      : (
        <>
          {groups.map((group) => (
            <div key={group.kind} className="grid gap-2" data-testid={`approval-group-${group.kind}`}>
              <h3 className="text-sm font-semibold text-muted-foreground">{group.label} ({group.items.length})</h3>
              <ul className="grid gap-2">
                {group.items.map((item) => <ApprovalItemCard key={item.approvalId} item={item} busy={decisions.previewing === item.approvalId} onDecide={decisions.request} onRemember={decisions.remember} />)}
              </ul>
            </div>
          ))}
          {feed.nextCursor || feed.items.length >= APPROVAL_FEED_LIST_LIMIT
            ? <p className="text-xs text-muted-foreground">Showing the {APPROVAL_FEED_LIST_LIMIT} newest pending requests; decide some to see older ones.</p>
            : null}
        </>
      );
  }

  return (
    <Section title="Waiting on you" testId="approval-inbox" description="Every request that waits for your decision, in one list. Details for each kind follow below.">
      <div aria-busy={query.isFetching || undefined} className="grid gap-3">{body}</div>
      {decisions.dialog}
    </Section>
  );
}
