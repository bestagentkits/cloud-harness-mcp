import { Link } from '@tanstack/react-router';
import type { RefObject } from 'react';
import { DetailList } from '@/components/data/detail-list';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { formatTime } from '../shared/format';
import { type BadgeTone, StatusBadge } from '../shared/status-badge';
import { type CodingReceipt, type CodingSummary, httpsHref, ID_PATTERNS, links, receiptOutcomeText } from './automations-model';

const DECISION_TONES: Record<string, BadgeTone> = { ALLOW: 'success', REQUIRE_APPROVAL: 'warning', DENY: 'danger' };
const DECISION_LABELS: Record<string, string> = { ALLOW: 'Allowed', REQUIRE_APPROVAL: 'Approval required', DENY: 'Denied' };

/** The policy project, as a link to its agent policy when the id is well formed. */
function ProjectPolicyLink({ projectId }: { projectId: string | null | undefined }) {
  const id = links.project(projectId);
  if (!id) return <span className="font-mono text-xs break-all">{projectId ?? '—'}</span>;
  return <Link to="/projects/$projectId/agent-policies" params={{ projectId: id }} className="font-mono text-xs break-all underline" aria-label={`Open the agent policy of project ${id}`}>{id}</Link>;
}

/** The trace a step or run recorded, as a router link to its trace page when the id is well formed. */
function TraceLink({ traceId }: { traceId: string | null | undefined }) {
  const id = links.trace(traceId);
  return id ? <Link className="font-mono text-xs underline" to="/traces/$traceId" params={{ traceId: id }} aria-label={`Open trace ${id}`}>{id}</Link> : <span className="text-muted-foreground">—</span>;
}

/**
 * The policy references a receipt was decided under: the global and project revisions, the
 * advisor evaluation when the gate consulted it, and the approval that let a held step run.
 */
function PolicyReferences({ action }: { action: CodingReceipt }) {
  const rows: Array<[string, string]> = [];
  if (action.globalRevisionId) rows.push(['Global revision', action.globalRevisionId]);
  if (action.projectRevisionId) rows.push(['Project revision', action.projectRevisionId]);
  if (action.decisionId) rows.push(['Advisor decision', action.decisionId]);
  const approval = action.outcome?.approvalId && ID_PATTERNS.approvalId.test(action.outcome.approvalId) ? action.outcome.approvalId : undefined;
  if (!rows.length && !approval) return <span className="text-muted-foreground">—</span>;
  return (
    <dl className="grid gap-0.5 text-xs">
      {rows.map(([label, value]) => <div key={label}><dt className="inline text-muted-foreground">{label}: </dt><dd className="inline font-mono break-all">{value}</dd></div>)}
      {approval ? <div><dt className="inline text-muted-foreground">Approval: </dt><dd className="inline"><Link className="font-mono break-all underline" to="/approvals">{approval}</Link></dd></div> : null}
    </dl>
  );
}

/** What the step touched: its command argv exactly as decided, or the paths. */
function ActionTarget({ action }: { action: CodingReceipt }) {
  if (action.command?.length) return <code className="font-mono text-xs break-all">{action.command.join(' ')}</code>;
  if (action.paths?.length) return <span className="font-mono text-xs break-all">{action.paths.slice(0, 3).join(', ')}{action.paths.length > 3 ? ` (+${action.paths.length - 3} more)` : ''}</span>;
  return <span className="text-muted-foreground">—</span>;
}

/**
 * A coding run: its publish phase, what was published, and the brokered actions' receipts,
 * newest first. Older receipts load a page at a time below the ones already shown.
 */
export function CodingSection({ coding, actions, headingRef, olderRef, older }: {
  coding: CodingSummary;
  actions: readonly CodingReceipt[];
  headingRef: RefObject<HTMLHeadingElement | null>;
  olderRef: RefObject<HTMLButtonElement | null>;
  older: { pending: boolean; load: () => void } | undefined;
}) {
  const prHref = httpsHref(coding.prUrl);
  const pr = coding.prNumber
    ? (prHref ? <a className="font-mono text-xs underline" href={prHref} target="_blank" rel="noopener noreferrer">#{coding.prNumber}</a> : <span className="font-mono text-xs">#{coding.prNumber}</span>)
    : 'Not opened';
  return (
    <section aria-labelledby="automation-coding-heading" className="grid gap-3" data-testid="automation-coding">
      <div className="grid gap-0.5">
        <h2 id="automation-coding-heading" ref={headingRef} tabIndex={-1} className="text-base font-semibold outline-none">Coding</h2>
        <p className="text-sm text-muted-foreground">The runner commits, pushes and opens the pull request itself after the agent finishes and verification passes. It never merges.</p>
      </div>
      <DetailList items={[
        { label: 'Phase', value: coding.phase, mono: true },
        { label: 'Policy project', value: <ProjectPolicyLink projectId={coding.projectId} /> },
        { label: 'Branch', value: coding.branch ?? 'Not created', mono: true },
        { label: 'Commit', value: coding.commitSha ?? 'None', mono: true },
        { label: 'Pull request', value: pr },
        { label: 'Trace', value: <TraceLink traceId={coding.traceId} /> }
      ]} />
      <DataTable<CodingReceipt>
        caption={`${actions.length} brokered actions`}
        rows={actions}
        rowKey={(action) => action.actionId}
        empty={<p className="text-center text-sm text-muted-foreground">No actions recorded yet.</p>}
        columns={[
          { id: 'time', header: 'Time', cell: (action) => <span className="whitespace-nowrap">{formatTime(action.createdAt)}</span> },
          { id: 'step', header: 'Step', cell: (action) => <span className="grid"><span className="font-mono text-xs">{action.step}</span><small className="font-mono text-xs text-muted-foreground">{action.origin} · {action.actionClass}</small></span> },
          { id: 'target', header: 'Command or paths', cell: (action) => <ActionTarget action={action} /> },
          {
            id: 'decision', header: 'Decision', cell: (action) => (
              <span className="grid justify-items-start gap-0.5">
                <StatusBadge tone={DECISION_TONES[action.decision] ?? 'neutral'}>{DECISION_LABELS[action.decision] ?? action.decision}</StatusBadge>
                <small className="font-mono text-xs break-all text-muted-foreground">{action.reasonCode}</small>
              </span>
            )
          },
          { id: 'policy', header: 'Policy', cell: (action) => <PolicyReferences action={action} /> },
          { id: 'state', header: 'State', cell: (action) => <span className="font-mono text-xs">{action.state}</span> },
          { id: 'outcome', header: 'Outcome', cell: (action) => <span className="font-mono text-xs break-all">{receiptOutcomeText(action.outcome) || '—'}</span> },
          { id: 'trace', header: 'Trace', cell: (action) => <TraceLink traceId={action.traceId} /> }
        ]}
      />
      {older ? (
        <div>
          <Button ref={olderRef} variant="outline" size="sm" disabled={older.pending} aria-busy={older.pending || undefined} onClick={older.load}>
            {older.pending ? 'Loading…' : 'Show older actions'}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
