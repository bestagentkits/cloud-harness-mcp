import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, ConflictError, ServerError } from '@/lib/api-client';
import { resetSessionStateForTests } from '@/lib/session-state';
import type { AutomationConnection, AutomationDelivery, AutomationWorkflow, CodingReceipt, WorkflowDetail } from './automations-model';
import { AutomationConnectionsPage } from './connections-page';
import { AutomationDeliveriesPage } from './deliveries-page';
import { AutomationRunDetailPage } from './run-detail-page';

// Obviously fake placeholders in the shape of real values, never real credentials.
const GENERATED_SECRET = `whsec_fixture_${'g'.repeat(32)}`;
const LINEAR_SECRET = `lin_wh_fixture_${'l'.repeat(24)}`;
const CONNECTION_ID = `whc_${'a'.repeat(32)}`;
const WORKFLOW_ID = `wfl_${'c'.repeat(32)}`;
const DELIVERY_ID = `dlv_${'d'.repeat(32)}`;
const PROJECT_ID = `prj_${'p'.repeat(24)}`;
const APPROVAL_ID = `apv_${'e'.repeat(32)}`;
const TRACE_ID = `trc_${'t'.repeat(26)}`;
const NOW = '2026-12-01T10:00:00.000Z';

function connection(overrides: Partial<AutomationConnection> = {}): AutomationConnection {
  return {
    id: CONNECTION_ID, provider: 'github', name: 'acme GitHub', enabled: true, generation: 3, webhookPath: `/webhooks/automations/${CONNECTION_ID}`,
    secretRotatedAt: NOW, lastDeliveryAt: null, secretSource: 'generated', createdAt: NOW, updatedAt: NOW, ...overrides
  };
}

function workflow(overrides: Partial<AutomationWorkflow> = {}): AutomationWorkflow {
  return {
    id: WORKFLOW_ID, ruleId: `arl_${'b'.repeat(32)}`, ruleGeneration: 1, connectionId: CONNECTION_ID, deliveryId: DELIVERY_ID, eventType: 'github.issue.label_added',
    repository: 'acme/app', resourceNumber: 7, resourceUrl: 'https://github.com/acme/app/issues/7', label: 'agent', state: 'RUNNING', workspaceId: null, agentId: null,
    agentStatus: null, errorCode: null, publishState: 'NONE', usage: null, createdAt: NOW, updatedAt: NOW, terminalAt: null, ...overrides
  };
}

function receipt(id: string, overrides: Partial<CodingReceipt> = {}): CodingReceipt {
  return {
    actionId: id, origin: 'runner', step: 'verify', actionClass: 'exec', repository: 'acme/app', branch: null, paths: [], command: ['npm', 'test'],
    decision: 'ALLOW', reasonCode: 'policy.allow', state: 'COMPLETED', projectId: PROJECT_ID, globalRevisionId: 'grv_1', projectRevisionId: 'prv_1',
    inputFingerprint: null, traceId: null, outcome: { exitCode: 0 }, createdAt: NOW, ...overrides
  };
}

let queryClient: QueryClient;

function renderPage(ui: ReactNode) {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const router = createRouter({ routeTree: createRootRoute({ component: () => <>{ui}</> }), history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
  return router;
}

/** Answers reads by path; anything unlisted is an empty envelope. */
function stubReads(reads: Record<string, unknown>) {
  return vi.spyOn(apiClient, 'get').mockImplementation(async (path: string) => {
    if (path in reads) {
      const value = reads[path];
      if (value instanceof Error) throw value;
      return (typeof value === 'function' ? (value as (path: string) => unknown)(path) : { data: value }) as never;
    }
    return { data: {} } as never;
  });
}

beforeEach(() => {
  resetSessionStateForTests();
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => { vi.restoreAllMocks(); queryClient.clear(); });

describe('Automations connections', () => {
  it('reveals a generated secret once and drops it from the page on dismiss', async () => {
    stubReads({ '/automations/connections': { connections: [] }, '/automations/health': { health: [] } });
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ data: { connection: connection(), secret: GENERATED_SECRET } } as never);
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const dialog = await screen.findByTestId('automation-connection-dialog');
    fireEvent.change(within(dialog).getByLabelText('Connection name'), { target: { value: 'acme GitHub' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('/automations/connections', { method: 'POST', body: { provider: 'github', name: 'acme GitHub' } }));
    const reveal = await screen.findByTestId('automation-secret-reveal');
    expect(within(reveal).getByDisplayValue(GENERATED_SECRET)).toBeInTheDocument();
    // The answer never reaches the query cache.
    expect(JSON.stringify(queryClient.getQueryCache().getAll().map((query) => query.state.data))).not.toContain(GENERATED_SECRET);
    fireEvent.click(within(reveal).getByRole('button', { name: 'I saved the secret' }));
    await waitFor(() => expect(screen.queryByTestId('automation-secret-reveal')).toBeNull());
    expect(document.body.innerHTML).not.toContain(GENERATED_SECRET);
  });

  it('clears the reveal on pagehide', async () => {
    stubReads({ '/automations/connections': { connections: [connection()] }, '/automations/health': { health: [] } });
    vi.spyOn(apiClient, 'request').mockResolvedValue({ data: { connection: connection({ generation: 4 }), secret: GENERATED_SECRET } } as never);
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret of acme GitHub' }));
    const dialog = await screen.findByTestId('automation-rotate-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Rotate/ }));
    expect(await screen.findByDisplayValue(GENERATED_SECRET)).toBeInTheDocument();
    fireEvent(window, new Event('pagehide'));
    await waitFor(() => expect(document.body.innerHTML).not.toContain(GENERATED_SECRET));
  });

  it('sends a supplied Linear signing secret write-only and reveals nothing', async () => {
    stubReads({ '/automations/connections': { connections: [] }, '/automations/health': { health: [] } });
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ data: { connection: connection({ provider: 'linear', secretSource: 'supplied' }) } } as never);
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'New connection' }));
    const dialog = await screen.findByTestId('automation-connection-dialog');
    fireEvent.change(within(dialog).getByLabelText('Connection name'), { target: { value: 'Linear' } });
    fireEvent.change(within(dialog).getByLabelText('Provider'), { target: { value: 'linear' } });
    fireEvent.change(await within(dialog).findByLabelText(/Linear signing secret/), { target: { value: LINEAR_SECRET } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('/automations/connections', {
      method: 'POST', body: { provider: 'linear', name: 'Linear', signingSecret: LINEAR_SECRET }
    }));
    await waitFor(() => expect(screen.queryByTestId('automation-connection-dialog')).toBeNull());
    expect(screen.queryByTestId('automation-secret-reveal')).toBeNull();
    expect(document.body.innerHTML).not.toContain(LINEAR_SECRET);
  });

  it('rotates a Linear connection to a supplied secret fenced on its generation', async () => {
    const linear = connection({ provider: 'linear', name: 'Linear', generation: 6 });
    stubReads({ '/automations/connections': { connections: [linear] }, '/automations/health': { health: [] } });
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ data: { connection: { ...linear, secretSource: 'supplied', generation: 7 } } } as never);
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret of Linear' }));
    const dialog = await screen.findByTestId('automation-rotate-dialog');
    fireEvent.change(within(dialog).getByLabelText(/signing secret/i), { target: { value: LINEAR_SECRET } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Rotate/ }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(`/automations/connections/${CONNECTION_ID}/rotate-secret`, {
      method: 'POST', body: { expectedGeneration: 6, signingSecret: LINEAR_SECRET }
    }));
    await waitFor(() => expect(screen.queryByTestId('automation-rotate-dialog')).toBeNull());
    expect(screen.queryByTestId('automation-secret-reveal')).toBeNull();
  });

  it('keeps a 409 in the rotate dialog and refetches the connections', async () => {
    const get = stubReads({ '/automations/connections': { connections: [connection()] }, '/automations/health': { health: [] } });
    vi.spyOn(apiClient, 'request').mockRejectedValue(new ConflictError(409, 'Changed elsewhere', 'conflict'));
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret of acme GitHub' }));
    const dialog = await screen.findByTestId('automation-rotate-dialog');
    const before = get.mock.calls.filter(([path]) => path === '/automations/connections').length;
    fireEvent.click(within(dialog).getByRole('button', { name: /Rotate/ }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(get.mock.calls.filter(([path]) => path === '/automations/connections').length).toBeGreaterThan(before));
    expect(screen.queryByTestId('automation-secret-reveal')).toBeNull();
  });

  it('shows the disabled state page-wide', async () => {
    stubReads({ '/automations/connections': new ServerError(503, 'Automations are disabled on this instance (set AUTOMATIONS_ENABLED=true on api and runner).'), '/automations/health': { health: [] } });
    renderPage(<AutomationConnectionsPage />);
    expect(await screen.findByTestId('automations-blocked')).toHaveTextContent('Automations are disabled on this instance');
    expect(screen.queryByRole('button', { name: 'New connection' })).toBeNull();
  });
});

describe('Automations run detail', () => {
  function detail(overrides: Partial<WorkflowDetail> = {}): WorkflowDetail {
    return { workflow: workflow(), result: null, transitions: [], actions: [], actionsCursor: null, ...overrides };
  }

  it('shows a waiting run with its approval, coding summary and receipts, and pages older receipts', async () => {
    const waiting = workflow({ state: 'WAITING_FOR_HUMAN', approvalId: APPROVAL_ID, coding: { projectId: PROJECT_ID, phase: 'verifying', branch: 'agent/fix-7', commitSha: null, prNumber: 12, prUrl: 'https://github.com/acme/app/pull/12', traceId: TRACE_ID } });
    const get = stubReads({
      [`/automations/workflows/${WORKFLOW_ID}`]: (path: string) => path,
      '/automations/rules': { rules: [] }
    });
    get.mockImplementation(async (path: string, options?: { query?: Record<string, unknown> }) => {
      if (path === '/automations/rules') return { data: { rules: [] } } as never;
      return (options?.query?.actionsCursor === 'older'
        ? { data: detail({ workflow: waiting, actions: [receipt('act_old', { decision: 'DENY', reasonCode: 'policy.deny' })] }) }
        : { data: detail({ workflow: waiting, actions: [receipt('act_new', { decision: 'REQUIRE_APPROVAL', reasonCode: 'policy.approval', outcome: { approvalId: APPROVAL_ID } })], actionsCursor: 'older' }) }) as never;
    });
    renderPage(<AutomationRunDetailPage workflowId={WORKFLOW_ID} />);
    const waitingCallout = await screen.findByTestId('automation-run-waiting');
    expect(within(waitingCallout).getByRole('link', { name: /Approvals page/ })).toHaveAttribute('href', '/approvals');
    const coding = screen.getByTestId('automation-coding');
    expect(within(coding).getByRole('link', { name: '#12' })).toHaveAttribute('href', 'https://github.com/acme/app/pull/12');
    expect(within(coding).getByText('policy.approval')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel run' })).toBeInTheDocument();
    fireEvent.click(within(coding).getByRole('button', { name: 'Show older actions' }));
    expect(await within(coding).findByText('policy.deny')).toBeInTheDocument();
    expect(within(coding).getByText('policy.approval')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith(`/automations/workflows/${WORKFLOW_ID}`, expect.objectContaining({ query: { actionsCursor: 'older' } }));
  });

  it('cancels a running run with an empty body', async () => {
    stubReads({ [`/automations/workflows/${WORKFLOW_ID}`]: detail(), '/automations/rules': { rules: [] } });
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ data: {} } as never);
    renderPage(<AutomationRunDetailPage workflowId={WORKFLOW_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel run' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: /Cancel run/ }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(`/automations/workflows/${WORKFLOW_ID}/cancel`, { method: 'POST', body: {} }));
  });

  it('offers no cancel on a finished run and renders the result as plain text', async () => {
    stubReads({ [`/automations/workflows/${WORKFLOW_ID}`]: detail({ workflow: workflow({ state: 'COMPLETED' }), result: '<b>done</b>' }), '/automations/rules': { rules: [] } });
    renderPage(<AutomationRunDetailPage workflowId={WORKFLOW_ID} />);
    expect(await screen.findByTestId('automation-run-result')).toHaveTextContent('<b>done</b>');
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });
});

describe('Automations deliveries', () => {
  const delivery: AutomationDelivery = {
    id: DELIVERY_ID, connectionId: CONNECTION_ID, providerDeliveryId: 'gh-delivery-1', providerEvent: 'issues', eventType: 'github.issue.label_added',
    repository: 'acme/app', resourceNumber: 7, label: 'agent', state: 'PROCESSED', outcome: 'matched', workflowsCreated: 1, replayable: true, receivedAt: NOW
  };

  it('replays a delivery fenced on the state it showed', async () => {
    stubReads({ '/automations/deliveries': { deliveries: [delivery] }, '/automations/connections': { connections: [connection()] } });
    const request = vi.spyOn(apiClient, 'request').mockResolvedValue({ data: { outcome: 'matched', workflowIds: [WORKFLOW_ID] } } as never);
    renderPage(<AutomationDeliveriesPage search={{}} onSearch={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Replay delivery gh-delivery-1' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Replay delivery' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(`/automations/deliveries/${DELIVERY_ID}/replay`, { method: 'POST', body: { expectedState: 'PROCESSED' } }));
  });

  it('offers no replay for a delivery the runner marks not replayable', async () => {
    stubReads({ '/automations/deliveries': { deliveries: [{ ...delivery, replayable: false }] }, '/automations/connections': { connections: [] } });
    renderPage(<AutomationDeliveriesPage search={{}} onSearch={() => undefined} />);
    expect(await screen.findByText('gh-delivery-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Replay/ })).toBeNull();
  });
});
