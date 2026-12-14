import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import type * as QueryClientModule from '@/lib/query-client';
import { TraceDetailPage } from './trace-detail-page';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));
vi.mock('@/lib/query-client', async (importOriginal) => ({
  ...await importOriginal<typeof QueryClientModule>(),
  POLL_INTERVALS: { live: 40, standard: 40, slow: 40 }
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={`#${to}`}>{children}</a>
}));

const TRACE = `trc_${'a'.repeat(26)}`;
const PARENT = `trc_${'p'.repeat(26)}`;
const AGENT = `agent_${'b'.repeat(24)}`;
const WORKSPACE = `ws_${'c'.repeat(24)}`;
const hostile = '<img src=x onerror=alert(1)>';

const detail = (overrides: Record<string, unknown> = {}) => ({
  data: {
    trace: {
      traceId: TRACE, agentId: AGENT, workspaceId: WORKSPACE, generation: 2, runId: 'run-1', parentTraceId: PARENT, workflowId: null,
      profileId: hostile, profileRevisionId: null, state: 'COMPLETED', finishReason: 'completed', startedAt: '2026-10-19T10:00:00.000Z',
      endedAt: '2026-10-19T10:00:10.000Z', durationMs: 10_000, tokens: { prompt: 10, cacheRead: null, cacheWrite: 0, output: 4, reasoning: null },
      requests: 1, requestsWithoutUsage: 0, costMicros: null, costProvenance: 'unknown', coverage: 'partial', spanCount: 2, truncated: false,
      reconciliationStatus: 'unreconciled', expiresAt: '2026-11-02T10:00:10.000Z', modelCalls: 1, toolCalls: 1, errors: 0,
      modelLatency: { samples: 0, p50Ms: null, p95Ms: null }, ttft: { samples: 0, p50Ms: null, p95Ms: null },
      reconciliation: {
        status: 'unreconciled', reasons: ['usage_unavailable'], toleranceMicros: 1, ledger: null,
        spans: { inputTokens: 10, outputTokens: 4, costMicros: 0 }, gateway: null
      },
      ...overrides
    }
  }
});
const spanPage = (ended: boolean) => ({
  data: {
    traceId: TRACE,
    spans: [
      { spanSeq: 0, spanId: 'spn_aaaaaaaaaaaaaaaa', parentSpanId: null, kind: 'agent_run', name: 'agent.run', state: ended ? 'OK' : 'OPEN', startedAt: '2026-10-19T10:00:00.000Z', endedAt: ended ? '2026-10-19T10:00:10.000Z' : null, durationMs: ended ? 10_000 : null, ttftMs: null, tokens: {}, costMicros: null, attributes: {}, inputDigest: null, errorClass: null },
      { spanSeq: 1, spanId: 'spn_bbbbbbbbbbbbbbbb', parentSpanId: 'spn_aaaaaaaaaaaaaaaa', kind: 'model_call', name: hostile, state: 'OK', startedAt: '2026-10-19T10:00:01.000Z', endedAt: '2026-10-19T10:00:03.000Z', durationMs: 2_000, ttftMs: null, tokens: { prompt: null, output: null }, costMicros: null, attributes: {}, inputDigest: null, errorClass: null }
    ],
    nextCursor: null
  }
});

type Call = string;
let calls: Call[];

function setup(handler: (path: string) => unknown) {
  api.get.mockImplementation((path: string) => {
    calls.push(path);
    const result = handler(path);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  });
  const { container } = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TraceDetailPage traceId={TRACE} /></QueryClientProvider>);
  return container;
}

beforeEach(() => { calls = []; api.get.mockReset(); });

describe('trace detail', () => {
  it('renders facts with unknown figures, correlation links, escaped values and download-only exports', async () => {
    const container = setup((path) => (path.endsWith('/spans') ? spanPage(true) : detail()));
    expect(await screen.findByRole('heading', { name: 'Reconciliation' })).toBeInTheDocument();
    expect(screen.getByText('unknown (unknown)')).toBeInTheDocument();
    expect(screen.getByText(/10 in · 4 out · unknown cache read · 0 cache write · unknown reasoning/)).toBeInTheDocument();
    expect(screen.getByText('partial')).toBeInTheDocument();
    expect(screen.getByText('usage_unavailable')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: AGENT })).toHaveAttribute('href', '#/agents/$agentId');
    expect(screen.getByRole('link', { name: PARENT })).toHaveAttribute('href', '#/traces/$traceId');
    expect(screen.getByRole('link', { name: 'Every trace of this agent' })).toBeInTheDocument();
    const exports = screen.getByRole('navigation', { name: 'Export trace' });
    const links = [...exports.querySelectorAll('a')];
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['json', 'csv', 'otlp-json'].map((format) => `/dashboard/api/v1/traces/${TRACE}/export?format=${format}`));
    expect(links.every((link) => link.hasAttribute('download'))).toBe(true);
    // The export is never fetched into the page.
    expect(calls.some((path) => path.includes('/export'))).toBe(false);
    expect(await screen.findByRole('list', { name: 'Span waterfall' })).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getAllByText(hostile).length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[style]')).toHaveLength(0);
  });

  it('polls a running trace and its spans, then stops and reads the spans once more at the end', async () => {
    let reads = 0;
    setup((path) => {
      if (path.endsWith('/spans')) return spanPage(reads >= 3);
      reads += 1;
      return reads >= 3 ? detail() : detail({ state: 'RUNNING', endedAt: null, durationMs: null });
    });
    expect(await screen.findByText('Refreshing while the run is in progress.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Refreshing while the run is in progress.')).not.toBeInTheDocument(), { timeout: 2_000 });
    await waitFor(() => expect(screen.getByRole('img', { name: 'agent.run: 10.0 s' })).toBeInTheDocument());
    const settled = calls.length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(calls).toHaveLength(settled);
  });

  it('says a missing or expired trace is gone instead of failing', async () => {
    const { ApiError } = await vi.importActual<typeof ApiClientModule>('@/lib/api-client');
    setup(() => new ApiError(404, 'Trace not found.', 'not_found'));
    expect(await screen.findByText('Trace not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to traces' })).toBeInTheDocument();
  });
});
