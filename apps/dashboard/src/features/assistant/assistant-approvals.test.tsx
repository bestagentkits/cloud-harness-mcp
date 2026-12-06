import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DASHBOARD_PAGES } from '@/app/page-registry';
import type { CurrentPage } from '@/app/route-identity';
import { approvalFeedErrorText, shortDigest } from '@/features/approvals/approvals-model';
import { registeredPageActions } from '@/lib/page-actions';
import { POLL_INTERVALS } from '@/lib/query-client';
import { isSessionEnded, resetSessionStateForTests } from '@/lib/session-state';
import { ASSISTANT_APPROVALS_LABEL, AssistantApprovals } from './assistant-approvals';
import { createAssistantController } from './assistant-controller';

const toasts = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast-store', async (importOriginal) => ({ ...await importOriginal<object>(), toast: toasts }));

const ID = `apv_${'a'.repeat(32)}`;
const DIGEST = 'd'.repeat(64);
const WEAKENING = 'w'.repeat(64);
const WORKSPACE = `ws_${'e'.repeat(24)}`;
const CSRF = 'csrf-token-1';
const future = new Date(Date.now() + 3_600_000).toISOString();
const agentItem = {
  approvalId: ID, kind: 'agent_action', state: 'PENDING', title: 'Run tests', summary: 'test held by a project rule',
  subject: { type: 'agent', id: `agent_${'c'.repeat(24)}` }, workspaceId: WORKSPACE, decidable: true, digest: DIGEST,
  dashboardUrl: '/dashboard/approvals', createdAt: new Date().toISOString(), expiresAt: future, decidedAt: null, rememberable: true, risk: null
};
const activation = {
  ...agentItem, approvalId: `oar_${'b'.repeat(32)}`, kind: 'activation', title: 'Enable a model profile', decidable: false, digest: null,
  rememberable: false, dashboardUrl: '/dashboard/models', subject: { type: 'model_profile', id: 'fast' }, workspaceId: null
};
const reconnect = { ...activation, approvalId: `rea_${'f'.repeat(32)}`, kind: 'reauthorization', title: 'Reconnect GitHub', dashboardUrl: '/dashboard/integrations/github' };
const PREVIEW = {
  approvalId: ID, scope: 'project', projectId: `prj_${'1'.repeat(32)}`, changes: [{ path: 'rules.test', before: null, after: 'allow' }],
  weakenings: ['allows test without approval'], weakeningDigest: WEAKENING, expectedVersion: 2,
  scopeWarning: 'Every test action in this project will run without approval.'
};

type Call = { url: string; method: string; headers: Record<string, string>; credentials: RequestCredentials | undefined; body: unknown };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A fake BFF behind the real `apiClient`, so the tests see the exact request the browser sends: the
 * session bootstrap, the CSRF header and the same-origin credentials.
 */
function fakeBff(options: { items?: unknown[]; feedStatus?: number; decision?: Response; preview?: Response } = {}) {
  const calls: Call[] & { setItems?: (next: unknown[]) => void } = [];
  let items = options.items ?? [agentItem, activation];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, headers: (init.headers ?? {}) as Record<string, string>, credentials: init.credentials, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/session')) return json(200, { csrfToken: CSRF });
    if (url.includes('/approvals?')) return options.feedStatus ? json(options.feedStatus, { error: 'unavailable', message: 'down' }) : json(200, { data: { items, nextCursor: null } });
    if (url.endsWith('/remember-preview')) return options.preview ?? json(200, { data: PREVIEW });
    if (url.endsWith('/decision')) {
      const response = options.decision ?? json(200, { data: { item: { ...agentItem, state: 'APPROVED' } } });
      if (response.ok) items = items.filter((item) => (item as { approvalId: string }).approvalId !== ID);
      return response;
    }
    return json(404, { error: 'not_found', message: 'missing' });
  }));
  calls.setItems = (next) => { items = next; };
  return calls;
}

function setup(active = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><AssistantApprovals active={active} /></QueryClientProvider>);
  return userEvent.setup();
}

const feedReads = (calls: Call[]) => calls.filter((call) => call.method === 'GET' && call.url.includes('/approvals?')).length;
const decisions = (calls: Call[]) => calls.filter((call) => call.url.endsWith('/decision'));

beforeEach(() => { toasts.mockReset(); resetSessionStateForTests(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetSessionStateForTests(); });

describe('assistant approval cards', () => {
  it('shows each pending item with its kind, workspace, short digest and expiry, and links activation and reconnect items to settings only', async () => {
    fakeBff({ items: [agentItem, activation, reconnect] });
    setup();
    const pane = await screen.findByTestId('assistant-approvals');
    // A distinct name, so the Approvals page's own "Waiting on you" region is never ambiguous.
    expect(screen.getByRole('region', { name: ASSISTANT_APPROVALS_LABEL })).toBe(pane);
    expect(within(pane).getByRole('heading', { name: 'Waiting on you (3)' })).toBeInTheDocument();
    const [agent, activationCard, reconnectCard] = within(pane).getAllByTestId('approval-item');
    expect(within(agent!).getByTestId('approval-item-kind')).toHaveTextContent('Agent action');
    expect(agent).toHaveTextContent(WORKSPACE);
    expect(agent).toHaveTextContent(`Digest ${shortDigest(DIGEST)}`);
    expect(agent).not.toHaveTextContent(DIGEST);
    expect(agent).toHaveTextContent('Expires');
    expect(agent).toHaveTextContent('test held by a project rule');
    for (const name of ['Approve: Run tests', 'Approve and remember: Run tests', 'Deny: Run tests']) expect(within(agent!).getByRole('button', { name })).toBeInTheDocument();
    expect(within(activationCard!).getByTestId('approval-item-kind')).toHaveTextContent('Activation request');
    expect(within(activationCard!).queryByRole('button')).toBeNull();
    expect(within(activationCard!).getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/dashboard/models');
    expect(within(reconnectCard!).getByTestId('approval-item-kind')).toHaveTextContent('Reconnect request');
    expect(within(reconnectCard!).queryByRole('button')).toBeNull();
    expect(within(reconnectCard!).getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/dashboard/integrations/github');
  });

  it('renders nothing while nothing is waiting', async () => {
    const calls = fakeBff({ items: [] });
    const { container } = render(<QueryClientProvider client={new QueryClient()}><AssistantApprovals active /></QueryClientProvider>);
    await waitFor(() => expect(feedReads(calls)).toBe(1));
    expect(screen.queryByTestId('assistant-approvals')).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });

  it('approves only after a confirmation that repeats the full digest, with the session cookie and CSRF header, then refreshes', async () => {
    const calls = fakeBff();
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Approve: Run tests' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(`Digest ${DIGEST}`);
    expect(decisions(calls)).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(decisions(calls)).toHaveLength(1));
    const [sent] = decisions(calls);
    expect(sent).toMatchObject({ method: 'POST', credentials: 'same-origin', url: `/dashboard/api/v1/approvals/${ID}/decision`, body: { decision: 'approve', digest: DIGEST } });
    expect(sent!.headers['x-csrf-token']).toBe(CSRF);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve: Run tests' })).toBeNull());
    expect(feedReads(calls)).toBeGreaterThan(1);
    expect(toasts).toHaveBeenCalledWith({ title: 'Approved: Run tests.', variant: 'success' });
  });

  it('denies nothing when the owner cancels the confirmation', async () => {
    const calls = fakeBff();
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Deny: Run tests' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(decisions(calls)).toHaveLength(0);
  });

  it('approves and remembers with the preview’s expectedVersion and weakeningDigest after confirming its weakenings', async () => {
    const calls = fakeBff();
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Approve and remember: Run tests' }));
    const preview = await screen.findByTestId('remember-preview');
    expect(preview).toHaveTextContent('Every test action in this project will run without approval.');
    expect(within(preview).getByTestId('remember-weakenings')).toHaveTextContent('allows test without approval');
    expect(screen.getByRole('alertdialog')).toHaveTextContent(`Digest ${DIGEST}`);
    expect(decisions(calls)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Approve and write rule' }));
    await waitFor(() => expect(decisions(calls)).toHaveLength(1));
    const previewCall = calls.find((call) => call.url.endsWith('/remember-preview'));
    expect(previewCall?.headers['x-csrf-token']).toBe(CSRF);
    const [sent] = decisions(calls);
    expect(sent!.headers['x-csrf-token']).toBe(CSRF);
    expect(sent!.body).toEqual({ decision: 'approve', digest: DIGEST, remember: { expectedVersion: 2, weakeningDigest: WEAKENING } });
  });

  it.each([
    ['approval_stale', 409],
    ['approval_already_decided', 409],
    ['approval_expired', 410]
  ])('explains a %s refusal with the Approvals page message and refreshes', async (code, status) => {
    const calls = fakeBff({ decision: json(status, { error: code, message: 'refused' }) });
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Approve: Run tests' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(toasts).toHaveBeenCalledWith({ title: 'Run tests could not be approved', description: approvalFeedErrorText(code), variant: 'destructive' }));
    await waitFor(() => expect(feedReads(calls)).toBeGreaterThan(1));
  });

  it('explains a refused remember preview, writes nothing and refreshes', async () => {
    const calls = fakeBff({ preview: json(422, { error: 'remember_not_allowed', message: 'no' }) });
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Approve and remember: Run tests' }));
    await waitFor(() => expect(toasts).toHaveBeenCalledWith({ title: 'The policy preview could not be prepared', description: approvalFeedErrorText('remember_not_allowed'), variant: 'destructive' }));
    expect(screen.queryByTestId('remember-preview')).toBeNull();
    expect(decisions(calls)).toHaveLength(0);
  });

  it('reads an item past its expiry as Expired and offers no decision', async () => {
    fakeBff({ items: [{ ...agentItem, expiresAt: new Date(Date.now() - 60_000).toISOString() }] });
    setup();
    const card = await screen.findByTestId('approval-item');
    expect(card).toHaveTextContent('Expired');
    expect(within(card).queryByRole('button', { name: /Approve|Deny/u })).toBeNull();
  });

  it('polls the feed while the pane is open, so a request raised meanwhile appears', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const calls = fakeBff({ items: [] });
    setup();
    await waitFor(() => expect(feedReads(calls)).toBe(1));
    calls.setItems!([agentItem]);
    await vi.advanceTimersByTimeAsync(POLL_INTERVALS.standard);
    expect(await screen.findByRole('button', { name: 'Approve: Run tests' })).toBeInTheDocument();
    expect(feedReads(calls)).toBe(2);
  });

  it('does not poll while the pane is hidden', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const calls = fakeBff({ items: [] });
    setup(false);
    await waitFor(() => expect(feedReads(calls)).toBe(1));
    await vi.advanceTimersByTimeAsync(POLL_INTERVALS.standard * 4);
    expect(feedReads(calls)).toBe(1);
  });

  it('moves focus to a "nothing is waiting" line after the last card is decided', async () => {
    fakeBff({ items: [agentItem] });
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Deny: Run tests' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Deny' }));
    const cleared = await screen.findByText('Nothing is waiting on you.');
    await waitFor(() => expect(cleared).toHaveFocus());
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('moves focus to the list heading when the decided card is gone but others remain', async () => {
    fakeBff({ items: [agentItem, activation] });
    const user = setup();
    await user.click(await screen.findByRole('button', { name: 'Approve: Run tests' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Approve' }));
    const heading = await screen.findByRole('heading', { name: 'Waiting on you (1)' });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it('ends the session on a 401 from the feed and still says requests may be waiting', async () => {
    fakeBff({ feedStatus: 401 });
    setup();
    expect(await screen.findByTestId('assistant-approvals-unavailable')).toBeInTheDocument();
    expect(isSessionEnded()).toBe(true);
  });

  it('says the inbox could not be loaded instead of hiding it, and retries on request', async () => {
    const calls = fakeBff({ feedStatus: 503 });
    const user = setup();
    const unavailable = await screen.findByTestId('assistant-approvals-unavailable');
    expect(unavailable).toHaveTextContent('could not be loaded, so requests may be waiting');
    await user.click(within(unavailable).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(feedReads(calls)).toBe(2));
  });
});

describe('no page action can decide an approval', () => {
  const srcDir = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const sources = (function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return walk(path);
      return /\.tsx?$/u.test(name) && !/\.test\.tsx?$/u.test(name) ? [path] : [];
    });
  })(srcDir).map((path) => ({ file: relative(srcDir, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }));
  const DECIDES = /approvalFeedApi\.decide|approvalsApi\.(?:decideGrant|approvePlan|rejectPlan|decideAgentApproval)|\/decision['`]/u;
  const REGISTERS = /usePageActions\(|registerPageActions\(|from '@\/lib\/page-actions'/u;

  it('keeps every decision call in the Approvals UI, away from any module that defines or registers page actions', () => {
    const deciding = sources.filter((source) => DECIDES.test(source.text)).map((source) => source.file).sort();
    expect(deciding).toEqual(['features/approvals/approval-item-card.tsx', 'features/approvals/approvals-model.ts', 'features/approvals/approvals-page.tsx']);
    for (const file of deciding) expect(sources.find((source) => source.file === file)!.text).not.toMatch(REGISTERS);
    const catalog = sources.find((source) => source.file === 'features/assistant/page-action-catalog.ts')!.text;
    expect(catalog).not.toMatch(/approvals-model|approval-item-card|\/approvals\//u);
  });

  it('registers no page action while the cards render, and no page offers a decision action to the model', async () => {
    fakeBff();
    setup();
    await screen.findByRole('button', { name: 'Approve: Run tests' });
    expect(registeredPageActions()).toEqual([]);

    const queryClient = new QueryClient();
    for (const page of DASHBOARD_PAGES) {
      const controller = createAssistantController({ queryClient, onPending: () => {}, send: async () => ({}) });
      const current: CurrentPage = { page, navId: page.id, detail: undefined, params: {} };
      controller.setDeps({ current, location: { pathname: page.path, search: {} }, queryClient, navigate: async () => {} });
      const names = controller.actions().map((action) => action.name);
      expect(names.filter((name) => /approv|decid|deny|reject|remember/iu.test(name)), page.id).toEqual([]);
    }
  });
});
