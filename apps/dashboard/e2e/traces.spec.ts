import { expect, type Page, test } from '@playwright/test';
import { PARENT, PARENT_ID, WORKSPACE_ID } from './fixtures/agents';
import {
  CHILD_TRACE_ID, FIRST_CURSOR, HOSTILE, NO_TRACES, OLDER_TRACE_ID, RUNNING_TRACE_ID, runningList, TRACE_ID, traceDetail, TRACES_ON, TRACES_PAGE_1,
  TRACES_PAGE_2, traceSpans
} from './fixtures/traces';
import { answer, expectNoSeriousA11yViolations, expectPage, type ReadHandler, SHELL_READ_PATHS, sidebarLink, stubReads, watchConsole } from './support';

// Traces: the feature-gated nav entry, the list with URL-bound filters, a window bound fixed
// per filter set, bounded "Load more", the live row refresh, the trace detail with its span
// waterfall and download-only exports, and the agent detail's Traces panel.

const API = '/dashboard/api/v1';

/** Every BFF GET the page makes, as `path?query`, without the shell's own reads. */
function recordReads(page: Page): string[] {
  const reads: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.startsWith(API) && !SHELL_READ_PATHS.includes(url.pathname.slice(API.length))) {
      reads.push(`${url.pathname.slice(API.length)}${url.search}`);
    }
  });
  return reads;
}

const query = (read: string) => new URLSearchParams(read.split('?')[1] ?? '');

/** `/traces` answered by cursor and filter: the first page, the next page, or nothing for a filtered state. */
const traceList: ReadHandler = async (route) => {
  const params = new URL(route.request().url()).searchParams;
  if (params.get('cursor') === FIRST_CURSOR) return answer(200, TRACES_PAGE_2)(route);
  if (params.get('state') === 'CANCELLED') return answer(200, NO_TRACES)(route);
  return answer(200, TRACES_PAGE_1)(route);
};

const ON = { '/traces/status': answer(200, TRACES_ON) };

async function pageChecks(page: Page) {
  await expect(page.locator('main [style]')).toHaveCount(0);
  await expect(page.locator('main img')).toHaveCount(0);
  await expectNoSeriousA11yViolations(page);
}

test('the Traces entry stays hidden until the server reports traces on', async ({ page }) => {
  await stubReads(page);
  await page.goto('/dashboard/agents');
  await expectPage(page, 'agents');
  await expect(sidebarLink(page, 'traces')).toHaveCount(0);

  await page.unroute(`**${API}/**`);
  await stubReads(page, ON);
  await page.reload();
  await expectPage(page, 'agents');
  await sidebarLink(page, 'traces').click();
  await expectPage(page, 'traces');
});

test('the list shows unknown figures as unknown, filters through the URL and pages with one window bound', async ({ page }) => {
  const problems = watchConsole(page);
  const reads = recordReads(page);
  await stubReads(page, { ...ON, '/traces': traceList });
  const opened = Date.now();
  await page.goto('/dashboard/traces?window=24h&profileId=coding-fast&state=bogus');
  await expectPage(page, 'traces');

  const kpis = page.getByRole('list', { name: 'Trace summary' });
  await expect(kpis).toContainText('24,500 in');
  await expect(kpis).toContainText('1 trace(s) with unknown cost excluded');
  // No streamed call was timed: unknown, never 0 ms.
  await expect(kpis.getByTestId('trace-kpi').filter({ hasText: 'Time to first token' })).toContainText('unknown');
  const table = page.getByRole('region', { name: '2 trace(s)' });
  await expect(table.getByRole('link', { name: TRACE_ID })).toHaveAttribute('href', `/dashboard/traces/${TRACE_ID}`);
  const child = table.getByRole('row').filter({ hasText: CHILD_TRACE_ID });
  await expect(child).toContainText('partial');
  await expect(child).toContainText(HOSTILE);
  await expect(child.getByRole('cell').nth(6)).toHaveText('unknown');
  await expect(page.getByRole('region', { name: 'By profile' })).toContainText('Too few traces to compare');
  await pageChecks(page);

  // The malformed state was dropped; the window became one since bound.
  expect(reads).toHaveLength(1);
  const first = query(reads[0] ?? '');
  expect(first.get('state')).toBeNull();
  expect(first.get('profileId')).toBe('coding-fast');
  const since = Date.parse(first.get('since') ?? '');
  expect(Math.abs(opened - 86_400_000 - since)).toBeLessThan(60_000);
  expect(first.has('includeSummary')).toBe(false);
  await expect(page).toHaveURL(/\/dashboard\/traces\?window=24h&profileId=coding-fast$/);

  // Time moves on; "Load more" still sends the bound the cursor was issued for.
  await page.waitForTimeout(1_100);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.getByRole('region', { name: '3 trace(s)' }).getByRole('link', { name: OLDER_TRACE_ID })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  const more = query(reads[1] ?? '');
  expect(more.get('since')).toBe(first.get('since'));
  expect(more.get('cursor')).toBe(FIRST_CURSOR);
  expect(more.get('includeSummary')).toBe('false');

  // A filter change is a new list: the URL carries it and the page reads it once.
  await page.getByLabel('State').selectOption('CANCELLED');
  await expect(page).toHaveURL(/state=CANCELLED/);
  await expect(page.getByText('No traces match')).toBeVisible();
  await page.reload();
  await expectPage(page, 'traces');
  await expect(page.getByLabel('State')).toHaveValue('CANCELLED');
  await expect(page.getByText('No traces match')).toBeVisible();
  expect(problems).toEqual([]);
});

test('running rows refresh without the summary and stop on a terminal state or when the page is left', async ({ page }) => {
  await page.clock.install();
  const reads = recordReads(page);
  let state: 'RUNNING' | 'COMPLETED' = 'RUNNING';
  await stubReads(page, {
    ...ON,
    '/traces': (route) => answer(200, runningList(state, query(route.request().url()).get('includeSummary') !== 'false'))(route)
  });
  await page.goto('/dashboard/traces');
  await expectPage(page, 'traces');
  await expect(page.getByText(/Summary as of .* \(page load\)/)).toBeVisible();
  const table = page.getByRole('region', { name: '1 trace(s)' });
  await expect(table.locator('[data-status=RUNNING]')).toBeVisible();

  await page.clock.runFor(12_000);
  await expect.poll(() => reads.length).toBeGreaterThan(1);
  expect(reads.slice(1).every((read) => query(read).get('includeSummary') === 'false' && !query(read).has('cursor'))).toBe(true);

  state = 'COMPLETED';
  await page.clock.runFor(6_000);
  await expect(table.locator('[data-status=COMPLETED]')).toBeVisible();
  const settled = reads.length;
  await page.clock.runFor(60_000);
  await page.waitForTimeout(200);
  expect(reads).toHaveLength(settled);

  // A fresh visit with a running row, then leaving: no read follows the page out.
  state = 'RUNNING';
  await page.reload();
  await expectPage(page, 'traces');
  await sidebarLink(page, 'agents').click();
  await expectPage(page, 'agents');
  const left = reads.length;
  await page.clock.runFor(30_000);
  await page.waitForTimeout(200);
  expect(reads.slice(left).filter((read) => read.startsWith('/traces'))).toEqual([]);
});

test('the detail draws the waterfall, links runs and agents, and exports as a download only', async ({ page }) => {
  const problems = watchConsole(page);
  const reads = recordReads(page);
  await stubReads(page, {
    ...ON,
    [`/traces/${TRACE_ID}`]: answer(200, traceDetail(TRACE_ID, { parentTraceId: CHILD_TRACE_ID })),
    [`/traces/${TRACE_ID}/spans`]: answer(200, traceSpans())
  });
  await page.goto(`/dashboard/traces/${TRACE_ID}`);
  await expectPage(page, 'trace');
  await expect(page).toHaveTitle(`${TRACE_ID} · Trace | Cloud Harness`);

  const facts = page.getByRole('region', { name: 'Trace', exact: true });
  await expect(facts.getByRole('link', { name: PARENT_ID })).toHaveAttribute('href', `/dashboard/agents/${PARENT_ID}?workspaceId=${WORKSPACE_ID}`);
  await expect(facts.getByRole('link', { name: CHILD_TRACE_ID })).toHaveAttribute('href', `/dashboard/traces/${CHILD_TRACE_ID}`);
  await expect(facts.getByRole('link', { name: 'Every trace of this agent' })).toHaveAttribute('href', `/dashboard/traces?agentId=${PARENT_ID}`);
  await expect(facts).toContainText('unknown reasoning');
  await expect(page.getByRole('region', { name: 'Reconciliation' })).toContainText('reconciled');

  const waterfall = page.getByRole('list', { name: 'Span waterfall' });
  await expect(waterfall.getByRole('listitem')).toHaveCount(4);
  await expect(waterfall.locator('li[data-depth="1"]')).toHaveCount(3);
  await expect(waterfall).toContainText('error: tool');
  await expect(waterfall).toContainText('usage missing');
  await expect(waterfall.locator('rect')).toHaveCount(4);
  await pageChecks(page);

  const exports = page.getByRole('navigation', { name: 'Export trace' }).getByRole('link');
  await expect(exports).toHaveCount(3);
  for (const [index, format] of ['json', 'csv', 'otlp-json'].entries()) {
    await expect(exports.nth(index)).toHaveAttribute('href', `${API}/traces/${TRACE_ID}/export?format=${format}`);
    await expect(exports.nth(index)).toHaveAttribute('download', '');
  }
  // The page never reads an export itself: only the browser's download does.
  expect(reads.some((read) => read.includes('/export'))).toBe(false);
  // Clicking starts a browser download of that URL (Chromium fetches `<a download>` outside
  // page routing, so the e2e BFF answers it) and the page stays where it is.
  const download = page.waitForEvent('download');
  await exports.nth(1).click();
  expect(new URL((await download).url()).pathname + new URL((await download).url()).search).toBe(`${API}/traces/${TRACE_ID}/export?format=csv`);
  await expect(page).toHaveURL(new RegExp(`/dashboard/traces/${TRACE_ID}$`));
  expect([...reads].sort()).toEqual([`/traces/${TRACE_ID}`, `/traces/${TRACE_ID}/spans?limit=500`].sort());
  expect(problems).toEqual([]);
});

test('a running trace refreshes its detail and spans until it ends', async ({ page }) => {
  await page.clock.install();
  const reads = recordReads(page);
  let running = true;
  await stubReads(page, {
    ...ON,
    [`/traces/${RUNNING_TRACE_ID}`]: (route) => answer(200, traceDetail(RUNNING_TRACE_ID, running ? { state: 'RUNNING', endedAt: null, durationMs: null } : {}))(route),
    [`/traces/${RUNNING_TRACE_ID}/spans`]: (route) => answer(200, traceSpans(RUNNING_TRACE_ID, { open: running }))(route)
  });
  await page.goto(`/dashboard/traces/${RUNNING_TRACE_ID}`);
  await expectPage(page, 'trace');
  await expect(page.getByText('Refreshing while the run is in progress.')).toBeVisible();
  await expect(page.getByRole('img', { name: 'agent.run: unknown, still open or unknown' })).toBeVisible();
  await page.clock.runFor(6_000);
  await expect.poll(() => reads.filter((read) => read.startsWith(`/traces/${RUNNING_TRACE_ID}/spans`)).length).toBeGreaterThan(1);

  running = false;
  await page.clock.runFor(6_000);
  await expect(page.getByText('Refreshing while the run is in progress.')).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'agent.run: 1.7 min' })).toBeVisible();
  const settled = reads.length;
  await page.clock.runFor(60_000);
  await page.waitForTimeout(200);
  expect(reads).toHaveLength(settled);
});

test('the agent detail shows its runs and newest waterfall when traces are on, reading once', async ({ page }) => {
  await page.clock.install();
  const reads = recordReads(page);
  await stubReads(page, {
    ...ON,
    [`/agents/${PARENT_ID}`]: answer(200, { data: PARENT }),
    '/traces': answer(200, { data: { traces: [runningList('RUNNING', false).data.traces[0], TRACES_PAGE_1.data.traces[0]], summary: null, nextCursor: null } }),
    [`/traces/${RUNNING_TRACE_ID}/spans`]: answer(200, traceSpans(RUNNING_TRACE_ID, { open: true }))
  });
  await page.goto(`/dashboard/agents/${PARENT_ID}?workspaceId=${WORKSPACE_ID}`);
  await expectPage(page, 'agent');
  const panel = page.getByRole('region', { name: 'Traces' });
  await expect(panel.getByRole('list', { name: 'Agent runs' }).getByRole('listitem')).toHaveCount(2);
  await expect(panel.getByRole('list', { name: `Span waterfall of ${RUNNING_TRACE_ID}` })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'All traces of this agent' })).toHaveAttribute('href', `/dashboard/traces?agentId=${PARENT_ID}`);
  await expectNoSeriousA11yViolations(page);
  const traceReads = () => reads.filter((read) => read.startsWith('/traces'));
  expect(traceReads()).toEqual([`/traces?agentId=${PARENT_ID}&limit=10&includeSummary=false`, `/traces/${RUNNING_TRACE_ID}/spans?limit=500`]);
  // The panel never polls, even for a running trace.
  await page.clock.runFor(60_000);
  await page.waitForTimeout(200);
  expect(traceReads()).toHaveLength(2);

  await panel.getByRole('link', { name: TRACE_ID }).click();
  await expectPage(page, 'trace');
});

test('with traces off the agent panel and the nav entry stay hidden, and the page says so', async ({ page }) => {
  const reads = recordReads(page);
  await stubReads(page, {
    [`/agents/${PARENT_ID}`]: answer(200, { data: PARENT }),
    '/traces': answer(409, { error: 'feature_disabled', message: 'Agent traces are turned off on this server.' })
  });
  await page.goto(`/dashboard/agents/${PARENT_ID}?workspaceId=${WORKSPACE_ID}`);
  await expectPage(page, 'agent');
  await expect(page.getByRole('region', { name: 'Usage and budget' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Traces' })).toHaveCount(0);
  expect(reads.filter((read) => read.startsWith('/traces'))).toEqual([]);

  // A direct link still opens the page, which explains why it is empty.
  await page.goto('/dashboard/traces');
  await expect(page.getByText('Agent traces are turned off')).toBeVisible();
  await expect(sidebarLink(page, 'traces')).toHaveCount(0);
});

test('a malformed trace id is not found without a read', async ({ page }) => {
  const reads = recordReads(page);
  await stubReads(page, ON);
  await page.goto('/dashboard/traces/trc_NOT-A-TRACE');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  expect(reads.filter((read) => read.startsWith('/traces'))).toEqual([]);
});
