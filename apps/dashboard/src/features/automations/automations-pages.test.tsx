import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, ConflictError, ServerError } from '@/lib/api-client';
import { resetSessionStateForTests } from '@/lib/session-state';
import type { AutomationConnection, AutomationDelivery, AutomationRule, AutomationWorkflow, CodingReceipt, WorkflowDetail } from './automations-model';
import { AutomationConnectionsPage } from './connections-page';
import { AutomationDeliveriesPage } from './deliveries-page';
import { RuleDialog } from './rule-dialog';
import { AutomationRunDetailPage } from './run-detail-page';
import { AutomationRunsPage } from './runs-page';

// Obviously fake placeholders in the shape of real values, never real credentials.
const GENERATED_SECRET = `whsec_fixture_${'g'.repeat(32)}`;
const LINEAR_SECRET = `lin_wh_fixture_${'l'.repeat(24)}`;
const LINEAR_API_KEY = `lin_api_fixture_${'k'.repeat(24)}`;
const JIRA_API_TOKEN = `jira_fixture_${'j'.repeat(24)}`;
const CONNECTION_ID = `whc_${'a'.repeat(32)}`;
const WORKFLOW_ID = `wfl_${'c'.repeat(32)}`;
const DELIVERY_ID = `dlv_${'d'.repeat(32)}`;
const PROJECT_ID = `prj_${'p'.repeat(24)}`;
const APPROVAL_ID = `apv_${'e'.repeat(32)}`;
const TRACE_ID = `trc_${'t'.repeat(26)}`;
const AGENT_ID = `agent_${'g'.repeat(24)}`;
const NOW = '2026-12-01T10:00:00.000Z';
const RULE_ID = `arl_${'b'.repeat(32)}`;
const UNAVAILABLE = new ServerError(503, 'Automations are temporarily unavailable.');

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

  it('tells a Linear owner that a pasted secret is stored and not shown', async () => {
    stubReads({ '/automations/connections': { connections: [connection({ provider: 'linear', name: 'Linear' }), connection({ id: `whc_${'f'.repeat(32)}` })] }, '/automations/health': { health: [] } });
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret of Linear' }));
    expect(await screen.findByTestId('automation-rotate-dialog')).toHaveTextContent('Paste the secret Linear issued below to store it; nothing is shown.');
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

  it.each([
    ['linear', 'Linear', { apiKey: LINEAR_API_KEY }],
    ['jira', 'Jira', { email: 'bot@example.com', apiToken: JIRA_API_TOKEN }]
  ] as const)('sends %s outbound credentials fenced on the generation and clears the write-only input first', async (provider, name, fields) => {
    const target = connection({ provider, name, generation: 5, ...(provider === 'jira' ? { config: { baseUrl: 'https://example.atlassian.net' } } : {}) });
    stubReads({ '/automations/connections': { connections: [target] }, '/automations/health': { health: [] } });
    let settle: (value: unknown) => void = () => undefined;
    const request = vi.spyOn(apiClient, 'request').mockImplementation(() => new Promise((resolve) => { settle = resolve; }) as never);
    renderPage(<AutomationConnectionsPage />);
    fireEvent.click(await screen.findByRole('button', { name: `Outbound credentials of ${name}` }));
    const dialog = await screen.findByTestId('automation-credentials-dialog');
    const secretField = within(dialog).getByLabelText(provider === 'jira' ? 'API token' : 'API key');
    if (provider === 'jira') fireEvent.change(within(dialog).getByLabelText('Account email'), { target: { value: 'bot@example.com' } });
    fireEvent.change(secretField, { target: { value: provider === 'jira' ? JIRA_API_TOKEN : LINEAR_API_KEY } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save credentials' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(`/automations/connections/${CONNECTION_ID}`, { method: 'PATCH', body: { expectedGeneration: 5, ...fields } }));
    // While the request is in flight the credential is already gone from the form.
    expect(secretField).toHaveValue('');
    expect(document.body.innerHTML).not.toContain(provider === 'jira' ? JIRA_API_TOKEN : LINEAR_API_KEY);
    settle({ data: { connection: { ...target, generation: 6, outboundConfigured: true } } });
    await waitFor(() => expect(screen.queryByTestId('automation-credentials-dialog')).toBeNull());
  });

  it('links each connection card to its deliveries', async () => {
    stubReads({ '/automations/connections': { connections: [connection()] }, '/automations/health': { health: [] } });
    renderPage(<AutomationConnectionsPage />);
    expect(await screen.findByRole('link', { name: 'Deliveries of acme GitHub' })).toHaveAttribute('href', `/automations/deliveries?connectionId=${CONNECTION_ID}`);
  });

  it('shows the disabled state page-wide', async () => {
    stubReads({ '/automations/connections': new ServerError(503, 'Automations are disabled on this instance (set AUTOMATIONS_ENABLED=true on api and runner).'), '/automations/health': { health: [] } });
    renderPage(<AutomationConnectionsPage />);
    expect(await screen.findByTestId('automations-blocked')).toHaveTextContent('Automations are disabled on this instance');
    expect(screen.queryByRole('button', { name: 'New connection' })).toBeNull();
  });
});

describe('Automations rule dialog', () => {
  function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
    return {
      id: RULE_ID, connectionId: CONNECTION_ID, name: 'Triage', enabled: false, generation: 4,
      match: { repository: 'acme/app', events: ['issues'], label: 'agent' },
      action: { profileId: 'default', instructions: 'Fix it.', proxyOperations: ['files_read'] },
      createdAt: NOW, updatedAt: NOW, ...overrides
    } as AutomationRule;
  }

  it('re-seeds an edit from the latest rule after a 409 and fences the retry on its generation', async () => {
    const latest = rule({ name: 'Triage (edited elsewhere)', generation: 5, action: { profileId: 'default', instructions: 'Newer instructions.', proxyOperations: ['files_read'] } } as Partial<AutomationRule>);
    stubReads({ '/automations/rules': { rules: [latest] } });
    const request = vi.spyOn(apiClient, 'request')
      .mockRejectedValueOnce(new ConflictError(409, 'The rule changed since you opened it.', 'conflict'))
      .mockResolvedValueOnce({ data: { rule: { ...latest, generation: 6 } } } as never);
    const onOpenChange = vi.fn();
    renderPage(<RuleDialog open rule={rule()} connections={[connection()]} profiles={[{ id: 'default', displayName: 'Default' }]} onOpenChange={onOpenChange} />);
    const dialog = await screen.findByTestId('automation-rule-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(request).toHaveBeenNthCalledWith(1, `/automations/rules/${RULE_ID}`, expect.objectContaining({ method: 'PATCH', body: expect.objectContaining({ expectedGeneration: 4, name: 'Triage' }) })));
    // The form now shows the rule as it is, and the conflict message stays until the next save.
    await waitFor(() => expect(within(dialog).getByLabelText('Rule name')).toHaveValue('Triage (edited elsewhere)'));
    expect(within(dialog).getByLabelText('Instructions')).toHaveValue('Newer instructions.');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('This item changed after you opened it.');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(request).toHaveBeenNthCalledWith(2, `/automations/rules/${RULE_ID}`, expect.objectContaining({
      method: 'PATCH', body: expect.objectContaining({ expectedGeneration: 5, name: 'Triage (edited elsewhere)', action: expect.objectContaining({ instructions: 'Newer instructions.' }) })
    })));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});

describe('Automations runs', () => {
  it('still lists runs when only the rules read fails, showing the rule id', async () => {
    stubReads({ '/automations/workflows': { workflows: [workflow()] }, '/automations/rules': UNAVAILABLE });
    renderPage(<AutomationRunsPage search={{}} onSearch={() => undefined} />);
    expect(await screen.findByText(RULE_ID)).toBeInTheDocument();
    expect(screen.getByTestId('automation-rule-names-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-blocked')).toBeNull();
  });

  it('blocks the page when the runs read itself is unavailable', async () => {
    stubReads({ '/automations/workflows': UNAVAILABLE, '/automations/rules': { rules: [] } });
    renderPage(<AutomationRunsPage search={{}} onSearch={() => undefined} />);
    expect(await screen.findByTestId('automations-blocked')).toHaveTextContent('Automations are temporarily unavailable');
  });
});

describe('Automations run detail', () => {
  function detail(overrides: Partial<WorkflowDetail> = {}): WorkflowDetail {
    return { workflow: workflow(), result: null, transitions: [], actions: [], actionsCursor: null, ...overrides };
  }

  it('shows a waiting run with its approval, coding summary and receipts, and pages older receipts', async () => {
    const waiting = workflow({ state: 'WAITING_FOR_HUMAN', approvalId: APPROVAL_ID, agentId: AGENT_ID, coding: { projectId: PROJECT_ID, phase: 'verifying', branch: 'agent/fix-7', commitSha: null, prNumber: 12, prUrl: 'https://github.com/acme/app/pull/12', traceId: TRACE_ID } });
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
    // Traces are React routes: the coding trace opens its trace page, the run's trace link the
    // agent's filtered traces list.
    expect(within(coding).getByRole('link', { name: `Open trace ${TRACE_ID}` })).toHaveAttribute('href', `/traces/${TRACE_ID}`);
    expect(within(screen.getByTestId('automation-run-facts')).getByRole('link', { name: 'View trace' })).toHaveAttribute('href', `/traces?agentId=${AGENT_ID}`);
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

  it('links no trace for a malformed trace or agent id', async () => {
    const odd = workflow({ agentId: 'agent_x&workspaceId=1', coding: { projectId: PROJECT_ID, phase: 'verifying', branch: 'agent/fix-7', commitSha: null, prNumber: null, prUrl: null, traceId: 'javascript:alert(1)' } });
    stubReads({ [`/automations/workflows/${WORKFLOW_ID}`]: detail({ workflow: odd }), '/automations/rules': { rules: [] } });
    renderPage(<AutomationRunDetailPage workflowId={WORKFLOW_ID} />);
    const facts = await screen.findByTestId('automation-run-facts');
    expect(within(facts).queryByRole('link', { name: 'View trace' })).toBeNull();
    expect(within(facts).getByText('Trace', { selector: 'dt' }).nextElementSibling).toHaveTextContent('Not started');
    expect(within(screen.getByTestId('automation-coding')).queryByRole('link', { name: /Open trace/ })).toBeNull();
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

  it('still lists deliveries when only the connections read fails, showing the connection id', async () => {
    stubReads({ '/automations/deliveries': { deliveries: [delivery] }, '/automations/connections': UNAVAILABLE });
    renderPage(<AutomationDeliveriesPage search={{}} onSearch={() => undefined} />);
    expect(await screen.findByText(CONNECTION_ID)).toBeInTheDocument();
    expect(screen.getByTestId('automation-connection-names-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('automations-blocked')).toBeNull();
  });

  it('offers no replay for a delivery the runner marks not replayable', async () => {
    stubReads({ '/automations/deliveries': { deliveries: [{ ...delivery, replayable: false }] }, '/automations/connections': { connections: [] } });
    renderPage(<AutomationDeliveriesPage search={{}} onSearch={() => undefined} />);
    expect(await screen.findByText('gh-delivery-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Replay/ })).toBeNull();
  });
});
