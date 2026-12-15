import { PARENT_ID, WORKSPACE_ID } from './agents';

/**
 * Realistic BFF answers for the Traces pages: the strict trace projections the traces router
 * re-parses with the public schemas (`packages/contracts/src/agent-traces-api.ts`).
 */
export const TRACE_ID = `trc_${'a'.repeat(26)}`;
export const RUNNING_TRACE_ID = `trc_${'r'.repeat(26)}`;
export const CHILD_TRACE_ID = `trc_${'c'.repeat(26)}`;
export const OLDER_TRACE_ID = `trc_${'o'.repeat(26)}`;
export const FIRST_CURSOR = 'tc1.firstpagecursor0';
export const HOSTILE = '<img src=x onerror=alert(1)>';

const tokens = (prompt: number | null, output: number | null) => ({ prompt, cacheRead: 0, cacheWrite: 0, output, reasoning: null });

export function traceSummary(traceId: string, overrides: Record<string, unknown> = {}) {
  return {
    traceId, agentId: PARENT_ID, workspaceId: WORKSPACE_ID, generation: 1, runId: null, parentTraceId: null, workflowId: null,
    profileId: 'coding-fast', profileRevisionId: 'rev_1', state: 'COMPLETED', finishReason: 'completed',
    startedAt: '2026-10-20T09:00:00.000Z', endedAt: '2026-10-20T09:01:40.000Z', durationMs: 100_000, tokens: tokens(12_000, 3_400),
    requests: 4, requestsWithoutUsage: 0, costMicros: 42_000, costProvenance: 'estimated', coverage: 'full', spanCount: 4, truncated: false,
    reconciliationStatus: 'reconciled', expiresAt: '2026-11-03T09:01:40.000Z', ...overrides
  };
}

const latency = (samples: number, p50Ms: number | null, p95Ms: number | null) => ({ samples, p50Ms, p95Ms });

export const SUMMARY = {
  traces: 3, byState: { COMPLETED: 2, FAILED: 1 }, tokens: tokens(24_500, 6_100), costMicros: 84_000, unknownCostTraces: 1,
  errorTraces: 1, partialTraces: 1, unreconciledTraces: 1, modelLatency: latency(9, 820, 2_400), ttft: latency(0, null, null),
  cohorts: [
    { profileId: 'coding-fast', traces: 24, status: 'ok', modelLatency: latency(30, 700, 2_100), ttft: latency(0, null, null) },
    { profileId: 'review', traces: 3, status: 'insufficient_sample', modelLatency: null, ttft: null }
  ],
  sampled: false
};

export const TRACES_PAGE_1 = {
  data: {
    traces: [
      traceSummary(TRACE_ID),
      traceSummary(CHILD_TRACE_ID, { parentTraceId: TRACE_ID, generation: 2, profileId: HOSTILE, state: 'FAILED', finishReason: 'failed', costMicros: null, costProvenance: 'unknown', coverage: 'partial', reconciliationStatus: 'unreconciled' })
    ],
    summary: SUMMARY,
    nextCursor: FIRST_CURSOR
  }
};
export const TRACES_PAGE_2 = { data: { traces: [traceSummary(OLDER_TRACE_ID, { startedAt: '2026-10-19T09:00:00.000Z' })], summary: null, nextCursor: null } };
export const NO_TRACES = {
  data: {
    traces: [], nextCursor: null,
    summary: { ...SUMMARY, traces: 0, tokens: tokens(null, null), costMicros: null, unknownCostTraces: 0, errorTraces: 0, partialTraces: 0, unreconciledTraces: 0, modelLatency: latency(0, null, null), cohorts: [] }
  }
};

export function runningList(state: 'RUNNING' | 'COMPLETED', withSummary: boolean) {
  return {
    data: {
      traces: [traceSummary(RUNNING_TRACE_ID, state === 'RUNNING' ? { state, endedAt: null, durationMs: null, finishReason: null, reconciliationStatus: 'pending' } : {})],
      summary: withSummary ? SUMMARY : null,
      nextCursor: null
    }
  };
}

export function traceDetail(traceId: string = TRACE_ID, overrides: Record<string, unknown> = {}) {
  return {
    data: {
      trace: {
        ...traceSummary(traceId),
        modelCalls: 2, toolCalls: 1, errors: 0, modelLatency: latency(2, 640, 1_900), ttft: latency(0, null, null),
        reconciliation: {
          status: 'reconciled', reasons: [], toleranceMicros: 2,
          ledger: { inputTokens: 12_000, outputTokens: 3_400, costMicros: 42_000 },
          spans: { inputTokens: 12_000, outputTokens: 3_400, costMicros: 42_000 },
          gateway: { promptTokens: 12_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3_400, reasoningTokens: 0, requests: 4, requestsWithoutUsage: 0, costMicros: 42_000 }
        },
        ...overrides
      }
    }
  };
}

const span = (seq: number, overrides: Record<string, unknown>) => ({
  spanSeq: seq, spanId: `spn_${String.fromCharCode(97 + seq).repeat(16)}`, parentSpanId: null, kind: 'model_call', name: 'model.call', state: 'OK',
  startedAt: '2026-10-20T09:00:00.000Z', endedAt: '2026-10-20T09:01:40.000Z', durationMs: 100_000, ttftMs: null,
  tokens: { prompt: null, output: null, cacheRead: null, cacheWrite: null }, costMicros: null, attributes: {}, inputDigest: null, errorClass: null,
  ...overrides
});

export function traceSpans(traceId: string = TRACE_ID, { open = false }: { open?: boolean } = {}) {
  return {
    data: {
      traceId,
      spans: [
        span(0, { kind: 'agent_run', name: 'agent.run', ...(open ? { state: 'OPEN', endedAt: null, durationMs: null } : {}) }),
        span(1, { parentSpanId: 'spn_aaaaaaaaaaaaaaaa', name: 'model.call', startedAt: '2026-10-20T09:00:02.000Z', endedAt: '2026-10-20T09:00:30.000Z', durationMs: 28_000, ttftMs: 640, tokens: { prompt: 8_000, output: 1_200, cacheRead: 0, cacheWrite: 0 }, costMicros: 21_000 }),
        span(2, { parentSpanId: 'spn_aaaaaaaaaaaaaaaa', kind: 'tool_call', name: 'exec_run', startedAt: '2026-10-20T09:00:31.000Z', endedAt: '2026-10-20T09:00:50.000Z', durationMs: 19_000, inputDigest: `sha256:${'e'.repeat(64)}`, errorClass: 'tool', state: 'ERROR' }),
        span(3, { parentSpanId: 'spn_aaaaaaaaaaaaaaaa', name: 'model.call', startedAt: '2026-10-20T09:00:51.000Z', endedAt: '2026-10-20T09:01:39.000Z', durationMs: 48_000, ttftMs: null, attributes: { usage_missing: true } })
      ],
      nextCursor: null
    }
  };
}

export const TRACES_ON = { data: { enabled: true } };
