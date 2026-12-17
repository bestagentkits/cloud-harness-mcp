import { useCallback, useEffect, useState } from 'react';
import { Section } from '@/components/data/section';
import { StatusBadge } from '@/components/data/status-badge';
import { Button } from '@/components/ui/button';
import { apiClient } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { POLL_INTERVALS } from '@/lib/query-client';
import { type LifecycleReceipt, isFinalReceiptState, receiptStateDescription, receiptTone, receiptsFromResponse } from './agent-model';

/** How many consecutive failed replays stop the follow until the operator checks again. */
const MAX_FOLLOW_FAILURES = 3;
const PREVIEW_MAX = 120;

/**
 * One lifecycle command sent from this page. The replay request is the exact request that
 * created it (same path, body and idempotency key), so following a receipt never sends the
 * command twice. It lives in memory for this page only, never in browser storage.
 */
export type ReceiptRecord = {
  id: string;
  kind: 'message' | 'cancel';
  agentId: string;
  label: string;
  path: string;
  body: Record<string, unknown>;
  sentAt: number;
  checkedAt: number;
  receipts: LifecycleReceipt[];
  failures: number;
};

export type RecordReceipt = (record: Omit<ReceiptRecord, 'id' | 'checkedAt' | 'failures' | 'receipts'>, response: unknown) => void;

export function receiptPreview(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX)}…` : flat;
}

function followed(record: ReceiptRecord): boolean {
  // A cancel with no receipt had no live run to cancel; there is nothing to follow.
  return record.receipts.some((receipt) => !isFinalReceiptState(receipt.state)) && record.failures < MAX_FOLLOW_FAILURES;
}

/** Owns the receipts sent from one agent detail page and the follow of every non-final one. */
export function useReceiptLog(): { records: ReceiptRecord[]; add: RecordReceipt; update: (id: string, change: Partial<ReceiptRecord>) => void } {
  const [records, setRecords] = useState<ReceiptRecord[]>([]);
  const add = useCallback<RecordReceipt>((record, response) => {
    const now = Date.now();
    const entry: ReceiptRecord = { ...record, id: `${now}-${Math.random().toString(36).slice(2)}`, checkedAt: now, failures: 0, receipts: receiptsFromResponse(record.kind, record.agentId, response) };
    setRecords((current) => [entry, ...current]);
  }, []);
  const update = useCallback((id: string, change: Partial<ReceiptRecord>) => {
    setRecords((current) => current.map((record) => (record.id === id ? { ...record, ...change } : record)));
  }, []);
  return { records, add, update };
}

/** Replays one record's request after the live interval while any of its receipts is not final. */
function ReceiptFollower({ record, update }: { record: ReceiptRecord; update: (id: string, change: Partial<ReceiptRecord>) => void }) {
  const active = followed(record);
  useEffect(() => {
    if (!active) return undefined;
    let stopped = false;
    const timer = window.setTimeout(() => {
      apiClient.request<{ data?: unknown }>(record.path, { method: 'POST', body: record.body })
        .then((envelope) => {
          if (!stopped) update(record.id, { receipts: receiptsFromResponse(record.kind, record.agentId, envelope?.data), checkedAt: Date.now(), failures: 0 });
        })
        .catch(() => {
          if (!stopped) update(record.id, { checkedAt: Date.now(), failures: record.failures + 1 });
        });
    }, POLL_INTERVALS.live);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, record, update]);
  return null;
}

export function AgentReceipts({ log }: { log: ReturnType<typeof useReceiptLog> }) {
  if (log.records.length === 0) return null;
  return (
    <Section title="Command receipts" id="agent-receipts" description="Messages and cancels sent from this page. A receipt that is not final is checked again by replaying the same request, which never sends it twice.">
      <ul className="grid gap-3" aria-label="Command receipts">
        {log.records.map((record) => (
          <li key={record.id} className="grid gap-1 rounded-md border p-3 text-sm">
            <ReceiptFollower record={record} update={log.update} />
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium break-words">{record.label}</span>
              <span className="text-xs text-muted-foreground">
                Sent <time dateTime={new Date(record.sentAt).toISOString()}>{formatDateTime(new Date(record.sentAt).toISOString())}</time>
                {' · '}checked <time dateTime={new Date(record.checkedAt).toISOString()}>{formatDateTime(new Date(record.checkedAt).toISOString())}</time>
              </span>
            </div>
            {record.receipts.length === 0
              ? <p className="text-muted-foreground">{record.kind === 'cancel' ? 'No cancel receipt: no affected agent had a live run, or the workspace record capacity is exhausted.' : 'No receipt state was returned.'}</p>
              : (
                <ul className="grid gap-1">
                  {record.receipts.map((receipt) => (
                    <li key={receipt.agentId} className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={receipt.state} tone={receiptTone(receipt.state)} />
                      {record.kind === 'cancel' ? <code className="text-xs">{receipt.agentId}</code> : null}
                      <span className="text-muted-foreground">
                        {isFinalReceiptState(receipt.state) ? 'Final. ' : 'Not final. '}{receiptStateDescription(receipt.state)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            {record.failures >= MAX_FOLLOW_FAILURES && record.receipts.some((receipt) => !isFinalReceiptState(receipt.state)) ? (
              <div className="flex flex-wrap items-center gap-2" role="status">
                <span className="text-muted-foreground">Checking this receipt failed, so following it stopped.</span>
                <Button variant="outline" size="sm" onClick={() => log.update(record.id, { failures: 0 })}>Check again</Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}
