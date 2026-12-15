import { expect, type Page, test } from '@playwright/test';
import { AFTER_MARK_ALL, FIRST_PAGE, HOSTILE, nid, notification, PREFERENCES, SECOND_PAGE, STATUS_ON, TRACE_ID, WORKFLOW_ID } from './fixtures/inbox';
import { answer, expectNoSeriousA11yViolations, expectPage, type ReadHandler, sidebarLink, watchConsole } from './support';
import { stubBff, writesTo } from './write-support';

// The notification inbox (classic `dashboard-inbox.js`, ported for #554): newest first, links
// followed only when they are relative Dashboard paths, mark read one by one or up to the
// first page's insertion watermark, and the per-kind delivery preferences.

const API = '/dashboard/api/v1';

/** `/inbox` answers by cursor: the first page (a list of handlers is used in order) or page two. */
function inboxReads(first: ReadHandler | ReadHandler[], status: ReadHandler = answer(200, STATUS_ON)) {
  const firstPages = Array.isArray(first) ? first : [first];
  let served = 0;
  const list: ReadHandler = (route) => {
    if (new URL(route.request().url()).searchParams.get('cursor') === 'cursor-page-2') return answer(200, SECOND_PAGE)(route);
    const handler = firstPages[Math.min(served, firstPages.length - 1)];
    served += 1;
    return handler?.(route);
  };
  return { '/inbox/status': status, '/inbox': list, '/notification-preferences': answer(200, PREFERENCES) };
}

async function openInbox(page: Page, reads: Record<string, ReadHandler | ReadHandler[]>, writes: Record<string, ReadHandler | ReadHandler[]> = {}, path = '/dashboard/inbox') {
  const recorded = await stubBff(page, { reads, writes });
  await page.goto(path);
  await expectPage(page, 'inbox');
  return recorded;
}

const row = (page: Page, title: string | RegExp) => page.getByTestId('inbox-list').getByRole('row').filter({ hasText: title });

test('lists notifications with delivery and read state in words, and follows only safe links', async ({ page }) => {
  const problems = watchConsole(page);
  await openInbox(page, inboxReads(answer(200, FIRST_PAGE)));
  await expect(page.getByTestId('inbox-unread-count')).toHaveText('3 unread');
  await expect(page.getByTestId('inbox-badge')).toHaveText('3');

  const run = row(page, 'Automation failed: acme/widgets#7');
  await expect(run.getByRole('link', { name: 'Automation failed: acme/widgets#7' })).toHaveAttribute('href', `/dashboard/automations/runs/${WORKFLOW_ID}`);
  const related = run.getByRole('list', { name: 'Related links' });
  await expect(related.getByRole('link', { name: 'Source' })).toHaveAttribute('href', 'https://github.com/acme/widgets/issues/7');
  await expect(related.getByRole('link', { name: 'Source' })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(related.getByRole('link', { name: 'Trace' })).toHaveAttribute('href', `/dashboard/traces/${TRACE_ID}`);
  await expect(related.getByRole('link', { name: 'Pull request' })).toHaveAttribute('target', '_blank');
  await expect(run).toContainText('Unread');
  await expect(run).toContainText('Inbox: delivered');
  await expect(run).toContainText('MCP Events: failed (http_5xx)');
  await expect(row(page, 'Agent completed')).toContainText('GitHub comment status: stopped');
  await expect(row(page, 'Agent completed').getByRole('button')).toHaveCount(0);

  // Hostile titles are text; unsafe primary and related links are not followed at all.
  const hostile = row(page, HOSTILE);
  await expect(hostile.getByRole('link')).toHaveCount(0);
  await expect(row(page, 'Approval decided: push').getByRole('link')).toHaveCount(0);
  await expect(page.locator('main img')).toHaveCount(0);
  await expect(page.locator('main a[href^="javascript:"], main a[href*="evil.example.test"], main a[href*="token@"], main a[href*=".."]')).toHaveCount(0);
  // No inline style in the rendered rows (the Radix checkboxes below position their hidden inputs through the CSSOM).
  await expect(page.getByTestId('inbox-list').locator('[style]')).toHaveCount(0);

  await expect(page.getByRole('checkbox', { name: 'GitHub comment status for Agent completed' })).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'MCP Events for Agent completed' })).toBeChecked();
  await expectNoSeriousA11yViolations(page);
  expect(problems).toEqual([]);
});

test('marking one read sends its id with the CSRF header and updates the row and badge', async ({ page }) => {
  const writes = await openInbox(page, inboxReads(answer(200, FIRST_PAGE)), { 'POST /inbox/read': answer(200, { data: { updated: 1, unread: 2 } }) });
  await row(page, 'Automation failed: acme/widgets#7').getByRole('button', { name: 'Mark read: Automation failed: acme/widgets#7' }).click();
  await expect(page.getByTestId('inbox-unread-count')).toHaveText('2 unread');
  await expect(page.getByTestId('inbox-badge')).toHaveText('2');
  const [write] = writesTo(writes, 'POST', '/inbox/read');
  expect(write?.body).toEqual({ notificationIds: [nid('a')] });
  expect(write?.csrf).toBeTruthy();
  await expect(row(page, 'Automation failed: acme/widgets#7').getByRole('button')).toHaveCount(0);
});

test('mark all covers the first page watermark, even after Load more, and a newer arrival stays unread', async ({ page }) => {
  const writes = await openInbox(page, inboxReads([answer(200, FIRST_PAGE), answer(200, AFTER_MARK_ALL)]), {
    'POST /inbox/read': answer(200, { data: { updated: 3, unread: 1 } })
  });
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(row(page, 'Automation completed: acme/widgets#3')).toBeVisible();
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await expect(row(page, 'Agent failed: arrived while marking')).toBeVisible();
  expect(writesTo(writes, 'POST', '/inbox/read').map((write) => write.body)).toEqual([{ all: true, through: 41 }]);
  expect(writesTo(writes, 'POST', '/inbox/read')[0]?.csrf).toBeTruthy();
  // The list was re-read from its first page rather than guessed.
  await expect(row(page, 'Automation completed: acme/widgets#3')).toHaveCount(0);
  await expect(row(page, 'Agent failed: arrived while marking')).toContainText('Unread');
  await expect(page.getByTestId('inbox-unread-count')).toHaveText('1 unread');
  await expect(page.getByTestId('inbox-badge')).toHaveText('1');
});

test('a failed mark-all or mark-one changes nothing and says so', async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  await openInbox(page, inboxReads(answer(200, FIRST_PAGE)), { 'POST /inbox/read': answer(503, { error: 'unavailable', message: 'Notifications are temporarily unavailable.' }) });
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.getByText('Notifications could not be marked read.').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark all read' })).toBeEnabled();
  await row(page, 'Automation failed: acme/widgets#7').getByRole('button', { name: /Mark read/ }).click();
  await expect(page.getByText('The notification could not be marked read.').first()).toBeVisible();
  await expect(row(page, 'Automation failed: acme/widgets#7')).toContainText('Unread');
  await expect(page.getByTestId('inbox-unread-count')).toHaveText('3 unread');
});

test('mark all is never sent without a watermark', async ({ page }) => {
  const writes = await openInbox(page, inboxReads(answer(200, { data: { ...FIRST_PAGE.data, readThrough: null } })));
  await expect(page.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  expect(writesTo(writes, 'POST', '/inbox/read')).toHaveLength(0);
});

test('saving preferences sends the whole matrix with the CSRF header and reports stopped deliveries', async ({ page }) => {
  const writes = await openInbox(page, inboxReads(answer(200, FIRST_PAGE)), {
    'PUT /notification-preferences': [answer(200, { data: { preferences: [{ channel: 'mcp_event', kind: 'agent.failed', enabled: false }], revoked: 2 } }), answer(503, { error: 'unavailable', message: 'Notifications are temporarily unavailable.' })]
  });
  await page.getByRole('checkbox', { name: 'MCP Events for Agent failed' }).click();
  await page.getByRole('checkbox', { name: 'GitHub comment status for Agent completed' }).click();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByText('Preferences saved. 2 pending delivery(ies) stopped.').first()).toBeVisible();
  const [write] = writesTo(writes, 'PUT', '/notification-preferences');
  const preferences = (write?.body as { preferences: Array<{ channel: string; kind: string; enabled: boolean }> }).preferences;
  expect(preferences).toHaveLength(12);
  expect(preferences.filter((entry) => !entry.enabled)).toEqual([{ channel: 'mcp_event', kind: 'agent.failed', enabled: false }]);
  expect(write?.csrf).toBeTruthy();
  // The server's answer is what the form shows now.
  await expect(page.getByRole('checkbox', { name: 'GitHub comment status for Agent completed' })).toBeChecked();

  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByTestId('form-error')).toContainText('Preferences could not be saved.');
});

test('the unread filter is a URL param that survives a reload, and nothing polls at rest', async ({ page }) => {
  await page.clock.install();
  const lists: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.startsWith(`${API}/inbox`)) lists.push(`${url.pathname.slice(API.length)}${url.search}`);
  });
  await openInbox(page, inboxReads(answer(200, { data: { notifications: [notification('a')], nextCursor: null, unread: 1, readThrough: 5 } })), {}, '/dashboard/inbox?unread=1');
  await expect(page.getByRole('link', { name: 'Show all' })).toHaveAttribute('href', '/dashboard/inbox');
  await page.reload();
  await expectPage(page, 'inbox');
  await expect(page.getByRole('link', { name: 'Show all' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  // One status read and one list read per document load, the filter kept from the URL.
  expect([...lists].sort()).toEqual(['/inbox/status', '/inbox/status', '/inbox?limit=50&unread=true', '/inbox?limit=50&unread=true']);
  await page.clock.runFor(120_000);
  await page.waitForLoadState('networkidle');
  expect(lists).toHaveLength(4);

  await page.getByRole('link', { name: 'Show all' }).click();
  await expect(page).toHaveURL(/\/dashboard\/inbox$/);
  await expect(page.getByRole('link', { name: 'Show unread only' })).toHaveAttribute('href', '/dashboard/inbox?unread=1');
});

test('turned off: the nav entry is hidden and the page says why, unlike an outage', async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  const off = answer(503, { error: 'feature_disabled', message: 'Notifications are disabled.' });
  await stubBff(page, { reads: { '/inbox/status': off, '/inbox': off, '/notification-preferences': off } });
  await page.goto('/dashboard/inbox');
  await expect(page.getByTestId('page-title')).toHaveText('Inbox');
  await expect(page.getByText('Notifications are turned off on this instance.')).toBeVisible();
  await expect(sidebarLink(page, 'inbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Mark all read' })).toHaveCount(0);
});

test('unavailable: the nav entry stays and the list failure offers a retry', async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  const down = answer(503, { error: 'unavailable', message: 'Notifications are temporarily unavailable.' });
  await openInbox(page, { '/inbox/status': down, '/inbox': [down, down, down, answer(200, FIRST_PAGE)], '/notification-preferences': answer(200, PREFERENCES) });
  await expect(page.getByRole('alert').filter({ hasText: 'The server could not answer' })).toBeVisible({ timeout: 15_000 });
  await expect(sidebarLink(page, 'inbox')).toBeVisible();
  await expect(page.getByTestId('inbox-badge')).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(row(page, 'Automation failed: acme/widgets#7')).toBeVisible();
  // A successful list read proves notifications are on, so the badge shows its count.
  await expect(page.getByTestId('inbox-badge')).toHaveText('3');
});

test('the nav entry and badge appear on other pages once the status answers', async ({ page }) => {
  await stubBff(page, { reads: inboxReads(answer(200, FIRST_PAGE)) });
  await page.goto('/dashboard/workspaces');
  await expectPage(page, 'workspaces');
  await expect(page.getByTestId('inbox-badge')).toHaveText('3');
  await sidebarLink(page, 'inbox').click();
  await expectPage(page, 'inbox');
  await expect(row(page, 'Automation failed: acme/widgets#7')).toBeVisible();
});
