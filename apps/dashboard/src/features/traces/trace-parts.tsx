import { Link } from '@tanstack/react-router';
import { StatusBadge } from '@/features/shared/status-badge';
import { type TraceSummary, traceStateLabel, traceStateTone } from './trace-model';

/**
 * A trace's state, plus a "partial" badge when its data is incomplete. The badge text keeps
 * the foreground colour; the tone colours only its border, tint and dot.
 */
export function TraceStateBadges({ trace }: { trace: Pick<TraceSummary, 'state' | 'coverage'> }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-status={trace.state}>
      <StatusBadge tone={traceStateTone(trace.state)}>{traceStateLabel(trace.state)}</StatusBadge>
      {trace.coverage === 'partial' ? <StatusBadge tone="warning">partial</StatusBadge> : null}
    </span>
  );
}

/** A link to one trace's page. */
export function TraceLink({ traceId, className }: { traceId: string; className?: string }) {
  return (
    <Link to="/traces/$traceId" params={{ traceId }} className={className ?? 'font-mono text-xs font-medium break-all hover:underline'}>
      {traceId}
    </Link>
  );
}
