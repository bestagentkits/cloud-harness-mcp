import { focusManager, QueryClient } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';
import { resetPreferencesForTests } from '@/lib/preferences';
import { resetSessionStateForTests } from '@/lib/session-state';

const API = '/dashboard/api/v1';
const id = (char: string) => `ntf_${char.repeat(32)}`;
const row = (char: string, overrides: Record<string, unknown> = {}) => ({
  notificationId: id(char), kind: 'agent.failed', subjectType: 'agent', subjectId: `agent_${char}`, title: `Agent ${char} failed`,
  link: '/dashboard/agents', createdAt: '2026-10-20T00:00:00.000Z', readAt: null, deliveries: [], ...overrides
});

type Handler = (url: URL, init: RequestInit) => Response | undefined;
let handler: Handler;
const calls: Array<{ method: string; path: string; search: string; body: unknown }> = [];

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

beforeEach(() => {
  resetPreferencesForTests();
  resetSessionStateForTests();
  localStorage.clear();
  calls.length = 0;
  // The Radix checkbox measures itself; jsdom has no ResizeObserver.
  if (!('ResizeObserver' in globalThis)) vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    const path = url.pathname.slice(API.length);
    calls.push({ method: init.method ?? 'GET', path, search: url.search, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path === '/session') return json({ csrfToken: 'csrf-fixture' });
    if (path === '/preferences') return json({ data: {} });
    if (path === '/profile') return json({ data: { identity: { issuer: 'i', subject: 's' }, preferences: {}, sessionExpiresAt: null } });
    if (path === '/notification-preferences' && init.method !== 'PUT') return json({ data: { preferences: [] } });
    return handler(url, init) ?? json({ data: {} });
  }));
});

function renderInbox(path = '/dashboard/inbox') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppProviders queryClient={queryClient}><RouterProvider router={createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }))} /></AppProviders>);
}

const nav = () => screen.getByRole('navigation', { name: 'Primary' });
const reads = (path: string) => calls.filter((call) => call.method === 'GET' && call.path === path);

describe('InboxPage', () => {
  it('lists notifications, shows the unread badge, and keeps the badge on the server count after mark read', async () => {
    const user = userEvent.setup();
    handler = (url, init) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 9 } });
      if (url.pathname.endsWith('/inbox')) return json({ data: { notifications: [row('a'), row('b', { readAt: '2026-10-20T00:01:00.000Z' })], nextCursor: null, unread: 2, readThrough: 7 } });
      if (url.pathname.endsWith('/inbox/read') && init.method === 'POST') return json({ data: { updated: 1, unread: 1 } });
      return undefined;
    };
    renderInbox();
    expect(await screen.findByRole('link', { name: 'Agent a failed' })).toHaveAttribute('href', '/dashboard/agents');
    expect(await screen.findByTestId('inbox-unread-count')).toHaveTextContent('2 unread');
    expect(within(nav()).getByRole('link', { name: /Inbox/ })).toHaveTextContent('2');

    await user.click(screen.getByRole('button', { name: 'Mark read: Agent a failed' }));
    await vi.waitFor(() => expect(screen.getByTestId('inbox-unread-count')).toHaveTextContent('1 unread'));
    expect(calls.find((call) => call.path === '/inbox/read')?.body).toEqual({ notificationIds: [id('a')] });
    expect(screen.queryByRole('button', { name: /Mark read/ })).toBeNull();
    expect(screen.getByTestId('inbox-badge')).toHaveTextContent('1');
    // The status is read once per document; the page never polls it.
    expect(reads('/inbox/status')).toHaveLength(1);
  });

  it('marks all through the first page watermark, even after loading more, then re-reads the first page', async () => {
    const user = userEvent.setup();
    let listed = 0;
    handler = (url, init) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 3 } });
      if (url.pathname.endsWith('/inbox/read') && init.method === 'POST') return json({ data: { updated: 3, unread: 1 } });
      if (!url.pathname.endsWith('/inbox')) return undefined;
      if (url.searchParams.get('cursor') === 'c1') return json({ data: { notifications: [row('c')], nextCursor: null, unread: 4, readThrough: 99 } });
      listed += 1;
      // A notification written while marking stays unread on the re-read.
      return listed === 1
        ? json({ data: { notifications: [row('a'), row('b')], nextCursor: 'c1', unread: 3, readThrough: 12 } })
        : json({ data: { notifications: [row('d'), row('a', { readAt: 'x' })], nextCursor: 'c2', unread: 1, readThrough: 15 } });
    };
    renderInbox();
    await screen.findByRole('link', { name: 'Agent a failed' });
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'Agent c failed' });
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    await screen.findByRole('link', { name: 'Agent d failed' });
    expect(calls.find((call) => call.path === '/inbox/read')?.body).toEqual({ all: true, through: 12 });
    expect(screen.queryByRole('link', { name: 'Agent c failed' })).toBeNull();
    expect(screen.getByTestId('inbox-unread-count')).toHaveTextContent('1 unread');
    expect(screen.getByRole('button', { name: 'Mark read: Agent d failed' })).toBeInTheDocument();
  });

  it('drops the other filter after mark all, so switching filters never shows stale rows or a stale badge', async () => {
    const user = userEvent.setup();
    let marked = false;
    handler = (url, init) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 3 } });
      if (url.pathname.endsWith('/inbox/read') && init.method === 'POST') { marked = true; return json({ data: { updated: 3, unread: 0 } }); }
      if (!url.pathname.endsWith('/inbox')) return undefined;
      const rows = ['a', 'b', 'c'].map((char) => row(char, marked ? { readAt: '2026-10-20T00:05:00.000Z' } : {}));
      if (url.searchParams.get('unread') === 'true') return json({ data: { notifications: marked ? [] : rows, nextCursor: null, unread: marked ? 0 : 3, readThrough: 5 } });
      return json({ data: { notifications: rows, nextCursor: null, unread: marked ? 0 : 3, readThrough: 5 } });
    };
    renderInbox();
    await screen.findByRole('button', { name: 'Mark read: Agent a failed' });
    await user.click(screen.getByRole('link', { name: 'Show unread only' }));
    await vi.waitFor(() => expect(reads('/inbox').filter((call) => call.search.includes('unread=true'))).toHaveLength(1));
    await user.click(await screen.findByRole('button', { name: 'Mark all read' }));
    expect(await screen.findByText('No unread notifications.')).toBeInTheDocument();
    expect(screen.queryByTestId('inbox-badge')).toBeNull();

    // The cached "all" page predates the mark: it must be re-read, never shown or counted.
    await user.click(screen.getByRole('link', { name: 'Show all' }));
    expect(screen.queryByTestId('inbox-badge')).toBeNull();
    expect(screen.queryByRole('button', { name: /Mark read/ })).toBeNull();
    expect(await screen.findByRole('link', { name: 'Agent a failed' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mark read/ })).toBeNull();
    expect(screen.getByTestId('inbox-unread-count')).toHaveTextContent('0 unread');
    expect(screen.queryByTestId('inbox-badge')).toBeNull();
    expect(reads('/inbox').filter((call) => !call.search.includes('unread=true'))).toHaveLength(2);
    expect(reads('/inbox/status')).toHaveLength(1);
  });

  it('does not re-read the list when the window regains focus, as the classic page did not', async () => {
    handler = (url) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 1 } });
      if (url.pathname.endsWith('/inbox')) return json({ data: { notifications: [row('a')], nextCursor: null, unread: 1, readThrough: 3 } });
      return undefined;
    };
    renderInbox();
    await screen.findByRole('link', { name: 'Agent a failed' });
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    act(() => { focusManager.setFocused(undefined); });
    expect(reads('/inbox')).toHaveLength(1);
  });

  it('opens a page React serves as a client navigation and any other page as a document link', async () => {
    const user = userEvent.setup();
    handler = (url) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 2 } });
      if (url.pathname.endsWith('/inbox')) return json({ data: { notifications: [
        row('a', { link: '/dashboard/approvals' }),
        row('b', { link: '/dashboard/automations/runs/wfl_1', links: { trace: '/dashboard/traces/trc_1' } })
      ], nextCursor: null, unread: 2, readThrough: 3 } });
      return undefined;
    };
    renderInbox();
    expect(await screen.findByRole('link', { name: 'Agent b failed' })).toHaveAttribute('href', '/dashboard/automations/runs/wfl_1');
    expect(screen.getByRole('link', { name: 'Trace' })).toHaveAttribute('href', '/dashboard/traces/trc_1');
    const approvals = screen.getByRole('link', { name: 'Agent a failed' });
    expect(approvals).toHaveAttribute('href', '/dashboard/approvals');
    await user.click(approvals);
    expect(await screen.findByRole('heading', { level: 1, name: 'Approvals' })).toBeInTheDocument();
    // A client navigation keeps the document, so the shell's status is still the one read.
    expect(reads('/inbox/status')).toHaveLength(1);
  });

  it('keeps a row unread and says so when marking it fails', async () => {
    const user = userEvent.setup();
    handler = (url, init) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 1 } });
      if (url.pathname.endsWith('/inbox/read') && init.method === 'POST') return json({ error: 'unavailable', message: 'Notifications are temporarily unavailable.' }, 503);
      if (url.pathname.endsWith('/inbox')) return json({ data: { notifications: [row('a')], nextCursor: null, unread: 1, readThrough: 3 } });
      return undefined;
    };
    renderInbox('/dashboard/inbox?unread=1');
    await user.click(await screen.findByRole('button', { name: 'Mark read: Agent a failed' }));
    expect(await screen.findByText('The notification could not be marked read.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark read: Agent a failed' })).toBeEnabled();
    expect(screen.getByTestId('inbox-unread-count')).toHaveTextContent('1 unread');
    expect(reads('/inbox')[0]?.search).toBe('?limit=50&unread=true');
    expect(screen.getByRole('link', { name: 'Show all' })).toHaveAttribute('href', '/dashboard/inbox');
  });

  it('says notifications are off, and hides the nav entry, when the feature is disabled', async () => {
    handler = (url) => (url.pathname.endsWith('/inbox/status') || url.pathname.endsWith('/inbox')
      ? json({ error: 'feature_disabled', message: 'Notifications are disabled.' }, 503)
      : undefined);
    renderInbox();
    expect(await screen.findByText('Notifications are turned off on this instance.')).toBeInTheDocument();
    expect(within(nav()).queryByRole('link', { name: /Inbox/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
  });

  it('reports an outage truthfully with a retry, and keeps the nav entry', { timeout: 15_000 }, async () => {
    handler = (url) => (url.pathname.endsWith('/inbox/status') || url.pathname.endsWith('/inbox')
      ? json({ error: 'unavailable', message: 'Notifications are temporarily unavailable.' }, 503)
      : undefined);
    renderInbox();
    // The page retries a server failure as every read does, then reports it.
    expect(await screen.findByRole('button', { name: 'Retry' }, { timeout: 8_000 })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The server could not answer');
    expect(within(nav()).getByRole('link', { name: /Inbox/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('saves the whole preference matrix and reports stopped deliveries', async () => {
    const user = userEvent.setup();
    handler = (url, init) => {
      if (url.pathname.endsWith('/inbox/status')) return json({ data: { enabled: true, unread: 0 } });
      if (url.pathname.endsWith('/inbox')) return json({ data: { notifications: [], nextCursor: null, unread: 0, readThrough: null } });
      if (url.pathname.endsWith('/notification-preferences') && init.method === 'PUT') return json({ data: { preferences: [{ channel: 'github', kind: 'agent.failed', enabled: false }], revoked: 2 } });
      return undefined;
    };
    renderInbox();
    expect(await screen.findByText('Your inbox is empty.')).toBeInTheDocument();
    await user.click(await screen.findByRole('checkbox', { name: 'GitHub comment status for Agent failed' }));
    await user.click(screen.getByRole('button', { name: 'Save preferences' }));
    expect(await screen.findByText('Preferences saved. 2 pending delivery(ies) stopped.')).toBeInTheDocument();
    const put = calls.find((call) => call.method === 'PUT' && call.path === '/notification-preferences');
    const preferences = (put?.body as { preferences: Array<{ channel: string; kind: string; enabled: boolean }> }).preferences;
    expect(preferences).toHaveLength(12);
    expect(preferences.filter((entry) => !entry.enabled)).toEqual([{ channel: 'github', kind: 'agent.failed', enabled: false }]);
    expect(screen.getByRole('checkbox', { name: 'GitHub comment status for Agent failed' })).not.toBeChecked();
  });
});
