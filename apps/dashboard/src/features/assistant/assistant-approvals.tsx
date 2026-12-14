import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApprovalItemCard, useApprovalDecisions } from '@/features/approvals/approval-item-card';
import { APPROVAL_FEED_LIST_LIMIT, approvalFeedFrom, pendingApprovalFeedQuery, refreshApprovalReads } from '@/features/approvals/approvals-model';
import { POLL_INTERVALS, pollingOptions } from '@/lib/query-client';

/** The region's accessible name; distinct from the Approvals page's own "Waiting on you" section. */
export const ASSISTANT_APPROVALS_LABEL = 'Assistant: waiting on you';

/**
 * Pending approvals as cards in the docked assistant pane, read from the unified approval feed (the
 * Approvals page's own cache entry). The pane only renders the items and forwards the owner's clicks to
 * the same confirmation flow as the Approvals page: Approve, Deny and Approve & Remember go through the
 * digest-bound BFF decision route with the session cookie and CSRF header, after a dialog that repeats
 * the digest. Nothing here is a page action, so the assistant model can read neither a decide action
 * nor trigger one; it only sees whatever the owner types.
 *
 * While the pane is open (`active`) the feed is polled at the standard interval, paused while the tab
 * is hidden, so a request raised meanwhile appears without a reload. Empty renders nothing, so the
 * chat keeps its room, except right after the owner decided the last card: a short focusable line
 * then takes focus, so it does not fall back to the page. A failed read says so, because it never
 * means nothing is waiting; a 401 also ends the session through the API client.
 */
export function AssistantApprovals({ active }: { active: boolean }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    ...pendingApprovalFeedQuery(), retry: false, refetchOnWindowFocus: true,
    ...(active ? pollingOptions(POLL_INTERVALS.standard) : {})
  });
  // Set by a decision; consumed once the dialog closed and focus was moved.
  const refocus = useRef(false);
  // Whether the owner just decided the last card; the line it shows is derived with `count`.
  const [cleared, setCleared] = useState(false);
  const decisions = useApprovalDecisions(async () => {
    await refreshApprovalReads(queryClient);
    setCleared(approvalFeedFrom(queryClient.getQueryData(pendingApprovalFeedQuery().queryKey))?.items.length === 0);
    refocus.current = true;
  });
  const [collapsed, setCollapsed] = useState(false);
  const headingId = useId();
  const listId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const clearedRef = useRef<HTMLParagraphElement>(null);
  const feed = query.isPending || query.data === undefined ? undefined : approvalFeedFrom(query.data);
  const count = feed?.items.length ?? 0;
  const more = feed !== undefined && (feed.nextCursor !== null || count >= APPROVAL_FEED_LIST_LIMIT);

  // The card that opened the dialog may be gone after the refresh, which would drop focus to the
  // page; move it to the list's heading, or to the "nothing is waiting" line after the last card.
  useEffect(() => {
    if (!refocus.current || decisions.open) return;
    refocus.current = false;
    requestAnimationFrame(() => {
      // Focus still in the closing dialog is about to be dropped; anywhere else, the owner moved it.
      const focused = document.activeElement;
      if (focused && focused !== document.body && focused.isConnected && !focused.closest('[role="alertdialog"]')) return;
      (headingRef.current ?? clearedRef.current)?.focus();
    });
  }, [decisions.open, count]);

  let content: ReactNode = null;
  if (!query.isPending && feed === undefined) {
    content = (
      <section aria-label={ASSISTANT_APPROVALS_LABEL} className="shrink-0 border-t px-3 py-2" data-testid="assistant-approvals-unavailable">
        <h2 className="text-xs font-medium text-muted-foreground">Waiting on you</h2>
        <p className="text-sm">The approval inbox could not be loaded, so requests may be waiting.</p>
        <Button size="sm" variant="outline" className="mt-1" onClick={() => void query.refetch()}>Retry</Button>
      </section>
    );
  } else if (feed && count > 0) {
    content = (
      <section aria-label={ASSISTANT_APPROVALS_LABEL} className="flex max-h-[45%] shrink-0 flex-col border-t" data-testid="assistant-approvals">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-xs font-medium text-muted-foreground outline-none">Waiting on you ({more ? `${count}+` : count})</h2>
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
  } else if (feed && cleared) {
    content = (
      <section aria-label={ASSISTANT_APPROVALS_LABEL} className="shrink-0 border-t px-3 py-2" data-testid="assistant-approvals-cleared">
        <p ref={clearedRef} tabIndex={-1} role="status" className="text-sm text-muted-foreground outline-none">Nothing is waiting on you.</p>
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
