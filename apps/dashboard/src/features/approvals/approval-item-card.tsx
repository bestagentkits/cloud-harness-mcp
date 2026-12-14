import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast-store';
import { ApiError } from '@/lib/api-client';
import { bffPath, bffQuery } from '@/lib/bff-query';
import { cn } from '@/lib/utils';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { type BadgeTone, StatusBadge } from '../shared/status-badge';
import { AdvisoryRiskBadge } from './advisory-risk-badge';
import {
  approvalAgentDetailFrom, approvalBundleEntryText, type ApprovalDiffPreview, APPROVAL_PREVIEW_WITHHELD_TEXT, approvalPreviewLineKind, approvalEditText, approvalFeedApi, approvalFeedErrorText, type ApprovalFeedItem, approvalItemHref, approvalItemIsDecidable,
  approvalItemIsRememberable, approvalItemKindLabel, approvalItemStateLabel, agentCommandText, type ApprovalRememberPreview, shortDigest
} from './approvals-model';

/**
 * One approval-feed item as a card, and the confirmation flow behind its buttons. Shared by the
 * Approvals page inbox and the docked assistant pane, so both send the same digest-bound BFF
 * request only after the owner confirms a dialog that repeats the digest.
 */

const TONES: Record<string, BadgeTone> = { Pending: 'warning', Approved: 'info', Denied: 'danger', Expired: 'neutral', 'Approved and used': 'success', Resolved: 'success' };

export type ApprovalDecisionRequest =
  | { mode: 'approve' | 'deny'; item: ApprovalFeedItem }
  | { mode: 'remember'; item: ApprovalFeedItem; preview: ApprovalRememberPreview };

/**
 * What a held agent call would do, read from the owner-only `GET /approvals/:id` only while it is open:
 * the redacted argv, the paths, the payload hash the decision binds and the edit's line counts.
 */
function AgentActionDetails({ item }: { item: ApprovalFeedItem }) {
  const query = useQuery({ ...bffQuery<unknown>(bffPath('approvals', item.approvalId)), retry: false });
  if (query.isPending) return <div role="status" aria-label="Loading details"><Skeleton className="h-12 w-full" /></div>;
  const detail = query.data === undefined ? undefined : approvalAgentDetailFrom(query.data);
  if (!detail) return <p className="text-sm text-muted-foreground" data-testid="approval-detail-unavailable">The details of this request could not be loaded.</p>;
  const edit = approvalEditText(detail.diff);
  const hiddenTokens = detail.commandTokenCount - detail.command.length;
  const hiddenPaths = detail.pathCount - detail.paths.length;
  const bundle = detail.bundle;
  const hiddenEntries = bundle ? bundle.entryCount - bundle.entries.length : 0;
  return (
    <dl className="grid gap-2 rounded-md border p-2 text-sm" data-testid="approval-detail">
      <div className="grid gap-0.5">
        <dt className="text-xs text-muted-foreground">Action</dt>
        <dd>{detail.actionClass} in <code className="font-mono">{detail.repository}</code>{detail.branch ? <> on <code className="font-mono">{detail.branch}</code></> : null}</dd>
      </div>
      {detail.command.length > 0 ? (
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Command (credentials redacted)</dt>
          <dd className="font-mono text-xs break-all" data-testid="approval-detail-command">
            {agentCommandText(detail.command)}{hiddenTokens > 0 ? ` … ${hiddenTokens} more ${hiddenTokens === 1 ? 'argument' : 'arguments'}` : ''}
          </dd>
        </div>
      ) : null}
      {bundle ? (
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Staged edits ({bundle.entryCount}), outside the checkout until approved</dt>
          <dd>
            <ul className="grid gap-0.5 text-xs" data-testid="approval-detail-bundle">
              {bundle.entries.map((entry, index) => (
                <li key={`${index}:${entry.path}`} className="grid gap-1">
                  <div className="flex flex-wrap gap-x-2 break-all">
                    <code className="font-mono">{entry.path}</code>
                    <span className="text-muted-foreground">{approvalBundleEntryText(entry)}</span>
                  </div>
                  {entry.preview ? <DiffPreview preview={entry.preview} path={entry.path} /> : null}
                </li>
              ))}
            </ul>
            {hiddenEntries > 0 ? <p className="text-xs text-muted-foreground">and {hiddenEntries} more</p> : null}
          </dd>
        </div>
      ) : detail.paths.length > 0 ? (
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Paths ({detail.pathCount})</dt>
          <dd>
            <ul className="grid gap-0.5 font-mono text-xs" data-testid="approval-detail-paths">
              {detail.paths.map((path, index) => <li key={`${index}:${path}`} className="break-all">{path}</li>)}
            </ul>
            {hiddenPaths > 0 ? <p className="text-xs text-muted-foreground">and {hiddenPaths} more</p> : null}
          </dd>
        </div>
      ) : null}
      {edit ? (
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Change</dt>
          <dd data-testid="approval-detail-edit">{edit}</dd>
        </div>
      ) : null}
      {detail.payloadHash ? (
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Payload hash</dt>
          <dd><code className="font-mono text-xs break-all">{detail.payloadHash}</code></dd>
        </div>
      ) : null}
    </dl>
  );
}

const LINE_STYLES = {
  hunk: 'text-muted-foreground',
  add: 'bg-success/10',
  remove: 'bg-destructive/10',
  context: ''
} as const;

/**
 * A staged edit's diff as the runner sent it: already redacted and bounded. Rendered as React text
 * nodes, so markup in a file shows as characters and is never interpreted; it lives only in this
 * query's memory cache and is never written to browser storage.
 */
function DiffPreview({ preview, path }: { preview: ApprovalDiffPreview; path: string }) {
  if (preview.state === 'withheld') {
    return <p className="text-muted-foreground" data-testid="approval-diff-withheld" data-reason={preview.reason}>{APPROVAL_PREVIEW_WITHHELD_TEXT[preview.reason]}</p>;
  }
  if (preview.text.length === 0) return <p className="text-muted-foreground" data-testid="approval-diff-empty">No line changes.</p>;
  return (
    <div className="grid gap-0.5">
      <pre
        className="max-h-64 overflow-auto rounded border bg-muted/40 p-1.5 font-mono text-[11px] leading-snug"
        aria-label={`Diff preview: ${path}`}
        data-testid="approval-diff-preview"
        tabIndex={0}
      >
        {preview.text.split('\n').map((line, index) => (
          <span key={index} className={cn('block whitespace-pre', LINE_STYLES[approvalPreviewLineKind(line)])}>{line || ' '}</span>
        ))}
      </pre>
      {preview.truncated ? <p className="text-muted-foreground" data-testid="approval-diff-truncated">Preview cut at the size limit; credentials were redacted first.</p> : null}
    </div>
  );
}

export function ApprovalItemCard({ item, busy, onDecide, onRemember, showKind = false, className }: {
  item: ApprovalFeedItem;
  busy: boolean;
  onDecide: (pending: ApprovalDecisionRequest) => void;
  onRemember: (item: ApprovalFeedItem) => void;
  /** Names the kind on the card, for lists that do not group by kind. */
  showKind?: boolean;
  className?: string;
}) {
  const label = approvalItemStateLabel(item);
  const href = approvalItemHref(item);
  const [open, setOpen] = useState(false);
  // The same item can show on the Approvals page and in the assistant pane at once, so the id is per card.
  const detailId = useId();
  return (
    <li className={cn('grid gap-2 rounded-lg border bg-card p-4', className)} data-testid="approval-item" data-approval-id={item.approvalId} data-kind={item.kind}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-1 min-w-0">
          <h3 className="text-sm font-semibold break-words">{item.title}</h3>
          {item.summary ? <p className="text-sm text-muted-foreground break-words">{item.summary}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <AdvisoryRiskBadge risk={item.risk} />
          <StatusBadge tone={TONES[label] ?? 'neutral'}>{label}</StatusBadge>
        </div>
      </div>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {showKind ? <span data-testid="approval-item-kind">{approvalItemKindLabel(item)}</span> : null}
        {item.workspaceId ? <span>Workspace <code className="font-mono">{item.workspaceId}</code></span> : null}
        <span>Requested {formatTime(item.createdAt, 'not reported')}</span>
        {item.expiresAt ? <span>Expires {formatTime(item.expiresAt, 'not reported')}</span> : null}
        {item.digest ? <span>Digest <code className="font-mono" title={item.digest}>{shortDigest(item.digest)}</code></span> : null}
      </p>
      {approvalItemIsDecidable(item) ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" aria-haspopup="dialog" aria-label={`Approve: ${item.title}`} onClick={() => onDecide({ mode: 'approve', item })}>Approve</Button>
          {approvalItemIsRememberable(item) ? (
            <Button size="sm" variant="outline" aria-haspopup="dialog" aria-label={`Approve and remember: ${item.title}`} disabled={busy} onClick={() => onRemember(item)}>
              {busy ? 'Preparing preview…' : 'Approve & remember'}
            </Button>
          ) : null}
          <Button size="sm" variant="outline" className="text-destructive" aria-haspopup="dialog" aria-label={`Deny: ${item.title}`} onClick={() => onDecide({ mode: 'deny', item })}>Deny</Button>
          {item.kind === 'agent_action' ? (
            <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={detailId} aria-label={`${open ? 'Hide' : 'Show'} details: ${item.title}`} onClick={() => setOpen((value) => !value)}>
              {open ? 'Hide details' : 'Details'}
            </Button>
          ) : null}
        </div>
      ) : href && item.state === 'PENDING' ? (
        // Activation and reauthorization items are acted on from their settings page; a document link,
        // because some of those pages are still served by the classic shell.
        <div><a className="text-sm font-medium underline underline-offset-2" href={href}>Open settings</a></div>
      ) : null}
      {open ? <div id={detailId}><AgentActionDetails item={item} /></div> : null}
    </li>
  );
}

/** The policy change Approve & Remember writes, exactly as the runner previewed it. */
function RememberDetails({ preview }: { preview: ApprovalRememberPreview }) {
  return (
    <div className="grid gap-2 rounded-md border p-2 text-sm" data-testid="remember-preview">
      <p className="font-medium">{preview.scopeWarning}</p>
      <dl className="grid gap-1">
        <dt className="text-xs text-muted-foreground">Changes ({preview.scope === 'project' ? `project ${preview.projectId ?? ''}` : 'task recipe pin'})</dt>
        {preview.changes.map((change) => (
          <dd key={change.path} className="font-mono text-xs break-all">{change.path}: {change.before ?? 'unset'} → {change.after ?? 'unset'}</dd>
        ))}
      </dl>
      {preview.weakenings.length > 0 ? (
        <div className="grid gap-1">
          <p className="text-xs text-muted-foreground">Weakenings you confirm</p>
          <ul className="list-disc ps-5" data-testid="remember-weakenings">{preview.weakenings.map((weakening) => <li key={weakening}>{weakening}</li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}

function copyFor(pending: ApprovalDecisionRequest) {
  const title = pending.item.title;
  const target = `Digest ${pending.item.digest ?? ''}`;
  if (pending.mode === 'remember') {
    return {
      title: `Approve and remember: ${title}?`,
      description: 'This approves the request once and writes the narrow policy rule below in the same audited change. Later matching actions run without asking you. Hard denies, mandatory approvals set globally and budgets still apply.',
      target, details: <RememberDetails preview={pending.preview} />, confirmLabel: 'Approve and write rule', pendingLabel: 'Saving…', destructive: false,
      success: `Approved and remembered: ${title}.`, failure: `${title} could not be approved and remembered`
    };
  }
  return pending.mode === 'approve'
    ? { title: `Approve: ${title}?`, description: 'Exactly the request with this digest is approved once. The policy is checked again when it runs. The decision is audited.', target, details: undefined, confirmLabel: 'Approve', pendingLabel: 'Approving…', destructive: false, success: `Approved: ${title}.`, failure: `${title} could not be approved` }
    : { title: `Deny: ${title}?`, description: 'The request is refused and nothing runs. The decision is audited.', target, details: undefined, confirmLabel: 'Deny', pendingLabel: 'Denying…', destructive: true, success: `Denied: ${title}.`, failure: `${title} could not be denied` };
}

/**
 * The decision flow for approval-feed cards: Approve and Deny open a confirmation that repeats the
 * digest; Approve & Remember first fetches the runner's policy preview and confirms its weakenings.
 * The decision is sent only from the dialog's confirm button, never from anything else, and a refused
 * decision (stale, already decided, expired) is explained and followed by `onDecided` to refresh.
 */
export function useApprovalDecisions(onDecided: () => Promise<unknown>): {
  request: (pending: ApprovalDecisionRequest) => void;
  remember: (item: ApprovalFeedItem) => void;
  previewing: string | undefined;
  /** Whether the confirmation is open; focus can move only once it closed. */
  open: boolean;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<ApprovalDecisionRequest | undefined>();
  const [previewing, setPreviewing] = useState<string | undefined>();
  const copy = pending ? copyFor(pending) : undefined;

  async function remember(item: ApprovalFeedItem) {
    setPreviewing(item.approvalId);
    try {
      setPending({ mode: 'remember', item, preview: await approvalFeedApi.rememberPreview(item) });
    } catch (error) {
      const text = error instanceof ApiError ? approvalFeedErrorText(error.code) : undefined;
      if (text) toast({ title: 'The policy preview could not be prepared', description: text, variant: 'destructive' });
      else reportActionError('The policy preview could not be prepared', error);
      void onDecided();
    } finally {
      setPreviewing(undefined);
    }
  }

  const dialog = (
    <ConfirmDialog
      open={pending !== undefined}
      onOpenChange={(open) => { if (!open) setPending(undefined); }}
      title={copy?.title ?? ''}
      description={copy?.description ?? ''}
      target={copy?.target ?? ''}
      details={copy?.details}
      confirmLabel={copy?.confirmLabel ?? ''}
      pendingLabel={copy?.pendingLabel ?? 'Working…'}
      destructive={copy?.destructive ?? true}
      onConfirm={async () => {
        if (!pending || !copy) return;
        if (pending.mode === 'remember') await approvalFeedApi.decide(pending.item, 'approve', pending.preview);
        else await approvalFeedApi.decide(pending.item, pending.mode);
        toast({ title: copy.success, variant: 'success' });
        await onDecided();
      }}
      onError={(error) => {
        const text = error instanceof ApiError ? approvalFeedErrorText(error.code) : undefined;
        if (copy && text) toast({ title: copy.failure, description: text, variant: 'destructive' });
        else if (copy) reportActionError(copy.failure, error);
        void onDecided();
      }}
    />
  );

  return { request: setPending, remember: (item) => void remember(item), previewing, open: pending !== undefined, dialog };
}
