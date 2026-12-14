import type { BadgeTone as StatusTone } from '@/features/shared/status-badge';
import { TRACE_STATES, type TraceFilters, type TraceState, type TraceWindow } from './trace-search';

export { PROFILE_FILTER_MAX, TRACE_STATES, TRACE_WINDOWS, type TraceFilters, type TraceState, type TraceWindow } from './trace-search';

/**
 * Agent traces as the Dashboard BFF projects them (`apps/api/src/dashboard-traces-router.ts`
 * re-parses every runner answer with the strict public schemas in
 * `packages/contracts/src/agent-traces-api.ts`). A figure the runner did not observe is
 * `null` in the contract and reads "unknown" here, never 0.
 *
 * The helpers mirror the classic owner (`apps/api/dashboard/dashboard-traces.js`) so both
 * shells format, filter and page a trace list the same way.
 */

export const UNKNOWN = 'unknown';
export const TRACE_EXPORT_FORMATS = [{ format: 'json', label: 'JSON' }, { format: 'csv', label: 'CSV' }, { format: 'otlp-json', label: 'OTLP JSON' }] as const;
export type TraceExportFormat = (typeof TRACE_EXPORT_FORMATS)[number]['format'];

/** Rows per list page, as the classic page read them. */
export const TRACE_PAGE_SIZE = 50;
/** "Load more" stops after this many pages (500 rows); narrower filters reach older traces. */
export const TRACE_MAX_PAGES = 10;
/** Rows of the agent detail panel, as the classic panel read them. */
export const AGENT_PANEL_LIMIT = 10;
/** Spans read for one waterfall: four pages of the largest span page. */
export const SPAN_PAGE_SIZE = 500;
export const MAX_SPAN_PAGES = 4;

const TRACE_ID = /^trc_[a-z2-7]{26}$/;
const WINDOW_MS: Record<TraceWindow, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000 };

export type TraceTokens = { prompt?: number | null; cacheRead?: number | null; cacheWrite?: number | null; output?: number | null; reasoning?: number | null };
export type TraceLatency = { samples?: number | null; p50Ms?: number | null; p95Ms?: number | null };

export type TraceSummary = {
  traceId: string;
  agentId: string;
  workspaceId: string;
  generation: number;
  runId?: string | null;
  parentTraceId?: string | null;
  workflowId?: string | null;
  profileId?: string | null;
  profileRevisionId?: string | null;
  state: string;
  finishReason?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number | null;
  tokens?: TraceTokens;
  requests?: number | null;
  requestsWithoutUsage?: number | null;
  costMicros?: number | null;
  costProvenance?: string | null;
  coverage?: 'full' | 'partial';
  spanCount?: number;
  truncated?: boolean;
  reconciliationStatus?: string | null;
  expiresAt?: string | null;
};

export type TraceReconciliation = {
  status: string;
  reasons?: string[];
  toleranceMicros?: number | null;
  ledger?: { inputTokens?: number; outputTokens?: number; costMicros?: number } | null;
  spans?: { inputTokens?: number; outputTokens?: number; costMicros?: number };
  gateway?: { promptTokens?: number; outputTokens?: number; requests?: number; requestsWithoutUsage?: number; costMicros?: number } | null;
};

export type TraceDetail = TraceSummary & {
  reconciliation?: TraceReconciliation;
  modelCalls?: number | null;
  toolCalls?: number | null;
  errors?: number | null;
  modelLatency?: TraceLatency;
  ttft?: TraceLatency;
};

export type TraceSpan = {
  spanSeq: number;
  spanId: string;
  parentSpanId?: string | null;
  kind: string;
  name: string;
  state: string;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number | null;
  ttftMs?: number | null;
  tokens?: { prompt?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null };
  costMicros?: number | null;
  attributes?: Record<string, string | number | boolean | null>;
  inputDigest?: string | null;
  errorClass?: string | null;
};

export type TraceCohort = { profileId?: string | null; traces?: number; status?: string; modelLatency?: TraceLatency | null; ttft?: TraceLatency | null };

export type TraceListSummary = {
  traces?: number;
  tokens?: TraceTokens;
  costMicros?: number | null;
  unknownCostTraces?: number;
  errorTraces?: number;
  partialTraces?: number;
  unreconciledTraces?: number;
  modelLatency?: TraceLatency;
  ttft?: TraceLatency;
  cohorts?: TraceCohort[];
  sampled?: boolean;
};

export type TraceList = { traces: TraceSummary[]; summary: TraceListSummary | null; nextCursor: string | null };

const known = (value: unknown): value is number | string => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));

/** A count, or "unknown" when the runner did not observe it. */
export function traceCount(value: unknown): string {
  return known(value) ? Number(value).toLocaleString('en-US') : UNKNOWN;
}

/** Micro-dollars as dollars, or "unknown". */
export function traceCost(micros: unknown): string {
  if (!known(micros)) return UNKNOWN;
  const dollars = Number(micros) / 1_000_000;
  return `$${dollars.toFixed(dollars !== 0 && dollars < 0.01 ? 6 : 2)}`;
}

/** Milliseconds as a short duration, or "unknown". */
export function traceDuration(ms: unknown): string {
  if (!known(ms)) return UNKNOWN;
  const value = Number(ms);
  if (value < 1_000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1_000).toFixed(1)} s`;
  return `${(value / 60_000).toFixed(1)} min`;
}

/** p50 and p95, or "unknown" when no timed sample exists. */
export function traceLatency(value: TraceLatency | null | undefined): string {
  if (!value || !known(value.samples) || Number(value.samples) === 0) return UNKNOWN;
  return `p50 ${traceDuration(value.p50Ms)} · p95 ${traceDuration(value.p95Ms)}`;
}

const STATE_LABELS: Record<TraceState, string> = {
  RUNNING: 'Running', COMPLETED: 'Completed', FAILED: 'Failed', CANCELLED: 'Cancelled',
  TIMED_OUT: 'Timed out', EXPIRED: 'Lease expired', INCOMPLETE: 'Incomplete'
};
const STATE_TONES: Record<TraceState, StatusTone> = {
  RUNNING: 'info', COMPLETED: 'success', FAILED: 'danger', CANCELLED: 'neutral', TIMED_OUT: 'danger', EXPIRED: 'danger', INCOMPLETE: 'warning'
};
const SPAN_STATE_TONES: Record<string, StatusTone> = { OPEN: 'info', OK: 'success', ERROR: 'danger', UNKNOWN: 'warning' };

const isTraceState = (state: unknown): state is TraceState => typeof state === 'string' && (TRACE_STATES as readonly string[]).includes(state);

export function traceStateLabel(state: unknown): string {
  return isTraceState(state) ? STATE_LABELS[state] : UNKNOWN;
}

export function traceStateTone(state: unknown): StatusTone {
  return isTraceState(state) ? STATE_TONES[state] : 'neutral';
}

export function spanStateTone(state: unknown): StatusTone {
  return SPAN_STATE_TONES[String(state)] ?? 'neutral';
}

export const isRunningTrace = (trace: { state?: unknown } | null | undefined): boolean => trace?.state === 'RUNNING';

/** The download URL of one export format. Only a valid trace id and a fixed format reach it. */
export function traceExportHref(traceId: string, format: string): string | undefined {
  if (!TRACE_ID.test(traceId) || !TRACE_EXPORT_FORMATS.some((entry) => entry.format === format)) return undefined;
  return `/dashboard/api/v1/traces/${encodeURIComponent(traceId)}/export?format=${encodeURIComponent(format)}`;
}

/**
 * The lower bound of a filter set's time window, or undefined for "any time". A list computes
 * it once and reuses it for every later page and poll: the runner binds a cursor to the exact
 * filters it was issued for, so a bound recomputed from a moving clock would invalidate it.
 */
export function traceWindowSince(filters: TraceFilters, now: number = Date.now()): string | undefined {
  return filters.window ? new Date(now - WINDOW_MS[filters.window]).toISOString() : undefined;
}

/**
 * The list query for a filter set. Without a cursor the first page asks for the KPI summary
 * (the BFF default, so the parameter is left out); later pages and polls send
 * `includeSummary=false`, as the classic page did.
 */
export function traceListParams(filters: TraceFilters, { since, cursor, summary = false, limit = TRACE_PAGE_SIZE }: { since?: string | undefined; cursor?: string | undefined; summary?: boolean; limit?: number } = {}) {
  return {
    state: filters.state,
    profileId: filters.profileId,
    agentId: filters.agentId,
    workspaceId: filters.workspaceId,
    since,
    cursor,
    limit,
    includeSummary: summary && !cursor ? undefined : 'false'
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The list projection, tolerating a missing field. */
export function traceListOf(body: unknown): TraceList {
  const data = record(record(body).data);
  const traces = Array.isArray(data.traces) ? data.traces.filter((trace): trace is TraceSummary => typeof record(trace).traceId === 'string') : [];
  const summary = data.summary && typeof data.summary === 'object' ? data.summary as TraceListSummary : null;
  return { traces, summary, nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null };
}

export function traceDetailOf(body: unknown): TraceDetail | undefined {
  const trace = record(record(body).data).trace;
  return trace && typeof record(trace).traceId === 'string' ? trace as TraceDetail : undefined;
}

export type SpanRow = { span: TraceSpan; depth: number };

/**
 * Orders spans as a tree: each span follows its parent, children by start time. A span whose
 * parent is missing (truncated or not yet written) is placed at the root, and a cycle cannot
 * loop. Depth is capped at 6 so a deep chain stays readable.
 */
export function buildSpanTree(spans: readonly TraceSpan[]): SpanRow[] {
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const children = new Map<string, TraceSpan[]>();
  const roots: TraceSpan[] = [];
  for (const span of spans) {
    const parent = span.parentSpanId && span.parentSpanId !== span.spanId && byId.has(span.parentSpanId) ? span.parentSpanId : null;
    if (parent === null) roots.push(span);
    else children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  // A span without a parseable start sorts after its timed siblings; ties fall back to the span sequence.
  const startOf = (span: TraceSpan) => {
    const start = Date.parse(span.startedAt ?? '');
    return Number.isFinite(start) ? start : Number.POSITIVE_INFINITY;
  };
  const order = (list: readonly TraceSpan[]) => [...list].sort((left, right) => {
    const byStart = startOf(left) - startOf(right);
    return (Number.isNaN(byStart) ? 0 : byStart) || left.spanSeq - right.spanSeq;
  });
  const rows: SpanRow[] = [];
  const seen = new Set<string>();
  const visit = (span: TraceSpan, depth: number) => {
    if (seen.has(span.spanId)) return;
    seen.add(span.spanId);
    rows.push({ span, depth });
    for (const child of order(children.get(span.spanId) ?? [])) visit(child, Math.min(depth + 1, 6));
  };
  for (const root of order(roots)) visit(root, 0);
  // Anything left (only reachable through a cycle) is still listed, at the root.
  for (const span of spans) if (!seen.has(span.spanId)) visit(span, 0);
  return rows;
}

export type WaterfallBar = SpanRow & { x: number; width: number; open: boolean };

/**
 * Places each span on the trace's time axis (0 to 1000). A span without an end (open or
 * unknown) draws to the end of the axis and is marked `open`, so it reads dashed.
 */
export function waterfallBars(trace: { startedAt?: string | null; endedAt?: string | null } | null | undefined, spans: readonly TraceSpan[]): WaterfallBar[] {
  const starts = spans.map((span) => Date.parse(span.startedAt ?? '')).filter(Number.isFinite);
  const ends = spans.map((span) => Date.parse(span.endedAt ?? '')).filter(Number.isFinite);
  const traceStart = Math.min(...starts, Date.parse(trace?.startedAt ?? '') || Infinity);
  const traceEnd = Math.max(...ends, ...starts, Date.parse(trace?.endedAt ?? '') || -Infinity);
  const axis = Math.max(1, traceEnd - traceStart);
  const position = (value: number) => Math.max(0, Math.min(1000, Math.round(((value - traceStart) / axis) * 1000)));
  return buildSpanTree(spans).map((row) => {
    const start = Date.parse(row.span.startedAt ?? '');
    const end = Date.parse(row.span.endedAt ?? '');
    const from = Number.isFinite(start) ? position(start) : 0;
    const open = !Number.isFinite(end);
    const width = Math.max(4, (open ? 1000 : position(end)) - from);
    return { ...row, x: Math.min(from, 1000 - width), width, open };
  });
}

/** The short facts line under one span: tokens, cost, TTFT, retries, error class, input digest. */
export function spanFacts(span: TraceSpan): string[] {
  const facts: string[] = [];
  if (span.kind === 'model_call' || span.kind === 'gateway') {
    facts.push(`${traceCount(span.tokens?.prompt)} in · ${traceCount(span.tokens?.output)} out`);
    facts.push(traceCost(span.costMicros));
    if (span.kind === 'model_call') facts.push(`TTFT ${traceDuration(span.ttftMs)}`);
  }
  if (span.attributes?.retry_count) facts.push(`${traceCount(span.attributes.retry_count)} retry`);
  if (span.attributes?.usage_missing) facts.push('usage missing');
  if (span.errorClass) facts.push(`error: ${span.errorClass}`);
  if (span.inputDigest) facts.push(`input ${String(span.inputDigest).slice(0, 19)}…`);
  return facts;
}

/**
 * The live refresh budget of one trace view, as the classic poller's `POLL_MAX_ATTEMPTS`:
 * 120 refreshes (10 minutes at the live interval) after the view mounted. A run that is still
 * going after that keeps its last rows until the operator reloads.
 */
export const TRACE_POLL_MAX_REFRESHES = 120;

/** Whether a live view may refresh again: `reads` is its query's data update count now, `atMount` the count when the view mounted. */
export function tracePollAllowed(reads: number, atMount: number): boolean {
  return reads - atMount < TRACE_POLL_MAX_REFRESHES;
}

/** The message for a list read that failed while paging further. */
export function loadMoreError(error: unknown): string {
  const code = record(error).code;
  if (code === 'trace_expired') return 'Older traces were removed by retention. Reload the list.';
  if (code === 'invalid_input') return 'This trace page is out of date. Reload the list.';
  return 'More traces could not load.';
}
