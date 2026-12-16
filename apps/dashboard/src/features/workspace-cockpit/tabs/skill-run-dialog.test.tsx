import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiClient, ConflictError, NetworkError, ServerError } from '@/lib/api-client';
import { markSessionEnded, resetSessionStateForTests } from '@/lib/session-state';
import type { CockpitTabProps } from '../cockpit-tab-registry';
import AutomationTab from './automation-tab';
import { EXPIRED_APPROVAL_MESSAGE, STALE_SKILL_MESSAGE, UNCONFIRMED_RUN_MESSAGE } from './skill-run-dialog';

const toasts = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast-store', async (importOriginal) => ({ ...await importOriginal<object>(), toast: toasts }));

const SHA = 'c'.repeat(64);
const WORKSPACE = 'ws_grant';
const REPOSITORY = `repo_${'r'.repeat(24)}`;
const GRANT = 'pvg_0123456789abcdef';
const RUN = `/workspaces/${WORKSPACE}/skills/lint/run`;
const LATER = '2030-01-01T00:00:00.000Z';

const needsApproval = (expiresAt = LATER) => new ApiError(428, 'This action needs your approval before it runs.', 'privilege_approval_required', undefined, { grantRequest: { grantId: GRANT, expiresAt } });

type Handler = (path: string, body: unknown) => Promise<unknown>;

/** Renders the tab; `runs` answers the run route in order, decisions answer `{data:{}}` unless overridden. */
function renderTab({ runs, decide = async () => ({ data: {} }) }: { runs: Handler[]; decide?: Handler }) {
  const reads = vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => (path.endsWith('/skills')
    ? { data: { skills: [{ name: 'lint', source: 'repository', contentSha256: SHA }], repositoryId: REPOSITORY, repositoryAlias: 'api' } }
    : path.endsWith('/hooks') ? { data: { hooks: [] } } : { data: {} }) as never);
  let run = 0;
  const request = vi.spyOn(apiClient, 'request').mockImplementation((async (path: string, options: { body?: unknown } = {}) => {
    if (path === RUN) return runs[Math.min(run++, runs.length - 1)]!(path, options.body);
    return decide(path, options.body);
  }) as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const props = { workspaceId: WORKSPACE, search: {}, onSearch: () => undefined } as unknown as CockpitTabProps;
  const view = render(<QueryClientProvider client={client}><AutomationTab {...props} /></QueryClientProvider>);
  return { request, reads, client, view };
}

async function requestRun(script = 'check.sh') {
  fireEvent.click(await screen.findByRole('button', { name: /^Run script\s*of lint$/ }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Script'), { target: { value: script } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run script' }));
  return screen.findByRole('dialog', { name: 'Approve and run this skill script?' });
}

const calls = (request: ReturnType<typeof renderTab>['request']) => request.mock.calls.map(([path, options]) => [path, (options as { body?: unknown } | undefined)?.body]);
const BODY = { script: 'check.sh', expectedContentSha256: SHA, source: 'repository', repositoryId: REPOSITORY };

afterEach(() => { vi.restoreAllMocks(); toasts.mockClear(); resetSessionStateForTests(); });

describe('skill run approval', () => {
  it('shows the held request, approves its grant and runs the same body once more with it', async () => {
    const { request, client } = renderTab({ runs: [async () => { throw needsApproval(); }, async () => ({ data: { exitCode: 0, executionMode: 'helper-container', output: 'clean' }, truncated: true })] });
    const approval = await requestRun();
    for (const text of ['lint', 'check.sh', SHA, 'repository', 'api']) expect(within(approval).getByText(text)).toBeInTheDocument();
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve and run' }));
    const result = await screen.findByRole('region', { name: 'lint · check.sh' });
    expect(within(result).getByText('clean')).toBeInTheDocument();
    expect(within(result).getByText('Output is truncated.')).toBeInTheDocument();
    expect(calls(request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/approve`, {}], [RUN, { ...BODY, approvalGrantToken: GRANT }]]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The token never reaches the query cache, storage or the URL.
    expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data))).not.toContain(GRANT);
    expect(window.localStorage.length + window.sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain(GRANT);
  });

  it('rejects the grant on Reject and never runs the script', async () => {
    const { request } = renderTab({ runs: [async () => { throw needsApproval(); }] });
    fireEvent.click(within(await requestRun()).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls(request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}]]);
    expect(toasts).toHaveBeenCalledWith({ title: 'Approval rejected. The script did not run.' });
  });

  it('rejects a grant left waiting when the dialog is cancelled or the tab unmounts', async () => {
    const first = renderTab({ runs: [async () => { throw needsApproval(); }] });
    fireEvent.click(within(await requestRun()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(calls(first.request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}]]));
    first.view.unmount();
    vi.restoreAllMocks();

    const second = renderTab({ runs: [async () => { throw needsApproval(); }] });
    await requestRun();
    second.view.unmount();
    expect(calls(second.request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}]]);
  });

  it('focuses Approve and run when the held request replaces the form', async () => {
    renderTab({ runs: [async () => { throw needsApproval(); }] });
    const approval = await requestRun();
    await waitFor(() => expect(within(approval).getByRole('button', { name: 'Approve and run' })).toHaveFocus());
  });

  it.each([
    ['the dashboard session ends', () => markSessionEnded()],
    ['the page is hidden for a reload or a closed tab', () => window.dispatchEvent(new Event('pagehide'))]
  ])('rejects a waiting grant and clears the approval when %s', async (_case, leave) => {
    const { request } = renderTab({ runs: [async () => { throw needsApproval(); }] });
    await requestRun();
    act(leave);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Approve and run this skill script?' })).toBeNull());
    expect(calls(request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}]]);
    expect(request.mock.calls[1]![1]).toMatchObject({ keepalive: true });
    expect(screen.queryByRole('button', { name: 'Approve and run' })).toBeNull();
  });

  it('rejects a grant that arrives after the tab unmounted', async () => {
    let answer!: (failure: unknown) => void;
    const { request, view } = renderTab({ runs: [() => new Promise((_resolve, reject) => { answer = reject; })] });
    fireEvent.click(await screen.findByRole('button', { name: /^Run script\s*of lint$/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Script'), { target: { value: 'check.sh' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run script' }));
    await waitFor(() => expect(calls(request)).toEqual([[RUN, BODY]]));
    view.unmount();
    answer(needsApproval());
    await waitFor(() => expect(calls(request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}]]));
  });

  it('waits for the reject of a cancelled grant before running the same request again', async () => {
    let rejected!: () => void;
    const { request } = renderTab({
      runs: [async () => { throw needsApproval(); }],
      decide: () => new Promise((resolve) => { rejected = () => resolve({ data: {} }); })
    });
    const approval = await requestRun();
    fireEvent.click(within(approval).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const again = requestRun();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Requesting approval…' })).toBeInTheDocument());
    // The second run waits until the runner has rejected the grant it would otherwise hand back.
    expect(calls(request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}]]);
    await act(async () => { rejected(); });
    await again;
    expect(calls(request)).toEqual([[RUN, BODY], [`/privilege-grants/${GRANT}/reject`, {}], [RUN, BODY]]);
  });

  it.each([
    ['a network error', new NetworkError(new TypeError('Failed to fetch'))],
    ['a server error', new ServerError(502, 'Bad gateway.', 'bad_gateway')]
  ])('says an approved run whose answer was lost may have run (%s)', async (_case, failure) => {
    renderTab({ runs: [async () => { throw needsApproval(); }, async () => { throw failure; }] });
    fireEvent.click(within(await requestRun()).getByRole('button', { name: 'Approve and run' }));
    expect(await screen.findByText(UNCONFIRMED_RUN_MESSAGE)).toBeInTheDocument();
  });

  it('stops offering a grant at its expiry and does not approve it', async () => {
    // Controlled clock: the grant is offered first, then expires only when the test moves time past it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    try {
      const soon = new Date(Date.now() + 60_000).toISOString();
      const { request } = renderTab({ runs: [async () => { throw needsApproval(soon); }] });
      const approval = await requestRun();
      expect(within(approval).getByRole('button', { name: 'Approve and run' })).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(await screen.findByText(EXPIRED_APPROVAL_MESSAGE)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve and run' })).toBeNull();
      expect(calls(request).some(([path]) => String(path).endsWith('/approve'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an approval the runner no longer accepts and does not run', async () => {
    const { request } = renderTab({
      runs: [async () => { throw needsApproval(); }],
      decide: async () => { throw new ApiError(404, 'The approval expired or was already decided. Run the action again to request a new one.', 'not_found'); }
    });
    fireEvent.click(within(await requestRun()).getByRole('button', { name: 'Approve and run' }));
    expect(await screen.findByText(/^The script did not run: The approval expired or was already decided/)).toBeInTheDocument();
    expect(calls(request).filter(([path]) => path === RUN)).toHaveLength(1);
  });

  it.each([
    ['a missing script', new ApiError(404, 'Workspace, skill or script not found. Check the script name and run it again.', 'not_found'), 'Workspace, skill or script not found. Check the script name and run it again.'],
    ['a used grant', new ApiError(404, 'Workspace not found, or the approval expired or was already used. Run the script again to request a new approval.', 'forbidden'), 'Workspace not found, or the approval expired or was already used. Run the script again to request a new approval.'],
    ['a stale digest', new ConflictError(409, 'skill digest mismatch', 'conflict'), STALE_SKILL_MESSAGE]
  ])('keeps %s after approval in the dialog', async (_case, failure, message) => {
    const { reads } = renderTab({ runs: [async () => { throw needsApproval(); }, async () => { throw failure; }] });
    fireEvent.click(within(await requestRun()).getByRole('button', { name: 'Approve and run' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Run a skill script' })).toBeInTheDocument();
    if (failure instanceof ConflictError) await waitFor(() => expect(reads.mock.calls.filter(([path]) => String(path).endsWith('/skills')).length).toBeGreaterThan(1));
  });

  it('shows the exit code and bounded output of an approved run that failed', async () => {
    renderTab({ runs: [async () => { throw needsApproval(); }, async () => {
      throw new ApiError(422, 'The skill script exited with an error.', 'execution_failed', { exitCode: 3, executionMode: 'helper-container', output: 'boom' }, { truncated: true });
    }] });
    fireEvent.click(within(await requestRun()).getByRole('button', { name: 'Approve and run' }));
    const result = await screen.findByRole('region', { name: 'lint · check.sh' });
    expect(within(result).getByText('Exited with an error')).toBeInTheDocument();
    expect(within(result).getByText('3')).toBeInTheDocument();
    expect(within(result).getByText('boom')).toBeInTheDocument();
    expect(within(result).getByText('Output is truncated.')).toBeInTheDocument();
  });
});
