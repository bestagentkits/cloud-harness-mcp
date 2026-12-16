import { describe, expect, it } from 'vitest';
import {
  buildSpanTree, loadMoreError, spanFacts, traceCost, traceCount, traceDetailOf, traceDuration, traceExportHref, traceLatency,
  TRACE_POLL_MAX_REFRESHES, traceListOf, traceListParams, tracePollAllowed, traceStateLabel, traceStateTone, type TraceSpan, traceWindowSince,
  waterfallBars
} from './trace-model';
import { traceFilterKey } from './trace-search';

const traceId = `trc_${'a'.repeat(26)}`;

const span = (seq: number, overrides: Partial<TraceSpan> = {}): TraceSpan => ({
  spanSeq: seq, spanId: `spn_${String(seq).padStart(16, '0')}`, parentSpanId: null, kind: 'model_call', name: 'model.call', state: 'OK',
  startedAt: '2026-10-19T10:00:00.000Z', endedAt: '2026-10-19T10:00:05.000Z', durationMs: 5_000, ttftMs: null,
  tokens: { prompt: null, output: null, cacheRead: null, cacheWrite: null }, costMicros: null, attributes: {}, inputDigest: null, errorClass: null,
  ...overrides
});

describe('trace formatting', () => {
  it('shows an unobserved figure as unknown instead of zero', () => {
    expect(traceCount(null)).toBe('unknown');
    expect(traceCount(undefined)).toBe('unknown');
    expect(traceCount(0)).toBe('0');
    expect(traceCount(12_345)).toBe('12,345');
    expect(traceCost(null)).toBe('unknown');
    expect(traceCost(0)).toBe('$0.00');
    expect(traceCost(12)).toBe('$0.000012');
    expect(traceCost(2_500_000)).toBe('$2.50');
    expect(traceDuration(undefined)).toBe('unknown');
    expect(traceDuration(420)).toBe('420 ms');
    expect(traceDuration(1_500)).toBe('1.5 s');
    expect(traceDuration(90_000)).toBe('1.5 min');
  });

  it('shows percentiles only when timed samples exist', () => {
    expect(traceLatency({ samples: 2, p50Ms: 100, p95Ms: 900 })).toBe('p50 100 ms · p95 900 ms');
    expect(traceLatency({ samples: 0, p50Ms: null, p95Ms: null })).toBe('unknown');
    expect(traceLatency(null)).toBe('unknown');
  });

  it('labels every state and reads an unknown one as unknown', () => {
    expect(traceStateLabel('EXPIRED')).toBe('Lease expired');
    expect(traceStateLabel('TIMED_OUT')).toBe('Timed out');
    expect(traceStateLabel('<script>')).toBe('unknown');
    expect(traceStateTone('RUNNING')).toBe('info');
    expect(traceStateTone('FAILED')).toBe('danger');
    expect(traceStateTone('bogus')).toBe('neutral');
  });
});

describe('trace navigation inputs', () => {
  it('builds export links only for a valid trace id and a known format', () => {
    expect(traceExportHref(traceId, 'otlp-json')).toBe(`/dashboard/api/v1/traces/${traceId}/export?format=otlp-json`);
    expect(traceExportHref(traceId, 'html')).toBeUndefined();
    expect(traceExportHref('trc_../../x', 'json')).toBeUndefined();
    expect(traceExportHref(`trc_${'A'.repeat(26)}`, 'json')).toBeUndefined();
  });

  it('turns a window into a since bound once, from the given clock', () => {
    const now = Date.parse('2026-10-19T12:00:00.000Z');
    expect(traceWindowSince({ window: '1h' }, now)).toBe('2026-10-19T11:00:00.000Z');
    expect(traceWindowSince({ window: '7d' }, now)).toBe('2026-10-12T12:00:00.000Z');
    expect(traceWindowSince({}, now)).toBeUndefined();
  });

  it('asks for the summary only on the first page', () => {
    expect(traceListParams({ state: 'FAILED', agentId: 'agent_x' }, { summary: true })).toMatchObject({ state: 'FAILED', agentId: 'agent_x', limit: 50, includeSummary: undefined });
    expect(traceListParams({}, { summary: true, cursor: 'tc1.abcdefgh' })).toMatchObject({ cursor: 'tc1.abcdefgh', includeSummary: 'false' });
    expect(traceListParams({}, { since: '2026-10-19T11:00:00.000Z' })).toMatchObject({ since: '2026-10-19T11:00:00.000Z', includeSummary: 'false' });
  });

  it('keys a filter set so any filter change starts a fresh list', () => {
    expect(traceFilterKey({})).toBe(traceFilterKey({ state: undefined }));
    expect(traceFilterKey({ window: '1h' })).not.toBe(traceFilterKey({ window: '24h' }));
    expect(traceFilterKey({ profileId: 'a' })).not.toBe(traceFilterKey({ agentId: 'a' }));
  });

  it('explains a failed "Load more" by its code', () => {
    expect(loadMoreError({ code: 'trace_expired' })).toMatch(/removed by retention/);
    expect(loadMoreError({ code: 'invalid_input' })).toMatch(/out of date/);
    expect(loadMoreError(new Error('boom'))).toBe('More traces could not load.');
  });
});

describe('projections', () => {
  it('tolerates missing fields and drops malformed rows', () => {
    expect(traceListOf(undefined)).toEqual({ traces: [], summary: null, nextCursor: null });
    const list = traceListOf({ data: { traces: [{ traceId }, null, { nope: 1 }], summary: null, nextCursor: 'tc1.abcdefgh' } });
    expect(list.traces).toHaveLength(1);
    expect(list.nextCursor).toBe('tc1.abcdefgh');
    expect(traceDetailOf({ data: { trace: { traceId } } })?.traceId).toBe(traceId);
    expect(traceDetailOf({ data: {} })).toBeUndefined();
  });
});

describe('span tree and waterfall', () => {
  it('orders children under their parent and survives cycles and missing parents', () => {
    const root = span(0, { kind: 'agent_run', name: 'agent.run', startedAt: '2026-10-19T10:00:00.000Z', endedAt: '2026-10-19T10:00:10.000Z' });
    const late = span(2, { parentSpanId: root.spanId, startedAt: '2026-10-19T10:00:06.000Z' });
    const early = span(1, { parentSpanId: root.spanId, startedAt: '2026-10-19T10:00:01.000Z' });
    const orphan = span(3, { parentSpanId: 'spn_9999999999999999' });
    const a = span(4, { spanId: 'spn_aaaaaaaaaaaaaaaa', parentSpanId: 'spn_bbbbbbbbbbbbbbbb' });
    const b = span(5, { spanId: 'spn_bbbbbbbbbbbbbbbb', parentSpanId: 'spn_aaaaaaaaaaaaaaaa' });
    const rows = buildSpanTree([late, orphan, early, root, a, b]);
    expect(rows.map((row) => row.span.spanSeq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 1, 0, 0, 1]);
  });

  it('orders siblings by parsed start time and puts a missing start after timed ones by sequence', () => {
    const root = span(0, { kind: 'agent_run', name: 'agent.run' });
    const unknownLate = span(4, { parentSpanId: root.spanId, startedAt: null });
    const unknownEarly = span(3, { parentSpanId: root.spanId, startedAt: null });
    const timed = span(2, { parentSpanId: root.spanId, startedAt: '2026-10-19T10:00:09.000Z' });
    // A non-UTC offset that sorts first as text but last as a time.
    const offset = span(1, { parentSpanId: root.spanId, startedAt: '2026-10-19T08:00:10.000-02:00' });
    expect(buildSpanTree([unknownLate, offset, unknownEarly, timed, root]).map((row) => row.span.spanSeq)).toEqual([0, 2, 1, 3, 4]);
  });

  it('caps the depth of a deep chain', () => {
    const chain = Array.from({ length: 10 }, (_, index) => span(index, {
      spanId: `spn_${String(index).padStart(16, 'a')}`,
      parentSpanId: index ? `spn_${String(index - 1).padStart(16, 'a')}` : null
    }));
    expect(Math.max(...buildSpanTree(chain).map((row) => row.depth))).toBe(6);
  });

  it('places bars on the trace axis and draws an open span to the end', () => {
    const trace = { startedAt: '2026-10-19T10:00:00.000Z', endedAt: '2026-10-19T10:00:10.000Z' };
    const bars = waterfallBars(trace, [
      span(0, { startedAt: '2026-10-19T10:00:00.000Z', endedAt: '2026-10-19T10:00:05.000Z' }),
      span(1, { startedAt: '2026-10-19T10:00:05.000Z', endedAt: null, state: 'OPEN' })
    ]);
    expect(bars[0]).toMatchObject({ x: 0, width: 500, open: false });
    expect(bars[1]).toMatchObject({ x: 500, width: 500, open: true });
    // A zero-length span still draws a visible bar.
    expect(waterfallBars(trace, [span(0, { startedAt: trace.endedAt, endedAt: trace.endedAt })])[0]?.width).toBeGreaterThanOrEqual(4);
  });

  it('lists facts with unknown usage as unknown', () => {
    expect(spanFacts(span(0))).toEqual(['unknown in · unknown out', 'unknown', 'TTFT unknown']);
    expect(spanFacts(span(1, { kind: 'tool_call', errorClass: 'timeout', inputDigest: `sha256:${'f'.repeat(64)}`, attributes: { retry_count: 2 } })))
      .toEqual(['2 retry', 'error: timeout', `input sha256:${'f'.repeat(12)}…`]);
  });
});

describe('live refresh budget', () => {
  it('allows the classic 120 refreshes after the view mounted', () => {
    expect(TRACE_POLL_MAX_REFRESHES).toBe(120);
    expect(tracePollAllowed(7, 7)).toBe(true);
    expect(tracePollAllowed(7 + 119, 7)).toBe(true);
    expect(tracePollAllowed(7 + 120, 7)).toBe(false);
  });
});
