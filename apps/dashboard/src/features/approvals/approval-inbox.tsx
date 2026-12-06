import { type UseQueryResult, useQuery } from '@tanstack/react-query';
import { InboxIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { EmptyState } from '@/components/feedback/empty-state';
import { ErrorState } from '@/components/feedback/error-state';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast-store';
import { ApiError } from '@/lib/api-client';
import { bffPath, bffQuery } from '@/lib/bff-query';
import { formatTime } from '../shared/format';
import { reportActionError } from '../shared/report-error';
import { Section } from '../shared/section';
import { type BadgeTone, StatusBadge } from '../shared/status-badge';
import {
  APPROVAL_FEED_LIST_LIMIT, approvalAgentDetailFrom, approvalBundleEntryText, approvalEditText, approvalFeedApi, approvalFeedErrorText, approvalFeedFrom, type ApprovalFeedItem, approvalItemHref, approvalItemIsDecidable,
  approvalItemIsRememberable, approvalItemStateLabel, agentCommandText, type ApprovalRememberPreview, groupApprovalItems, shortDigest
} from './approvals-model';

const TONES: Record<string, BadgeTone> = { Pending: 'warning', Approved: 'info', Denied: 'danger', Expired: 'neutral', 'Approved and used': 'success', Resolved: 'success' };

type Pending =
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
                <li key={`${index}:${entry.path}`} className="flex flex-wrap gap-x-2 break-all">
                  <code className="font-mono">{entry.path}</code>
                  <span className="text-muted-foreground">{approvalBundleEntryText(entry)}</span>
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

function ItemCard({ item, busy, onDecide, onRemember }: {
  item: ApprovalFeedItem;
  busy: boolean;
  onDecide: (pending: Pending) => void;
  onRemember: (item: ApprovalFeedItem) => void;
}) {
  const label = approvalItemStateLabel(item);
  const href = approvalItemHref(item);
  const [open, setOpen] = useState(false);
  const detailId = `approval-detail-${item.approvalId}`;
  return (
    <li className="grid gap-2 rounded-lg border bg-card p-4" data-testid="approval-item" data-approval-id={item.approvalId} data-kind={item.kind}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-1 min-w-0">
          <h3 className="text-sm font-semibold break-words">{item.title}</h3>
          {item.summary ? <p className="text-sm text-muted-foreground break-words">{item.summary}</p> : null}
        </div>
        <StatusBadge tone={TONES[label] ?? 'neutral'}>{label}</StatusBadge>
      </div>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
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

function copyFor(pending: Pending) {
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
 * Everything waiting on the owner, from the unified approval feed, grouped by kind. Unavailable and empty
 * are different states, so the page never says "nothing is waiting" when it could not ask.
 */
export function ApprovalInbox({ query, onDecided }: { query: UseQueryResult<unknown>; onDecided: () => Promise<unknown> }) {
  const [pending, setPending] = useState<Pending | undefined>();
  const [previewing, setPreviewing] = useState<string | undefined>();
  const feed = query.data === undefined ? undefined : approvalFeedFrom(query.data);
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
                {group.items.map((item) => <ItemCard key={item.approvalId} item={item} busy={previewing === item.approvalId} onDecide={setPending} onRemember={(target) => void remember(target)} />)}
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
    </Section>
  );
}
