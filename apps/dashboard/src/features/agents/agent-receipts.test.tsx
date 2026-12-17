import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import type * as QueryClientModule from '@/lib/query-client';
import { AgentDetailPage } from './agent-detail-page';
import { type CommandReceipt, RECEIPT_FOLLOW_MAX_READS, hasOpenReceipts, isFinalReceiptState, receiptFollowWithinCap, RECEIPT_FOLLOW_MAX_MS } from './agent-model';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));
// Poll at a test-sized interval; the follow and its cap are unchanged.
vi.mock('@/lib/query-client', async (importOriginal) => {
  const actual = await importOriginal<typeof QueryClientModule>();
  return { ...actual, POLL_INTERVALS: { ...actual.POLL_INTERVALS, live: 5 } };
});
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#agent">{children}</a>
}));

const AGENT = `agent_${'a'.repeat(24)}`;
const AT = '2026-12-17T01:00:00.000Z';
const receipt = (state: string, extra: Partial<CommandReceipt> = {}): CommandReceipt => ({
  kind: 'message', mode: 'steer', generation: 1, state, createdAt: AT, updatedAt: AT, reason: null, ...extra
});

/** Serves the agent detail read from `next()`; the log tail and traces reads stay empty. */
function serve(next: () => CommandReceipt[], status = 'RUNNING') {
  api.get.mockImplementation((path: string) => {
    if (path === `/agents/${AGENT}`) return Promise.resolve({ data: { agentId: AGENT, status, workspaceId: `ws_${'w'.repeat(24)}`, commandReceipts: next() } });
    if (path.includes('/logs')) return Promise.resolve({ data: { agentId: AGENT, cursor: '0', nextCursor: '0', retainedBaseCursor: '0', events: [], truncated: false, hasMore: false } });
    return Promise.resolve({ data: {} });
  });
}

const detailReads = () => api.get.mock.calls.filter(([path]) => path === `/agents/${AGENT}`).length;
const receiptList = () => screen.getByRole('list', { name: 'Command receipts' });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><AgentDetailPage agentId={AGENT} workspaceId={undefined} /></QueryClientProvider>);
  return userEvent.setup();
}

beforeEach(() => { api.get.mockReset(); api.request.mockReset(); });

describe('receipt model', () => {
  it('knows the final states, treats an unknown state as open, and caps the follow by reads and time', () => {
    expect(['APPLIED', 'REJECTED', 'UNKNOWN'].every(isFinalReceiptState)).toBe(true);
    expect(['RESERVED', 'SENT', 'ACKNOWLEDGED', 'QUEUED_REMOTE'].some(isFinalReceiptState)).toBe(false);
    expect(hasOpenReceipts([receipt('QUEUED_REMOTE')])).toBe(true);
    expect(hasOpenReceipts([receipt('APPLIED')])).toBe(false);
    expect(receiptFollowWithinCap({ startedAt: 0, reads: RECEIPT_FOLLOW_MAX_READS - 1 }, 1)).toBe(true);
    expect(receiptFollowWithinCap({ startedAt: 0, reads: RECEIPT_FOLLOW_MAX_READS }, 1)).toBe(false);
    expect(receiptFollowWithinCap({ startedAt: 0, reads: 0 }, RECEIPT_FOLLOW_MAX_MS)).toBe(false);
  });
});

describe('agent detail command receipts', () => {
  it('shows server timestamps and the stored reason, and does not poll final receipts', async () => {
    serve(() => [receipt('REJECTED', { reason: 'this runtime does not deliver messages', updatedAt: '2026-12-17T01:00:05.000Z' }), { kind: 'cancel', generation: 1, state: 'APPLIED', createdAt: AT, updatedAt: AT, reason: null }]);
    setup();
    expect(await within(await screen.findByRole('list', { name: 'Command receipts' })).findByText('rejected')).toBeVisible();
    expect(within(receiptList()).getByText(/this runtime does not deliver messages/u)).toBeVisible();
    expect(within(receiptList()).getByText('Cancel')).toBeVisible();
    expect(receiptList().querySelector('time[datetime="2026-12-17T01:00:05.000Z"]')).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(detailReads()).toBe(1);
  });

  it('follows an open receipt by re-reading the agent and never re-sends the message', async () => {
    let reads = 0;
    serve(() => { reads += 1; return reads < 2 ? [] : reads < 4 ? [receipt('SENT')] : [receipt('APPLIED')]; });
    api.request.mockResolvedValue({ data: { agentId: AGENT, state: 'SENT', replayed: false } });
    const user = setup();
    await user.type(await screen.findByRole('textbox', { name: /message/iu }), 'Run the tests');
    await user.click(screen.getByRole('button', { name: /send message/iu }));

    await waitFor(() => expect(within(receiptList()).getByText('applied')).toBeVisible());
    await new Promise((resolve) => setTimeout(resolve, 60));
    const settled = detailReads();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(detailReads()).toBe(settled);
    expect(api.request).toHaveBeenCalledTimes(1);
    expect(api.request.mock.calls[0]![0]).toBe(`/agents/${AGENT}/messages`);
  });

  it('stops following a state it does not know at the cap, then Check again resumes', async () => {
    serve(() => [receipt('QUEUED_REMOTE')], 'SUCCEEDED');
    const user = setup();
    const retry = await screen.findByRole('button', { name: 'Check again' }, { timeout: 5_000 });
    const capped = detailReads();
    expect(capped).toBeGreaterThanOrEqual(RECEIPT_FOLLOW_MAX_READS);
    expect(capped).toBeLessThanOrEqual(RECEIPT_FOLLOW_MAX_READS + 1);
    expect(within(receiptList()).getByText(/does not know yet/u)).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(detailReads()).toBe(capped);

    await user.click(retry);
    await waitFor(() => expect(detailReads()).toBeGreaterThan(capped + 1));
    expect(api.request).not.toHaveBeenCalled();
  });
});
