import { Section } from '@/components/data/section';
import { StatusBadge } from '@/components/data/status-badge';
import { Button } from '@/components/ui/button';
import { formatDateTime } from '@/lib/format';
import {
  type CommandReceipt, type ReceiptFollow, hasOpenReceipts, isFinalReceiptState, receiptFollowWithinCap, receiptStateDescription, receiptTone
} from './agent-model';

/**
 * Whether open receipts are still followed. Pure: it counts the agent detail reads since the
 * follow (re)started from the query's own update count, and the time from the query's last
 * update, so a receipt that never settles (including an unknown state) stops at the cap.
 * Following only re-reads the agent (a GET); it never re-sends a message or a cancel.
 */
export function receiptFollowState(
  receipts: readonly CommandReceipt[] | undefined,
  follow: ReceiptFollow,
  query: { dataUpdateCount: number; dataUpdatedAt: number }
): { polling: boolean; capped: boolean } {
  if (!hasOpenReceipts(receipts)) return { polling: false, capped: false };
  const within = receiptFollowWithinCap({ startedAt: follow.startedAt, reads: query.dataUpdateCount - follow.reads }, query.dataUpdatedAt);
  return { polling: within, capped: !within };
}

function receiptLabel(receipt: CommandReceipt): string {
  if (receipt.kind === 'cancel') return 'Cancel';
  return receipt.mode === 'followUp' ? 'Follow-up message' : 'Steering message';
}

export function AgentReceipts({ receipts, capped, onCheckAgain }: { receipts: readonly CommandReceipt[] | undefined; capped: boolean; onCheckAgain: () => void }) {
  if (!receipts || receipts.length === 0) return null;
  return (
    <Section title="Command receipts" id="agent-receipts" description="Your most recent messages and cancels for this agent, as the runner recorded them. Not-final receipts are refreshed by re-reading the agent; nothing is sent again.">
      <ul className="grid gap-2" aria-label="Command receipts">
        {receipts.map((receipt) => (
          <li key={`${receipt.kind}-${receipt.generation}-${receipt.createdAt}-${receipt.state}`} className="grid gap-1 rounded-md border p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{receiptLabel(receipt)}</span>
                <StatusBadge status={receipt.state} tone={receiptTone(receipt.state)} />
                <span className="text-xs text-muted-foreground">run {receipt.generation}</span>
              </span>
              <span className="text-xs text-muted-foreground">
                Sent <time dateTime={receipt.createdAt}>{formatDateTime(receipt.createdAt)}</time>
                {' · '}updated <time dateTime={receipt.updatedAt}>{formatDateTime(receipt.updatedAt)}</time>
              </span>
            </div>
            <p className="text-muted-foreground">
              {isFinalReceiptState(receipt.state) ? 'Final. ' : 'Not final. '}{receiptStateDescription(receipt.state)}
            </p>
            {receipt.reason ? <p className="break-words"><span className="font-medium">Reason: </span>{receipt.reason}</p> : null}
          </li>
        ))}
      </ul>
      {capped ? (
        <div className="mt-3 flex flex-wrap items-center gap-2" role="status">
          <span className="text-sm text-muted-foreground">Some receipts are still not final; automatic refresh stopped.</span>
          <Button variant="outline" size="sm" onClick={onCheckAgain}>Check again</Button>
        </div>
      ) : null}
    </Section>
  );
}
