import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import type * as QueryClientModule from '@/lib/query-client';
import { AgentCancelControl } from './agent-cancel-control';
import { AgentMessageForm } from './agent-message-form';
import { isFinalReceiptState, receiptsFromResponse } from './agent-model';
import { AgentReceipts, useReceiptLog } from './agent-receipts';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));
// Follow at a test-sized interval; the follow logic itself is unchanged.
vi.mock('@/lib/query-client', async (importOriginal) => {
  const actual = await importOriginal<typeof QueryClientModule>();
  return { ...actual, POLL_INTERVALS: { ...actual.POLL_INTERVALS, live: 10 } };
});

const AGENT = `agent_${'a'.repeat(24)}`;
const CHILD = `agent_${'c'.repeat(24)}`;

function Harness({ kind }: { kind: 'message' | 'cancel' }) {
  const log = useReceiptLog();
  const invalidate = async () => undefined;
  return (
    <>
      {kind === 'message'
        ? <AgentMessageForm agentId={AGENT} workspaceId={undefined} invalidate={invalidate} onReceipt={log.add} />
        : <AgentCancelControl agentId={AGENT} workspaceId={undefined} invalidate={invalidate} onReceipt={log.add} />}
      <AgentReceipts log={log} />
    </>
  );
}

function setup(kind: 'message' | 'cancel') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Harness kind={kind} /></QueryClientProvider>);
  return userEvent.setup();
}

async function sendMessage(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByRole('textbox'), text);
  await user.click(screen.getByRole('button', { name: /send message/iu }));
}

const receiptList = () => screen.getByRole('list', { name: 'Command receipts' });

beforeEach(() => { api.get.mockReset(); api.request.mockReset(); });

describe('lifecycle-command receipts', () => {
  it('knows the final states and treats an unknown state as not final', () => {
    expect(['APPLIED', 'REJECTED', 'UNKNOWN'].every(isFinalReceiptState)).toBe(true);
    expect(['RESERVED', 'SENT', 'ACKNOWLEDGED', 'QUEUED_REMOTE', undefined].some(isFinalReceiptState)).toBe(false);
    expect(receiptsFromResponse('cancel', AGENT, { receipts: [{ agentId: CHILD, state: 'APPLIED' }, { agentId: 1, state: 'SENT' }] }))
      .toEqual([{ agentId: CHILD, state: 'APPLIED' }]);
  });

  it('follows a message receipt by replaying the same request until it is final', async () => {
    api.request
      .mockResolvedValueOnce({ data: { agentId: AGENT, state: 'SENT', replayed: false } })
      .mockResolvedValueOnce({ data: { agentId: AGENT, state: 'ACKNOWLEDGED', replayed: true } })
      .mockResolvedValue({ data: { agentId: AGENT, state: 'APPLIED', replayed: true } });
    const user = setup('message');
    await sendMessage(user, 'Run the tests');

    expect(await within(receiptList()).findByText(/Steer: Run the tests/u)).toBeVisible();
    await waitFor(() => expect(within(receiptList()).getByText('applied')).toBeVisible());
    expect(within(receiptList()).getByText(/^Final\./u)).toBeVisible();

    expect(api.request).toHaveBeenCalledTimes(3);
    const [first, ...replays] = api.request.mock.calls;
    expect(first![0]).toBe(`/agents/${AGENT}/messages`);
    for (const replay of replays) expect(replay).toEqual(first);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.request).toHaveBeenCalledTimes(3);
  });

  it('shows a rejected message as final with its explanation', async () => {
    api.request.mockResolvedValue({ data: { agentId: AGENT, state: 'REJECTED', replayed: false } });
    const user = setup('message');
    await sendMessage(user, 'steer please');
    expect(await within(receiptList()).findByText('rejected')).toBeVisible();
    expect(within(receiptList()).getByText(/never took effect/u)).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.request).toHaveBeenCalledTimes(1);
  });

  it('keeps following a state it does not know, as not final', async () => {
    api.request
      .mockResolvedValueOnce({ data: { agentId: AGENT, state: 'QUEUED_REMOTE', replayed: false } })
      .mockResolvedValue({ data: { agentId: AGENT, state: 'UNKNOWN', replayed: true } });
    const user = setup('message');
    await sendMessage(user, 'hello');
    expect(await within(receiptList()).findByText(/does not know yet/u)).toBeVisible();
    await waitFor(() => expect(within(receiptList()).getByText('unknown')).toBeVisible());
    expect(api.request).toHaveBeenCalledTimes(2);
  });

  it('stops following after repeated failures and offers to check again', async () => {
    api.request
      .mockResolvedValueOnce({ data: { agentId: AGENT, state: 'SENT', replayed: false } })
      .mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ data: { agentId: AGENT, state: 'APPLIED', replayed: true } });
    const user = setup('message');
    await sendMessage(user, 'hello');
    const retry = await within(receiptList()).findByRole('button', { name: 'Check again' });
    expect(api.request).toHaveBeenCalledTimes(4);
    await user.click(retry);
    await waitFor(() => expect(within(receiptList()).getByText('applied')).toBeVisible());
  });

  it('shows one cancel receipt per affected agent and follows the non-final one', async () => {
    api.request
      .mockResolvedValueOnce({ data: { agentId: AGENT, status: 'CANCELLING', affectedAgentIds: [CHILD, AGENT], receipts: [{ agentId: CHILD, state: 'APPLIED' }, { agentId: AGENT, state: 'SENT' }] } })
      .mockResolvedValue({ data: { agentId: AGENT, status: 'CANCELLED', affectedAgentIds: [CHILD, AGENT], receipts: [{ agentId: CHILD, state: 'APPLIED' }, { agentId: AGENT, state: 'APPLIED' }] } });
    const user = setup('cancel');
    await user.type(screen.getByRole('textbox'), 'wrong branch');
    await user.click(screen.getByRole('button', { name: /cancel agent/iu }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /cancel agent/iu }));

    expect(await within(receiptList()).findByText('Cancel: wrong branch')).toBeVisible();
    expect(within(receiptList()).getByText(CHILD)).toBeVisible();
    await waitFor(() => expect(within(receiptList()).getAllByText('applied')).toHaveLength(2));
    expect(api.request.mock.calls[1]).toEqual(api.request.mock.calls[0]);
    expect(api.request.mock.calls[0]![1]).toMatchObject({ method: 'POST', body: { reason: 'wrong branch' } });
  });
});
