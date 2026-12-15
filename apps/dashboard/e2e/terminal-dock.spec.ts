import { expect, type Page, type Route, test } from '@playwright/test';
import { activeWorkspace, WORKSPACE_ID, workspacesList } from './fixtures/workspaces';
import { answer, expectNoSeriousA11yViolations, expectPage, sidebarLink, stubReads, watchConsole } from './support';

// The persistent terminal dock (#701, Classic #426) and the Terminal Hub. A scripted fake runner
// answers every terminal call for any number of shells, so the suite proves what the operator
// sees and what the browser sends: one dock outside routed content, several tabs, route changes
// that never close or replay a shell, hide versus detach versus close, re-attach after a reload,
// expiry and runner restart, shared ownership with the cockpit tab, and bounded long-polls.

const API = '/dashboard/api/v1';
const OTHER_WS = 'ws_soonsoonsoonsoonsoo01';
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

type Shell = { terminalId: string; workspaceId: string; status: string; cursor: number; queue: string[]; endWith?: string | number | undefined; createdAt: string };
type Write = { path: string; body: unknown; csrf: string | undefined };

function fakeRunner({ running = [] as Array<{ terminalId: string; workspaceId: string; output?: string }> } = {}) {
  const shells = new Map<string, Shell>();
  const reads: Array<{ terminalId: string; cursor: string }> = [];
  const writes: Write[] = [];
  let opened = 0;
  const add = (terminalId: string, workspaceId: string, output: string) => {
    shells.set(terminalId, { terminalId, workspaceId, status: 'running', cursor: 0, queue: [b64(output)], createdAt: new Date(Date.now() - 300_000).toISOString() });
  };
  for (const entry of running) add(entry.terminalId, entry.workspaceId, entry.output ?? `${entry.terminalId}-replay\r\n$ `);
  const view = (shell: Shell) => ({ terminalId: shell.terminalId, workspaceId: shell.workspaceId, status: shell.status, cols: 80, rows: 24, createdAt: shell.createdAt, idleExpiresAt: new Date(Date.now() + 1_800_000).toISOString() });
  const listed = (workspaceId?: string) => ({ data: { terminals: [...shells.values()].filter((shell) => !workspaceId || shell.workspaceId === workspaceId).map(view) } });

  const handler = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.slice(API.length);
    const parts = path.split('/');
    const workspaceId = parts[2] ?? '';
    if (request.method() === 'GET' && path === '/terminals') return answer(200, listed())(route);
    if (request.method() === 'GET' && /^\/workspaces\/[^/]+\/terminals$/.test(path)) return answer(200, listed(workspaceId))(route);
    const shell = shells.get(decodeURIComponent(parts[4] ?? ''));
    if (request.method() === 'GET' && path.endsWith('/output')) {
      reads.push({ terminalId: parts[4] ?? '', cursor: url.searchParams.get('cursor') ?? '' });
      if (!shell) return answer(404, { error: 'not_found', message: 'Terminal not found.' })(route);
      if (typeof shell.endWith === 'number') return answer(shell.endWith, { error: 'gone', message: 'Gone.' })(route);
      if (typeof shell.endWith === 'string') { shell.status = shell.endWith; shell.endWith = undefined; }
      if (url.searchParams.get('cursor') === '0') shell.cursor = 0;
      const next = shell.queue.shift();
      if (!next) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return answer(200, { data: { terminal: view(shell), data: '', nextCursor: String(shell.cursor), missedBytes: 0, more: false } })(route);
      }
      shell.cursor += Buffer.from(next, 'base64').length;
      return answer(200, { data: { terminal: view(shell), data: next, nextCursor: String(shell.cursor), missedBytes: 0, more: false } })(route);
    }
    if (request.method() === 'POST') {
      writes.push({ path, body: request.postDataJSON(), csrf: request.headers()['x-csrf-token'] });
      if (/^\/workspaces\/[^/]+\/terminals$/.test(path)) {
        const terminalId = `term_dockshell${String(++opened).padStart(12, '0')}`;
        add(terminalId, workspaceId, `shell-${opened}-ready\r\n$ `);
        return answer(200, { data: { terminal: view(shells.get(terminalId)!) } })(route);
      }
      if (!shell) return answer(404, { error: 'not_found' })(route);
      if (path.endsWith('/close')) shell.status = 'closed';
      return answer(200, { data: { terminal: view(shell) } })(route);
    }
    return route.fallback();
  };
  return { shells, reads, writes, handler, opens: () => writes.filter((write) => /\/terminals$/.test(write.path)) };
}

/**
 * Output long-polls the browser has open right now, and the most at once. An aborted read ends at
 * once in the browser even while the fake runner still parks it, so this counts the client side.
 */
function trackLongPolls(page: Page) {
  const live = { inFlight: 0, peak: 0 };
  const isRead = (url: string) => url.includes('/terminals/') && url.includes('/output');
  page.on('request', (request) => { if (isRead(request.url())) { live.inFlight += 1; live.peak = Math.max(live.peak, live.inFlight); } });
  const done = (request: { url: () => string }) => { if (isRead(request.url())) live.inFlight -= 1; };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  return live;
}

async function setup(page: Page, runner: ReturnType<typeof fakeRunner>) {
  const ws = `/workspaces/${WORKSPACE_ID}`;
  await stubReads(page, {
    '/workspaces': answer(200, workspacesList),
    [ws]: answer(200, { data: activeWorkspace }),
    '/terminals': runner.handler,
    [`${ws}/terminals`]: runner.handler,
    [`/workspaces/${OTHER_WS}/terminals`]: runner.handler
  });
  await page.route(`**${API}/workspaces/*/terminals/**`, runner.handler);
  await page.route(`**${API}/workspaces/*/terminals`, runner.handler);
}

const trigger = (page: Page) => page.getByRole('button', { name: 'Terminal dock', exact: true });
const dock = (page: Page) => page.getByTestId('terminal-dock');
const dockTabs = (page: Page) => dock(page).getByRole('tablist', { name: 'Open terminals' }).getByRole('tab');
const dockStatus = (page: Page) => dock(page).getByTestId('dock-terminal-status');
const dockRows = (page: Page) => dock(page).locator('[data-terminal] .xterm-rows');
const shortcut = (page: Page) => page.keyboard.press('Control+Shift+Backquote');

async function openShell(page: Page, workspace?: string) {
  await dock(page).getByRole('button', { name: 'New or attach' }).click();
  if (workspace) await dock(page).getByLabel('Workspace').selectOption(workspace);
  await dock(page).getByRole('button', { name: 'Open terminal' }).click();
  await expect(dockStatus(page)).toContainText('Running');
}

test('the header button and Ctrl+Shift+` open one dock outside routed content; nothing is read before it opens', async ({ page }) => {
  const problems = watchConsole(page);
  const runner = fakeRunner();
  await setup(page, runner);
  const requested: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/terminals')) requested.push(request.url()); });
  await page.goto('/dashboard/agents');
  await expectPage(page, 'agents');
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger(page)).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Backquote');
  await page.waitForLoadState('networkidle');
  expect(requested).toEqual([]);

  await shortcut(page);
  await expect(dock(page)).toBeVisible();
  await expect(trigger(page)).toHaveAttribute('aria-expanded', 'true');
  expect(await dock(page).evaluate((element) => Boolean(element.closest('main')))).toBe(false);
  await expect(dock(page).getByLabel('Workspace')).toHaveValue(WORKSPACE_ID);
  // Only ACTIVE workspaces are offered.
  await expect(dock(page).getByLabel('Workspace').locator('option')).toHaveCount(2);
  await expect(dock(page)).toContainText('never on the Cloud Harness host');
  await expectNoSeriousA11yViolations(page);

  await dock(page).getByRole('button', { name: 'Hide terminal dock' }).click();
  await expect(dock(page)).toBeHidden();
  await expect(trigger(page)).toBeFocused();
  await trigger(page).click();
  await expect(dock(page)).toBeVisible();
  // Escape outside a terminal hides it too.
  await page.keyboard.press('Escape');
  await expect(dock(page)).toBeHidden();
  expect(runner.writes).toEqual([]);
  expect(problems).toEqual([]);
});

test('two tabs survive route changes: no close, no second open and no replay; only the shown tab reads', async ({ page }) => {
  const runner = fakeRunner();
  await setup(page, runner);
  const live = trackLongPolls(page);
  await page.goto('/dashboard');
  await expectPage(page, 'overview');
  await trigger(page).click();
  await openShell(page);
  await expect(dockRows(page)).toContainText('shell-1-ready');
  await openShell(page, OTHER_WS);
  await expect(dockRows(page)).toContainText('shell-2-ready');
  await expect(dockTabs(page)).toHaveCount(2);
  await expect(dockTabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  expect(runner.opens().map((write) => write.path)).toEqual([`/workspaces/${WORKSPACE_ID}/terminals`, `/workspaces/${OTHER_WS}/terminals`]);
  expect(runner.opens().every((write) => typeof write.csrf === 'string' && write.csrf.length > 0)).toBe(true);

  // Arrow keys move between tabs; the first shell shows its own output again.
  await dockTabs(page).nth(1).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(dockTabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(dockTabs(page).nth(0)).toBeFocused();
  await expect(dockRows(page)).toContainText('shell-1-ready');

  const first = 'term_dockshell000000000001';
  runner.shells.get(first)!.queue.push(b64('after-navigation\r\n'));
  // A tab switch cancels one read as the next starts; from here on nothing switches.
  await expect.poll(() => live.inFlight).toBeLessThanOrEqual(1);
  live.peak = live.inFlight;
  for (const target of ['agents', 'activity', 'workspaces'] as const) {
    await sidebarLink(page, target).click();
    await expectPage(page, target);
    await expect(dock(page)).toBeVisible();
  }
  await expect(dockRows(page)).toContainText('after-navigation');
  await expect(dockTabs(page)).toHaveCount(2);
  expect(runner.writes.filter((write) => write.path.endsWith('/close'))).toEqual([]);
  expect(runner.opens()).toHaveLength(2);
  // Each shell was read from cursor 0 exactly once: nothing was replayed by a route change.
  expect(runner.reads.filter((read) => read.terminalId === first && read.cursor === '0')).toHaveLength(1);
  expect(await dockRows(page).innerText()).toMatch(/^(?![\s\S]*shell-1-ready[\s\S]*shell-1-ready)/);
  // Route changes do not remount the dock, and the unselected tab does not poll: one long-poll at most.
  expect(live.peak).toBeLessThanOrEqual(1);
});

test('hide pauses without ending the shell; Detach lets go without ending it; Close ends it after a confirmation', async ({ page }) => {
  const runner = fakeRunner();
  await setup(page, runner);
  await page.goto('/dashboard/agents');
  await trigger(page).click();
  await openShell(page);
  const id = 'term_dockshell000000000001';
  await expect(dockRows(page)).toContainText('shell-1-ready');

  // Focus is in the shell after it opens; leave it first, as the chord belongs to the shell there.
  await page.keyboard.press('Control+Shift+F6');
  await shortcut(page);
  await expect(dock(page)).toBeHidden();
  const readsWhileHidden = runner.reads.length;
  runner.shells.get(id)!.queue.push(b64('while-hidden\r\n'));
  await page.waitForTimeout(1_200);
  expect(runner.reads.length - readsWhileHidden).toBeLessThanOrEqual(1);
  await shortcut(page);
  await expect(dockRows(page)).toContainText('while-hidden');
  expect(runner.writes.filter((write) => write.path.endsWith('/close'))).toEqual([]);

  await dock(page).getByRole('button', { name: /^Detach/ }).click();
  await expect(dockTabs(page)).toHaveCount(0);
  expect(runner.writes.filter((write) => write.path.endsWith('/close'))).toEqual([]);
  // The detached shell is still running and offered for re-attach.
  const offers = dock(page).getByRole('list', { name: 'Running terminals' });
  await expect(offers).toContainText(id);
  await offers.getByRole('button', { name: `Attach ${id}` }).click();
  await expect(dockStatus(page)).toContainText('Running');

  await dock(page).getByRole('button', { name: /^Close/ }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Close this terminal?' });
  await expect(dialog).toContainText('Unsaved work in that shell is lost');
  await dialog.getByRole('button', { name: 'Close terminal' }).click();
  await expect(dockStatus(page)).toContainText('Closed');
  const closes = runner.writes.filter((write) => write.path.endsWith('/close'));
  expect(closes).toEqual([{ path: `/workspaces/${WORKSPACE_ID}/terminals/${id}/close`, body: {}, csrf: expect.any(String) }]);
  await expect(dock(page).getByRole('button', { name: 'New session' })).toBeVisible();
});

test('after a reload the dock re-attaches a running shell from the server list and replays it', async ({ page }) => {
  const id = 'term_survivesreloadxx000001';
  const runner = fakeRunner({ running: [{ terminalId: id, workspaceId: OTHER_WS, output: 'kept-by-the-runner\r\n' }] });
  await setup(page, runner);
  await page.goto('/dashboard/activity');
  await page.reload();
  await expectPage(page, 'activity');
  await trigger(page).click();
  const offers = dock(page).getByRole('list', { name: 'Running terminals' });
  await expect(offers).toContainText('billing');
  await offers.getByRole('button', { name: `Attach ${id}` }).click();
  await expect(dockStatus(page)).toContainText('Running');
  await expect(dockRows(page)).toContainText('kept-by-the-runner');
  expect(runner.reads[0]).toEqual({ terminalId: id, cursor: '0' });
  expect(runner.opens()).toEqual([]);
  // Nothing about the shell was kept in the browser.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(stored).not.toContain(id);
  expect(stored).not.toContain('kept-by-the-runner');
});

test('an idle expiry shows Timed out and a runner restart shows No longer available', async ({ page }) => {
  const runner = fakeRunner();
  await setup(page, runner);
  await page.goto('/dashboard/agents');
  await trigger(page).click();
  await openShell(page);
  runner.shells.get('term_dockshell000000000001')!.endWith = 'timed_out';
  await expect(dockStatus(page)).toContainText('Timed out');
  await expect(dockStatus(page)).toContainText('reached its idle or lifetime limit');

  await dock(page).getByRole('button', { name: 'New session' }).click();
  await expect(dockStatus(page)).toContainText('Running');
  // The runner restarted: it no longer knows the terminal.
  runner.shells.delete('term_dockshell000000000002');
  await expect(dockStatus(page)).toContainText('No longer available');
  await expect(dockStatus(page)).toContainText('Terminals are not resumed after a runner restart.');
});

test('the dock and the cockpit Terminal tab share one shell: Full page moves it, one reader at a time', async ({ page }) => {
  const runner = fakeRunner();
  await setup(page, runner);
  const live = trackLongPolls(page);
  await page.goto('/dashboard/agents');
  await trigger(page).click();
  await openShell(page);
  const id = 'term_dockshell000000000001';
  await expect(dockRows(page)).toContainText('shell-1-ready');

  await dock(page).getByRole('button', { name: /^Full page/ }).click();
  await expectPage(page, 'workspace');
  await expect(dock(page)).toBeHidden();
  const cockpit = page.getByRole('group', { name: 'Terminal', exact: true });
  await expect(cockpit.locator('.xterm-rows')).toContainText('shell-1-ready');
  await expect(page.getByTestId('terminal-status')).toContainText('Running');
  expect(runner.opens()).toHaveLength(1);

  // Reopening the dock moves the emulator there; the cockpit says where it went.
  await trigger(page).click();
  await expect(dockRows(page)).toContainText('shell-1-ready');
  await expect(page.getByTestId('terminal-shown-elsewhere')).toBeVisible();
  await page.getByTestId('terminal-shown-elsewhere').getByRole('button', { name: 'Show here' }).click();
  await expect(cockpit.locator('.xterm-rows')).toContainText('shell-1-ready');
  await expect(dock(page).getByTestId('dock-shown-elsewhere')).toBeVisible();

  // Keys typed in the cockpit go to the one shell once; no second writer exists.
  await cockpit.click();
  await page.keyboard.type('pwd');
  await expect.poll(() => runner.writes.filter((write) => write.path.endsWith('/input')).map((write) => Buffer.from((write.body as { data: string }).data, 'base64').toString('utf8')).join('')).toBe('pwd');
  expect(runner.reads.filter((read) => read.terminalId === id && read.cursor === '0')).toHaveLength(1);
  expect(live.peak).toBeLessThanOrEqual(1);
  // The cockpit list offers no second re-attach for a shell a view already reads.
  await expect(page.getByRole('button', { name: `Re-attach ${id}` })).toHaveCount(0);
});

test('the Terminal Hub is in the sidebar and palette, and Open in dock attaches without a second reader', async ({ page }) => {
  const id = 'term_hubhubhubhubhubhub0001';
  const runner = fakeRunner({ running: [{ terminalId: id, workspaceId: WORKSPACE_ID, output: 'hub-shell\r\n' }] });
  await setup(page, runner);
  await page.goto('/dashboard');
  await page.locator('nav[aria-label=Primary] [data-nav-id="terminals"]').click();
  await expect(page.getByTestId('page-title')).toHaveText('Terminals');
  await expect(page.locator('nav[aria-label=Primary] [aria-current=page]')).toHaveAttribute('data-nav-id', 'terminals');
  await page.getByRole('button', { name: `Open in dock ${id}` }).click();
  await expect(dock(page)).toBeVisible();
  await expect(dockRows(page)).toContainText('hub-shell');
  await expect(dockTabs(page)).toHaveCount(1);
  // Asking again selects the same tab instead of attaching twice.
  await page.getByRole('button', { name: `Open in dock ${id}` }).click();
  await expect(dockTabs(page)).toHaveCount(1);
  expect(runner.reads.filter((read) => read.terminalId === id && read.cursor === '0')).toHaveLength(1);

  await page.getByRole('button', { name: /Search/ }).first().click();
  await page.getByRole('combobox').fill('toggle terminal dock');
  await page.keyboard.press('Enter');
  await expect(dock(page)).toBeHidden();
});

test('keys inside a dock terminal stay in the shell, including the dock and palette chords', async ({ page }) => {
  const runner = fakeRunner();
  await setup(page, runner);
  await page.goto('/dashboard/agents');
  await trigger(page).click();
  await openShell(page);
  await dock(page).locator('[data-terminal]').click();
  await page.keyboard.type('a[/');
  await page.keyboard.press('Control+k');
  await shortcut(page);
  await expect(dock(page)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(() => runner.writes.filter((write) => write.path.endsWith('/input')).length).toBeGreaterThan(0);
  // Ctrl+Shift+F6 leaves the emulator for the pane's first action; then the chord hides the dock.
  await page.keyboard.press('Control+Shift+F6');
  await expect(dock(page).getByRole('button', { name: /^Full page/ })).toBeFocused();
  await shortcut(page);
  await expect(dock(page)).toBeHidden();
  // Hiding from inside the dock returns focus to the header button, as the X button does.
  await expect(trigger(page)).toBeFocused();
  // And it leaves the full-window mode, so the next open is docked again.
  await shortcut(page);
  await dock(page).getByRole('button', { name: 'Expand terminal dock to the full window' }).click();
  await expect(dock(page)).toHaveAttribute('data-expanded', 'true');
  await shortcut(page);
  await expect(dock(page)).toBeHidden();
  await expect(trigger(page)).toBeFocused();
  await trigger(page).click();
  await expect(dock(page)).toBeVisible();
  await expect(dock(page)).not.toHaveAttribute('data-expanded');
});

test('on a phone the dock fits the width, resizes from the keyboard and expands to the full window', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const runner = fakeRunner();
  await setup(page, runner);
  await page.goto('/dashboard/agents');
  await trigger(page).click();
  await openShell(page);
  const box = await dock(page).boundingBox();
  expect(box?.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const handle = dock(page).getByRole('separator', { name: 'Resize terminal dock' });
  const before = Number(await handle.getAttribute('aria-valuenow'));
  await handle.focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(handle).toHaveAttribute('aria-valuenow', String(before + 64));
  await expect.poll(async () => (await dock(page).boundingBox())?.height).toBeGreaterThan((box?.height ?? 0) + 40);
  await dock(page).getByRole('button', { name: 'Expand terminal dock to the full window' }).click();
  await expect.poll(async () => (await dock(page).boundingBox())?.height).toBe(844);
  await expect(dockStatus(page)).toContainText('Running');
  await dock(page).getByRole('button', { name: 'Restore terminal dock size' }).click();
  await expect.poll(async () => (await dock(page).boundingBox())?.height).toBeLessThan(844);
  await expectNoSeriousA11yViolations(page);
});
