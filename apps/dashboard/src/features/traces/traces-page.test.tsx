import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import type * as QueryClientModule from '@/lib/query-client';
import { TRACES_STATUS_KEY } from '@/lib/traces-status';
import { AgentTracesPanel } from './agent-traces-panel';
import { TRACE_MAX_PAGES, TRACE_POLL_MAX_REFRESHES } from './trace-model';
import { TracesPage } from './traces-page';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));
// A short live interval, so a poll is observable without fake timers.
vi.mock('@/lib/query-client', async (importOriginal) => ({
  ...await importOriginal<typeof QueryClientModule>(),
  POLL_INTERVALS: { live: 40, standard: 40, slow: 40 }
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#trace">{children}</a>
}));

const AGENT = `agent_${'b'.repeat(24)}`;
const WORKSPACE = `ws_${'c'.repeat(24)}`;
const id = (letter: string) => `trc_${letter.repeat(26)}`;

const trace = (traceId: string, overrides: Record<string, unknown> = {}) => ({
  traceId, agentId: AGENT, workspaceId: WORKSPACE, generation: 1, runId: null, parentTraceId: null, workflowId: null, profileId: 'coding-fast',
  profileRevisionId: null, state: 'COMPLETED', finishReason: 'completed', startedAt: '2026-10-19T10:00:00.000Z',
  endedAt: '2026-10-19T10:00:10.000Z', durationMs: 10_000, tokens: { prompt: 10, cacheRead: 0, cacheWrite: 0, output: 4, reasoning: null },
  requests: 1, requestsWithoutUsage: 0, costMicros: 12, costProvenance: 'estimated', coverage: 'full', spanCount: 3,
  truncated: false, reconciliationStatus: 'reconciled', expiresAt: '2026-11-02T10:00:10.000Z', ...overrides
});
const summary = {
  traces: 2, byState: {}, tokens: { prompt: null, cacheRead: null, cacheWrite: null, output: 3, reasoning: null }, costMicros: null, unknownCostTraces: 2,
  errorTraces: 0, partialTraces: 0, unreconciledTraces: 0, modelLatency: { samples: 0, p50Ms: null, p95Ms: null },
  ttft: { samples: 0, p50Ms: null, p95Ms: null }, cohorts: [], sampled: false
};
const list = (traces: unknown[], nextCursor: string | null = null, withSummary = false) => ({ data: { traces, summary: withSummary ? summary : null, nextCursor } });

type Call = { path: string; query: Record<string, unknown> };
let calls: Call[];

function renderWith(ui: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return { user: userEvent.setup(), client };
}

beforeEach(() => {
  calls = [];
  api.get.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});

function answer(handler: (call: Call) => unknown) {
  api.get.mockImplementation((path: string, options: { query?: Record<string, unknown> } = {}) => {
    const call = { path, query: { ...(options.query ?? {}) } };
    calls.push(call);
    const result = handler(call);
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  });
}

const listCalls = () => calls.filter((call) => call.path === '/traces');

describe('Traces page', () => {
  it('shows unobserved figures as unknown and reuses the window bound for every page while the clock moves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-19T12:00:00.000Z'));
    answer(({ query }) => (query.cursor ? list([trace(id('d'))]) : list([trace(id('a')), trace(id('b'), { costMicros: null })], 'tc1.firstcursor', true)));
    const { user } = renderWith(<TracesPage search={{ window: '1h', state: 'COMPLETED' }} onSearch={() => {}} />);

    expect(await screen.findByText(id('a'))).toBeInTheDocument();
    // The window cost is unknown (every trace's cost is), never $0.00; an unknown row cost reads unknown.
    const kpis = screen.getByRole('list', { name: 'Trace summary' });
    expect(kpis).toHaveTextContent('Costunknown2 trace(s) with unknown cost excluded');
    expect(kpis).toHaveTextContent('unknown in');
    expect(kpis).not.toHaveTextContent('$0.00');
    expect(screen.getAllByText('unknown').length).toBeGreaterThan(0);
    const first = listCalls()[0]?.query;
    expect(first).toMatchObject({ state: 'COMPLETED', since: '2026-10-19T11:00:00.000Z', limit: 50 });
    expect(first).not.toHaveProperty('includeSummary');

    vi.setSystemTime(new Date('2026-10-19T12:30:00.000Z'));
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(id('d'))).toBeInTheDocument();
    expect(listCalls()[1]?.query).toEqual({ state: 'COMPLETED', since: '2026-10-19T11:00:00.000Z', cursor: 'tc1.firstcursor', limit: 50, includeSummary: 'false' });
    expect(screen.getByRole('status')).toHaveTextContent('1 more trace(s) loaded.');
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('refreshes only the rows while a trace runs, without the summary, and stops on a terminal state', async () => {
    let polls = 0;
    answer(({ query }) => {
      if (query.includeSummary !== 'false') return list([trace(id('a'), { state: 'RUNNING', endedAt: null, durationMs: null })], null, true);
      polls += 1;
      return list([trace(id('a'), { state: polls >= 2 ? 'COMPLETED' : 'RUNNING' })]);
    });
    renderWith(<TracesPage search={{}} onSearch={() => {}} />);
    expect(await screen.findByText(/Summary as of/)).toBeInTheDocument();
    // The seeded poll makes no request at once: the first page read is the only one.
    expect(listCalls()).toHaveLength(1);
    const rows = screen.getByRole('region', { name: '1 trace(s)' });
    expect(within(rows).getByText('Running')).toBeInTheDocument();
    await waitFor(() => expect(within(rows).getByText('Completed')).toBeInTheDocument(), { timeout: 2_000 });
    expect(polls).toBe(2);
    const settled = listCalls().length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(listCalls()).toHaveLength(settled);
    expect(listCalls().slice(1).every((call) => call.query.includeSummary === 'false' && call.query.cursor === undefined)).toBe(true);
  });

  it('stops polling once "Load more" pages further, and stops at the page cap', async () => {
    let page = 0;
    answer(({ query }) => {
      if (query.cursor) {
        page += 1;
        return list([trace(`trc_${String.fromCharCode(97 + page).repeat(26)}`)], `tc1.cursor${'x'.repeat(page)}`);
      }
      return list([trace(id('z'), { state: 'RUNNING' })], 'tc1.firstcursor', query.includeSummary !== 'false');
    });
    const { user } = renderWith(<TracesPage search={{}} onSearch={() => {}} />);
    await screen.findByText(id('z'));
    for (let index = 1; index < TRACE_MAX_PAGES; index += 1) {
      await user.click(await screen.findByRole('button', { name: 'Load more' }));
      await screen.findByText(`trc_${String.fromCharCode(97 + index).repeat(26)}`);
    }
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(screen.getByText(/Showing the newest 500 traces/)).toBeInTheDocument();
    const settled = listCalls().length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    // No poll after paging further: the first-page refresh stopped.
    expect(listCalls()).toHaveLength(settled);
  });

  it('keeps the first page and its summary as one snapshot: focus and reconnect read nothing again after "Load more"', async () => {
    answer(({ query }) => (query.cursor ? list([trace(id('d'))]) : list([trace(id('a')), trace(id('b'))], 'tc1.firstcursor', true)));
    // The app's default freshness, which focus would otherwise refetch after.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0, refetchOnWindowFocus: true } } });
    const { user } = renderWith(<TracesPage search={{}} onSearch={() => {}} />, client);
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(id('d'))).toBeInTheDocument();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // One read without a cursor (the summary) and the "Load more" page; nothing else.
    expect(listCalls().filter((call) => call.query.cursor === undefined)).toHaveLength(1);
    expect(listCalls()).toHaveLength(2);
    for (const row of [id('a'), id('b'), id('d')]) expect(screen.getByText(row)).toBeInTheDocument();
  });

  it('stops the live refresh after the classic budget of 120 refreshes and says so', async () => {
    vi.useFakeTimers();
    let polls = 0;
    answer(({ query }) => {
      if (query.includeSummary === 'false') polls += 1;
      return list([trace(id('a'), { state: 'RUNNING', endedAt: null, durationMs: null })], null, query.includeSummary !== 'false');
    });
    renderWith(<TracesPage search={{}} onSearch={() => {}} />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText(id('a'))).toBeInTheDocument();
    for (let tick = 0; tick < TRACE_POLL_MAX_REFRESHES + 10; tick += 1) await act(() => vi.advanceTimersByTimeAsync(40));
    expect(polls).toBe(TRACE_POLL_MAX_REFRESHES);
    expect(screen.getByText(/refreshing stopped after 10 minutes/)).toBeInTheDocument();
  });

  it('reports an expired cursor instead of failing the page', async () => {
    answer(({ query }) => (query.cursor
      ? Object.assign(new Error('gone'), { code: 'trace_expired' })
      : list([trace(id('a'))], 'tc1.firstcursor', true)));
    const { user } = renderWith(<TracesPage search={{}} onSearch={() => {}} />);
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Older traces were removed by retention. Reload the list.')).toBeInTheDocument();
    expect(screen.getByText(id('a'))).toBeInTheDocument();
  });
});

describe('agent detail traces panel', () => {
  it('makes no trace read and renders nothing while traces are turned off', async () => {
    answer(({ path }) => (path === '/traces/status' ? { data: { enabled: false } } : list([])));
    const { client } = renderWith(<AgentTracesPanel agentId={AGENT} />);
    await waitFor(() => expect(client.getQueryData(TRACES_STATUS_KEY)).toBe('disabled'));
    expect(screen.queryByRole('heading', { name: 'Traces' })).not.toBeInTheDocument();
    expect(listCalls()).toEqual([]);
  });

  it('lists the agent runs and draws the newest waterfall, reading once', async () => {
    answer(({ path }) => {
      if (path === '/traces/status') return { data: { enabled: true } };
      if (path.endsWith('/spans')) return { data: { traceId: id('a'), spans: [{ spanSeq: 0, spanId: 'spn_aaaaaaaaaaaaaaaa', parentSpanId: null, kind: 'agent_run', name: 'agent.run', state: 'OK', startedAt: '2026-10-19T10:00:00.000Z', endedAt: '2026-10-19T10:00:10.000Z', durationMs: 10_000, ttftMs: null, tokens: {}, costMicros: null, attributes: {}, inputDigest: null, errorClass: null }], nextCursor: null } };
      return list([trace(id('a'), { state: 'RUNNING' }), trace(id('b'), { generation: 2 })]);
    });
    renderWith(<AgentTracesPanel agentId={AGENT} />);
    expect(await screen.findByRole('heading', { name: 'Traces' })).toBeInTheDocument();
    expect(await screen.findByRole('list', { name: `Span waterfall of ${id('a')}` })).toBeInTheDocument();
    expect(listCalls().map((call) => call.query)).toEqual([{ agentId: AGENT, limit: 10, includeSummary: 'false' }]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    // A running trace in the panel is not polled.
    expect(calls.filter((call) => call.path !== '/traces/status')).toHaveLength(2);
  });

  it('hides itself when the traces read says the feature is off', async () => {
    const { ConflictError } = await vi.importActual<typeof ApiClientModule>('@/lib/api-client');
    answer(({ path }) => (path === '/traces/status' ? new Error('network') : new ConflictError(409, 'Agent traces are turned off on this server.', 'feature_disabled')));
    const { client } = renderWith(<AgentTracesPanel agentId={AGENT} />);
    await waitFor(() => expect(client.getQueryData(TRACES_STATUS_KEY)).toBe('disabled'));
    expect(screen.queryByRole('heading', { name: 'Traces' })).not.toBeInTheDocument();
  });
});
