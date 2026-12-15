import { StatusBadge } from '@/features/shared/status-badge';
import { cn } from '@/lib/utils';
import { spanFacts, spanStateTone, type TraceSpan, traceDuration, waterfallBars } from './trace-model';

const DEPTH_INDENT = ['pl-0', 'pl-3', 'pl-6', 'pl-9', 'pl-12', 'pl-15', 'pl-18'] as const;
const BAR_FILL: Record<string, string> = { OPEN: 'fill-info', OK: 'fill-success', ERROR: 'fill-destructive', UNKNOWN: 'fill-warning' };

/**
 * The span waterfall: one row per span in tree order, each with a bar on the trace's time
 * axis. Bars are SVG geometry attributes, never inline styles, so the Dashboard's
 * `style-src` policy holds. A span without an end draws dashed to the end of the axis.
 */
export function TraceWaterfall({ trace, spans, label = 'Span waterfall' }: {
  trace: { startedAt?: string | null; endedAt?: string | null } | null | undefined;
  spans: readonly TraceSpan[];
  label?: string;
}) {
  if (!spans.length) return <p className="text-sm text-muted-foreground">No spans were recorded for this trace.</p>;
  return (
    <ol aria-label={label} className="grid gap-1" data-testid="trace-waterfall">
      {waterfallBars(trace, spans).map(({ span, depth, x, width, open }) => {
        const facts = spanFacts(span);
        return (
          <li key={span.spanId} data-span-id={span.spanId} data-depth={depth} className="grid gap-1 border-b py-1.5 last:border-b-0 md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:items-center md:gap-3">
            <div className={cn('grid min-w-0 gap-0.5', DEPTH_INDENT[depth])}>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="truncate font-mono text-xs">{span.name}</span>
                <StatusBadge tone={spanStateTone(span.state)}>{String(span.state).toLowerCase()}</StatusBadge>
              </div>
              <span className="text-xs text-muted-foreground">{span.kind.replaceAll('_', ' ')} · {traceDuration(span.durationMs)}</span>
            </div>
            <div className="grid min-w-0 gap-0.5">
              <svg viewBox="0 0 1000 12" preserveAspectRatio="none" role="img" aria-label={`${span.name}: ${traceDuration(span.durationMs)}${open ? ', still open or unknown' : ''}`} className="h-3 w-full rounded-sm bg-muted">
                <rect
                  x={x} y={1} width={width} height={10} rx={2}
                  className={cn(BAR_FILL[span.state] ?? 'fill-muted-foreground', open && 'fill-transparent stroke-info')}
                  strokeWidth={open ? 1.5 : undefined}
                  strokeDasharray={open ? '6 4' : undefined}
                  vectorEffect={open ? 'non-scaling-stroke' : undefined}
                />
              </svg>
              {facts.length ? <p className="text-xs break-all text-muted-foreground">{facts.join(' · ')}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
