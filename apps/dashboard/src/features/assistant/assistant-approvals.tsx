import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApprovalItemCard, useApprovalDecisions } from '@/features/approvals/approval-item-card';
import { APPROVAL_FEED_LIST_LIMIT, approvalFeedFrom, pendingApprovalFeedQuery, refreshApprovalReads } from '@/features/approvals/approvals-model';

/**
 * Pending approvals as cards in the docked assistant pane, read from the unified approval feed (the
 * Approvals page's own cache entry). The pane only renders the items and forwards the owner's clicks to
 * the same confirmation flow as the Approvals page: Approve, Deny and Approve & Remember go through the
 * digest-bound BFF decision route with the session cookie and CSRF header, after a dialog that repeats
 * the digest. Nothing here is a page action, so the assistant model can read neither a decide action
 * nor trigger one; it only sees whatever the owner types.
 *
 * Empty renders nothing, so the chat keeps its room. A failed read says so, because it never means
 * nothing is waiting.
 */
export function AssistantApprovals() {
  const queryClient = useQueryClient();
  const query = useQuery({ ...pendingApprovalFeedQuery(), retry: false, refetchOnWindowFocus: true });
  const decisions = useApprovalDecisions(() => refreshApprovalReads(queryClient));
  const [collapsed, setCollapsed] = useState(false);
  const headingId = useId();
  const listId = useId();
  const feed = query.isPending || query.data === undefined ? undefined : approvalFeedFrom(query.data);
  const more = feed !== undefined && (feed.nextCursor !== null || feed.items.length >= APPROVAL_FEED_LIST_LIMIT);

  let content: ReactNode = null;
  if (!query.isPending && feed === undefined) {
    content = (
      <section aria-labelledby={headingId} className="shrink-0 border-t px-3 py-2" data-testid="assistant-approvals-unavailable">
        <h2 id={headingId} className="text-xs font-medium text-muted-foreground">Waiting on you</h2>
        <p className="text-sm">The approval inbox could not be loaded, so requests may be waiting.</p>
        <Button size="sm" variant="outline" className="mt-1" onClick={() => void query.refetch()}>Retry</Button>
      </section>
    );
  } else if (feed && feed.items.length > 0) {
    content = (
      <section aria-labelledby={headingId} className="flex max-h-[45%] shrink-0 flex-col border-t" data-testid="assistant-approvals">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <h2 id={headingId} className="text-xs font-medium text-muted-foreground">Waiting on you ({more ? `${feed.items.length}+` : feed.items.length})</h2>
          <Button size="sm" variant="ghost" className="h-7" aria-expanded={!collapsed} aria-controls={listId} onClick={() => setCollapsed((value) => !value)}>
            {collapsed ? 'Show' : 'Hide'}
          </Button>
        </div>
        {collapsed ? null : (
          <div id={listId} aria-busy={query.isFetching || undefined} className="grid min-h-0 gap-2 overflow-auto px-3 pb-3">
            <ul className="grid gap-2">
              {feed.items.map((item) => (
                <ApprovalItemCard key={item.approvalId} item={item} showKind className="p-3" busy={decisions.previewing === item.approvalId} onDecide={decisions.request} onRemember={decisions.remember} />
              ))}
            </ul>
            {more ? <p className="text-xs text-muted-foreground">Showing the {APPROVAL_FEED_LIST_LIMIT} newest pending requests; the Approvals page lists the rest.</p> : null}
          </div>
        )}
      </section>
    );
  }

  // The dialog stays mounted outside the list, so deciding the last card never unmounts it mid-flight.
  return (
    <>
      {content}
      {decisions.dialog}
    </>
  );
}
