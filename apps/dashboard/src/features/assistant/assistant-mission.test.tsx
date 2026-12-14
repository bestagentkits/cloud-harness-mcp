import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageById, type PageId } from '@/app/page-registry';
import type { CurrentPage } from '@/app/route-identity';
import { agentDetailQuery } from '@/features/agents/agent-queries';
import type { PreparedMutation } from '@/lib/page-actions';
import { POLL_INTERVALS } from '@/lib/query-client';
import { resetSessionStateForTests } from '@/lib/session-state';
import { createAssistantController, type PendingRequest } from './assistant-controller';
import { MISSION_EDIT_OPERATIONS, MISSION_READ_OPERATIONS, missionStartBody, missionStatusSummary, missionsPath, trackedMission, trackMission } from './assistant-mission';
import { ASSISTANT_MISSION_LABEL, AssistantMission, missionAgentHref } from './assistant-mission-panel';

const toasts = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast-store', async (importOriginal) => ({ ...await importOriginal<object>(), toast: toasts }));

const WORKSPACE = `ws_${'e'.repeat(24)}`;
const AGENT = `agent_${'c'.repeat(24)}`;
const PROMPT_MARKER = 'PROMPT-MARKER-never-stored';

function setup(pageId: PageId, params: Record<string, string> = {}, send?: (mutation: PreparedMutation) => Promise<unknown>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = pageById(pageId);
  const shown: Array<PendingRequest | undefined> = [];
  const sender = vi.fn<(mutation: PreparedMutation) => Promise<unknown>>(send ?? (async () => ({ data: { agentId: AGENT, status: 'SPAWNING', generation: 1, replayed: false } })));
  const controller = createAssistantController({ queryClient, onPending: (request) => shown.push(request), send: sender });
  const current: CurrentPage = { page, navId: page.id, detail: undefined, params };
  controller.setDeps({ current, location: { pathname: page.path, search: {} }, queryClient, navigate: vi.fn(async () => {}) });
  const actions = controller.actions();
  const action = (name: string) => {
    const found = actions.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`missing ${name}`);
    return found;
  };
  const context = (callId: string) => ({ callId, conversationId: 'c', agent: 'a', signal: new AbortController().signal });
  return { controller, shown, send: sender, actions, action, context, queryClient };
}

const liveAgent = (status = 'RUNNING') => ({
  agentId: AGENT, workspaceId: WORKSPACE, status, prompt: PROMPT_MARKER,
  mission: {
    rootAgentId: AGENT, state: 'ACTIVE', members: 3, activeChildren: 2, deadlineAt: new Date(Date.now() + 3_600_000).toISOString(),
    budget: { maxCostMicros: 5_000_000, maxInputTokens: 2_000_000, maxOutputTokens: 200_000, maxDurationSeconds: 3_600, maxConcurrentChildren: 3 },
    remaining: { costMicros: 4_000_000, inputTokens: 1_500_000, outputTokens: 150_000 }
  }
});

beforeEach(() => { toasts.mockReset(); resetSessionStateForTests(); trackMission(undefined); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); trackMission(undefined); localStorage.clear(); sessionStorage.clear(); });

describe('mission start body', () => {
  it('builds a root mission with a shared pool and a smaller root reservation', () => {
    const body = missionStartBody({ prompt: '  Fix the flaky test  ', budgetUsd: 8, durationMinutes: 30, maxConcurrentChildren: 2 }, 'dashboard-mission-fixed');
    expect(body).toEqual({
      prompt: 'Fix the flaky test',
      idempotencyKey: 'dashboard-mission-fixed',
      proxyOperations: [...MISSION_READ_OPERATIONS],
      mission: { budget: { maxCostMicros: 8_000_000, maxInputTokens: 2_000_000, maxOutputTokens: 200_000, maxDurationSeconds: 1_800, maxConcurrentChildren: 2 } },
      ttlSeconds: 1_800, maxCostMicros: 2_000_000, maxInputTokens: 500_000, maxOutputTokens: 50_000
    });
    expect(missionStartBody({ prompt: 'x', access: 'edit' }).proxyOperations).toEqual([...MISSION_EDIT_OPERATIONS]);
    expect(String(missionStartBody({ prompt: 'x' }).idempotencyKey)).toMatch(/^dashboard-mission-[A-Za-z0-9-]{36}$/);
  });

  it('summarizes scalars only, never the prompt or other agent fields', () => {
    const summary = missionStatusSummary(liveAgent() as never);
    expect(summary).toEqual({
      tracked: true, agentId: AGENT, workspaceId: WORKSPACE, status: 'RUNNING', missionState: 'ACTIVE', members: 3, activeChildren: 2,
      deadlineAt: expect.any(String), remainingCostMicros: 4_000_000, maxCostMicros: 5_000_000
    });
    expect(JSON.stringify(summary)).not.toContain(PROMPT_MARKER);
    expect(missionStatusSummary(undefined)).toEqual({ tracked: false });
  });
});

describe('mission page actions', () => {
  it('are offered on Home and the workspace cockpit only', () => {
    expect(setup('overview').actions.map((action) => action.name)).toEqual(expect.arrayContaining(['prepare_mission_start', 'read_mission_status']));
    expect(setup('workspace', { workspaceId: WORKSPACE }).actions.map((action) => action.name)).toEqual(expect.arrayContaining(['prepare_mission_start', 'read_mission_status', 'prepare_workspace_lease_renew']));
    for (const pageId of ['projects', 'agents', 'secrets', 'approvals'] as const) {
      expect(setup(pageId).actions.map((action) => action.name)).not.toContain('prepare_mission_start');
    }
    expect(setup('overview').action('prepare_mission_start').sensitivity).toBe('mutate');
    expect(setup('overview').action('prepare_mission_start').parameters?.required).toEqual(expect.arrayContaining(['prompt', 'workspaceId']));
    expect(setup('workspace', { workspaceId: WORKSPACE }).action('prepare_mission_start').parameters?.properties).not.toHaveProperty('workspaceId');
  });

  it('sends nothing before the owner confirms, then tracks the started mission', async () => {
    const { controller, shown, send, action, context } = setup('workspace', { workspaceId: WORKSPACE });
    const approval = controller.confirm('prepare_mission_start', 'call-1', { prompt: 'Fix the flaky test', budgetUsd: 2 });
    await vi.waitFor(() => expect(shown.at(-1)).toBeDefined());
    const pending = shown.at(-1)!;
    expect(pending.mutation).toMatchObject({ method: 'POST', path: missionsPath(WORKSPACE), confirmLabel: 'Start mission', destructive: false });
    expect(pending.mutation.path).toBe(`/workspaces/${WORKSPACE}/missions`);
    expect(pending.mutation.body).toMatchObject({ prompt: 'Fix the flaky test', mission: { budget: { maxCostMicros: 2_000_000 } } });
    expect(pending.mutation.body).not.toHaveProperty('parentAgentId');
    expect(send).not.toHaveBeenCalled();
    expect(trackedMission()).toBeUndefined();
    await expect(action('prepare_mission_start').handler({ prompt: 'x' }, context('call-1'))).rejects.toThrow('not confirmed');

    await controller.approve(pending);
    await expect(approval).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(trackedMission()).toEqual({ agentId: AGENT, workspaceId: WORKSPACE });
    await expect(action('prepare_mission_start').handler({}, context('call-1'))).resolves.toEqual({ sent: true, method: 'POST', path: missionsPath(WORKSPACE), agentId: AGENT, workspaceId: WORKSPACE });
  });

  it('takes the workspace from the arguments on Home and refuses a malformed one', async () => {
    const { controller, shown, action, context } = setup('overview');
    void controller.confirm('prepare_mission_start', 'call-1', { prompt: 'Review the README', workspaceId: WORKSPACE });
    await vi.waitFor(() => expect(shown.at(-1)).toBeDefined());
    expect(shown.at(-1)!.mutation.path).toBe(missionsPath(WORKSPACE));

    await expect(controller.confirm('prepare_mission_start', 'call-2', { prompt: 'x', workspaceId: '../ws' })).resolves.toBe(true);
    await expect(action('prepare_mission_start').handler({}, context('call-2'))).rejects.toThrow();
    expect(shown).toHaveLength(1);
  });

  it('refuses control characters, unknown fields and out-of-range budgets before anything is shown', async () => {
    const { controller, shown } = setup('workspace', { workspaceId: WORKSPACE });
    for (const args of [
      { prompt: 'bad‮prompt' }, { prompt: 'x', parentAgentId: AGENT }, { prompt: 'x', budgetUsd: 5_000 },
      { prompt: 'x', maxConcurrentChildren: 99 }, { prompt: '' }, { prompt: 'x', access: 'admin' }
    ]) await controller.confirm('prepare_mission_start', 'call-x', args);
    expect(shown).toHaveLength(0);
    void controller.confirm('prepare_mission_start', 'call-ok', { prompt: 'line one\nline two\tindented' });
    await vi.waitFor(() => expect(shown).toHaveLength(1));
  });

  it('keeps a sent start a success when tracking throws, and tracks nothing for a refused start', async () => {
    const refused = setup('workspace', { workspaceId: WORKSPACE }, async () => { throw new Error('policy refused'); });
    void refused.controller.confirm('prepare_mission_start', 'call-1', { prompt: 'x' });
    await vi.waitFor(() => expect(refused.shown.at(-1)).toBeDefined());
    await refused.controller.approve(refused.shown.at(-1)!);
    expect(trackedMission()).toBeUndefined();

    const { controller, shown, action, context } = setup('workspace', { workspaceId: WORKSPACE });
    void controller.confirm('prepare_mission_start', 'call-2', { prompt: 'x' });
    await vi.waitFor(() => expect(shown.at(-1)).toBeDefined());
    const pending = shown.at(-1)!;
    await controller.approve({ ...pending, mutation: { ...pending.mutation, onSent: () => { throw new Error('host bug'); } } });
    await expect(action('prepare_mission_start').handler({}, context('call-2'))).resolves.toMatchObject({ sent: true, agentId: AGENT });
  });

  it('reads the tracked mission status as scalars', async () => {
    const { action, context, queryClient } = setup('overview');
    await expect(action('read_mission_status').handler({}, context('r1'))).resolves.toEqual({ tracked: false });
    trackMission({ agentId: AGENT, workspaceId: WORKSPACE });
    queryClient.setQueryData(agentDetailQuery(AGENT, WORKSPACE).queryKey, { data: liveAgent() } as never);
    const status = await action('read_mission_status').handler({}, context('r2'));
    expect(status).toMatchObject({ tracked: true, agentId: AGENT, missionState: 'ACTIVE', members: 3 });
    expect(JSON.stringify(status)).not.toContain(PROMPT_MARKER);
  });
});

describe('assistant mission panel', () => {
  function fakeBff(agent: () => unknown) {
    const reads: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/session')) return new Response(JSON.stringify({ csrfToken: 'csrf' }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes(`/agents/${AGENT}`)) {
        reads.push(url);
        return new Response(JSON.stringify({ data: agent() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'not_found', message: 'missing' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }));
    return reads;
  }

  function renderPanel(active = true) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(<QueryClientProvider client={queryClient}><AssistantMission active={active} /></QueryClientProvider>);
  }

  it('renders nothing until a mission was started', () => {
    fakeBff(() => liveAgent());
    renderPanel();
    expect(screen.queryByRole('region', { name: ASSISTANT_MISSION_LABEL })).toBeNull();
  });

  it('shows state, members, deadline and the cost pool, and links to the agent page', async () => {
    fakeBff(() => liveAgent());
    trackMission({ agentId: AGENT, workspaceId: WORKSPACE });
    renderPanel();
    const region = await screen.findByRole('region', { name: ASSISTANT_MISSION_LABEL });
    await waitFor(() => expect(screen.getByTestId('assistant-mission-facts')).toBeTruthy());
    expect(region.textContent).toContain('Members: 3 (2 active of 3 allowed)');
    expect(region.textContent).toContain('Pool cost committed');
    expect(region.textContent).not.toContain(PROMPT_MARKER);
    expect(screen.getByRole('link', { name: 'Open the mission agent' }).getAttribute('href')).toBe(missionAgentHref(AGENT, WORKSPACE));
    expect(missionAgentHref(AGENT, WORKSPACE)).toBe(`/dashboard/agents/${AGENT}?workspaceId=${WORKSPACE}`);
    // Nothing about the mission reaches browser storage.
    const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    for (const marker of [AGENT, PROMPT_MARKER, WORKSPACE]) expect(stored).not.toContain(marker);
  });

  it('polls while the mission is live and the pane is open, and stops once it ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let status = 'RUNNING';
    const reads = fakeBff(() => liveAgent(status));
    trackMission({ agentId: AGENT, workspaceId: WORKSPACE });
    renderPanel();
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVALS.live); });
    await waitFor(() => expect(reads).toHaveLength(2));
    status = 'SUCCEEDED';
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVALS.live); });
    await waitFor(() => expect(reads).toHaveLength(3));
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVALS.live * 3); });
    expect(reads).toHaveLength(3);
  });

  it('does not poll while the pane is closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = fakeBff(() => liveAgent());
    trackMission({ agentId: AGENT, workspaceId: WORKSPACE });
    renderPanel(false);
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVALS.live * 3); });
    expect(reads).toHaveLength(1);
  });

  it('says so when the status cannot be read, and Dismiss stops following the mission', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).endsWith('/session')
      ? new Response(JSON.stringify({ csrfToken: 'csrf' }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ error: 'unavailable', message: 'down' }), { status: 503, headers: { 'content-type': 'application/json' } }))));
    trackMission({ agentId: AGENT, workspaceId: WORKSPACE });
    renderPanel();
    expect(await screen.findByTestId('assistant-mission-unavailable')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(trackedMission()).toBeUndefined();
    expect(screen.queryByRole('region', { name: ASSISTANT_MISSION_LABEL })).toBeNull();
  });
});
