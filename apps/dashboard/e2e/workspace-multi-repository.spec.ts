import { expect, type Page, test } from '@playwright/test';
import { answer, expectNoSeriousA11yViolations, expectPage, watchConsole } from './support';
import { WORKSPACE_ID } from './fixtures/workspaces';
import { cockpitTabReads, cockpitWorkspace, SHA } from './fixtures/cockpit-tabs';
import { stubBff, writesTo } from './write-support';

// A two-repository workspace in the React cockpit: the Summary explorer, the `?repository=`
// selector on Terminal, Files and Git, and `repositoryId` on every read and write the classic
// shell scopes (`withRepository` / `inRepository` in `apps/api/dashboard/dashboard.js`), including
// finalize and the terminal open. A single-repository workspace keeps its root behaviour.

const base = `/workspaces/${WORKSPACE_ID}`;
const API = '/dashboard/api/v1';
const API_ID = `repo_${'a'.repeat(32)}`;
const WEB_ID = `repo_${'b'.repeat(32)}`;
const TERMINAL_ID = 'term_e2emultirepository01';

const registry = [
  { repositoryId: API_ID, alias: 'api', repositoryUrl: 'https://github.com/acme/api.git', ref: null, access: 'read-write', primary: true, path: 'repos/api' },
  { repositoryId: WEB_ID, alias: 'web', repositoryUrl: 'https://github.com/acme/web.git', ref: 'develop', access: 'read-only', primary: false, path: 'repos/web' }
];
const workspace = { ...cockpitWorkspace, repositories: registry };
const statuses = [
  { ...registry[0], branch: 'main', upstream: 'origin/main', ahead: 2, behind: 0, dirty: true, changedFiles: 3 },
  { ...registry[1], statusError: true }
];
const terminalView = { terminalId: TERMINAL_ID, workspaceId: WORKSPACE_ID, status: 'running', cols: 80, rows: 24, createdAt: '2026-11-30T00:00:00.000Z', idleExpiresAt: '2030-01-01T00:00:00.000Z' };

/** Git reads without a repository are what the runner refuses in a multi-repository workspace. */
const requiresRepository = (data: unknown) => (route: Parameters<ReturnType<typeof answer>>[0]) => {
  const repository = new URL(route.request().url()).searchParams.get('repositoryId');
  return repository ? answer(200, { data })(route) : answer(400, { error: 'REPOSITORY_REQUIRED', message: 'repositoryId is required.' })(route);
};

const reads = () => ({
  ...cockpitTabReads(base),
  [base]: answer(200, { data: workspace }),
  [`${base}/repositories`]: (route: Parameters<ReturnType<typeof answer>>[0]) => {
    const live = new URL(route.request().url()).searchParams.get('status') === 'true';
    return answer(200, { data: { multiRepository: true, statusAvailable: live, repositories: live ? statuses : registry } })(route);
  },
  [`${base}/git/status`]: requiresRepository({ branch: 'main', ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, entries: [] }),
  [`${base}/git/diff`]: requiresRepository({ diff: '' }),
  [`${base}/git/log`]: requiresRepository({ commits: [] }),
  [`${base}/worktrees`]: requiresRepository({ worktrees: [] }),
  [`${base}/terminals`]: answer(200, { data: { terminals: [] } }),
  [`${base}/terminals/${TERMINAL_ID}/output`]: answer(200, { data: { terminal: terminalView, data: '', nextCursor: '0', missedBytes: 0, more: false } }, { delayMs: 400 })
});

/** Every BFF GET the page makes, as `path?query`, so a test can prove what was (not) read. */
function watchReads(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname.startsWith(`${API}${base}`)) seen.push(`${url.pathname.slice(API.length)}${url.search}`);
  });
  return seen;
}
const readsOf = (seen: string[], path: string) => seen.filter((entry) => entry.split('?')[0] === `${base}${path}`).map((entry) => new URL(entry, 'http://x').searchParams);

const tabs = (page: Page) => page.getByRole('navigation', { name: 'Workspace sections' });
const toastTitled = (page: Page, title: string) => page.getByRole('region', { name: /Notifications/ }).getByText(title, { exact: true });

test('summary: the repository explorer reports each checkout and opens a tab scoped to it', async ({ page }) => {
  const problems = watchConsole(page);
  const seen = watchReads(page);
  await stubBff(page, { reads: reads() });
  await page.goto(`/dashboard${base}`);
  await expectPage(page, 'workspace');
  const explorer = page.getByRole('region', { name: '2 repositories' });
  await expect(explorer.getByRole('row')).toHaveCount(3);
  await expect(explorer.getByRole('row', { name: /api/ })).toContainText('Uncommitted changes (3 file(s))');
  await expect(explorer.getByRole('row', { name: /api/ })).toContainText('2 unpushed commit(s)');
  await expect(explorer.getByRole('row', { name: /web/ })).toContainText('Status unavailable');
  await expect(explorer.getByRole('row', { name: /web/ })).toContainText('Read-only');
  // The workspace is active, so the explorer asks for the per-checkout status.
  expect(readsOf(seen, '/repositories').some((query) => query.get('status') === 'true')).toBe(true);
  await expectNoSeriousA11yViolations(page);

  await explorer.getByRole('link', { name: 'Files for web' }).click();
  await expect(page).toHaveURL(new RegExp(`${base}/files\\?repository=web$`));
  await expect(page.getByLabel('Repository', { exact: true })).toHaveValue('web');
  expect(problems).toEqual([]);
});

test('files: reads and writes carry the selected repository, links keep it, and a read-only checkout says so', async ({ page }) => {
  const seen = watchReads(page);
  const writes = await stubBff(page, { reads: reads() });
  await page.goto(`/dashboard${base}/files?repository=api&path=src`);
  const listing = page.getByRole('list', { name: 'Contents of src' });
  await expect(listing.getByRole('link')).toHaveText(['lib', 'main.ts']);
  expect(readsOf(seen, '/files').every((query) => query.get('repositoryId') === 'api')).toBe(true);
  await expect(page.getByRole('link', { name: 'api root' })).toHaveAttribute('href', /repository=api/);
  // The selection rides along to the other repository-scoped tabs, and only those.
  await expect(tabs(page).getByRole('link', { name: 'Git' })).toHaveAttribute('href', /repository=api/);
  await expect(tabs(page).getByRole('link', { name: 'Terminal' })).toHaveAttribute('href', /repository=api/);
  await expect(tabs(page).getByRole('link', { name: 'Runtime' })).not.toHaveAttribute('href', /repository=/);

  await page.getByLabel('New folder path').fill('src/new');
  await page.getByRole('button', { name: 'Create folder' }).click();
  await expect(toastTitled(page, 'Folder created.')).toBeVisible();
  await page.getByLabel('Source').fill('src/a.ts');
  await page.getByLabel('Destination').fill('src/b.ts');
  await page.getByRole('button', { name: 'Move' }).click();
  await expect(toastTitled(page, 'Path moved.')).toBeVisible();

  await listing.getByRole('link', { name: 'main.ts' }).click();
  await expect(page).toHaveURL(/repository=api/);
  await expect(page).toHaveURL(/file=src%2Fmain\.ts/);
  const editor = page.getByLabel('File content');
  await editor.fill('export const answer = 42;\n');
  await page.getByRole('button', { name: 'Save file' }).click();
  await expect(toastTitled(page, 'File saved.')).toBeVisible();
  await page.getByLabel('Text to replace').fill('42');
  await page.getByLabel('Replacement text').fill('43');
  await page.getByRole('button', { name: 'Apply text patch' }).click();
  await expect(toastTitled(page, 'Text patch applied.')).toBeVisible();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete file' }).click();
  await expect(toastTitled(page, 'File deleted.')).toBeVisible();
  await expect(page).toHaveURL(/repository=api/);

  expect(readsOf(seen, '/files/content').every((query) => query.get('repositoryId') === 'api')).toBe(true);
  expect(writesTo(writes, 'POST', `${base}/files/directory`).map((entry) => entry.body)).toEqual([{ path: 'src/new', recursive: true, repositoryId: 'api' }]);
  expect(writesTo(writes, 'POST', `${base}/files/move`).map((entry) => entry.body)).toEqual([{ source: 'src/a.ts', destination: 'src/b.ts', overwrite: false, repositoryId: 'api' }]);
  expect(writesTo(writes, 'PUT', `${base}/files/content`)[0]!.body).toMatchObject({ path: 'src/main.ts', expectedSha256: SHA, repositoryId: 'api' });
  expect(writesTo(writes, 'PATCH', `${base}/files/content`)[0]!.body).toMatchObject({ path: 'src/main.ts', oldText: '42', newText: '43', repositoryId: 'api' });
  expect(writesTo(writes, 'DELETE', `${base}/files/content`)[0]!.body).toMatchObject({ path: 'src/main.ts', recursive: false, repositoryId: 'api' });
  expect(writes.every((entry) => entry.csrf)).toBe(true);

  // Choosing another checkout is an explicit submit and starts the tab over at its root.
  await page.getByLabel('Repository', { exact: true }).selectOption('web');
  await expect(page).toHaveURL(/repository=api/);
  await page.getByRole('button', { name: 'Show repository' }).click();
  await expect(page).toHaveURL(new RegExp(`${base}/files\\?repository=web$`));
  await expect(page.getByTestId('repository-read-only')).toContainText('web');
  await expectNoSeriousA11yViolations(page);
});

test('git: nothing is read until a repository is chosen; then reads, operations and worktrees carry it', async ({ page }) => {
  const seen = watchReads(page);
  const writes = await stubBff(page, { reads: reads(), writes: { [`POST ${base}/git/fetch`]: answer(200, { data: { output: 'From origin' } }) } });
  await page.goto(`/dashboard${base}/git`);
  await expect(page.getByText(/This workspace holds 2 repositories/)).toBeVisible();
  // Git has no workspace root here: the selector offers only the checkouts.
  await expect(page.getByLabel('Repository', { exact: true }).getByRole('option', { name: 'Workspace root' })).toHaveCount(0);
  expect(readsOf(seen, '/git/status')).toEqual([]);
  await expectNoSeriousA11yViolations(page);

  await page.getByLabel('Repository', { exact: true }).selectOption('api');
  await page.getByRole('button', { name: 'Show repository' }).click();
  await expect(page).toHaveURL(/repository=api/);
  await expect(page.getByText('No changed files.')).toBeVisible();
  for (const path of ['/git/status', '/git/diff', '/git/log', '/worktrees']) {
    expect(readsOf(seen, path).length).toBeGreaterThan(0);
    expect(readsOf(seen, path).every((query) => query.get('repositoryId') === 'api')).toBe(true);
  }
  await page.getByRole('button', { name: 'Show staged diff' }).click();
  await expect(page).toHaveURL(/staged=true/);
  await expect(page).toHaveURL(/repository=api/);

  await page.getByText('Advanced Git operations').click();
  await page.getByRole('button', { name: 'Run Git operation' }).click();
  await expect(toastTitled(page, 'Git fetch completed.')).toBeVisible();
  await page.getByText('Worktrees', { exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('hotfix');
  await page.getByLabel('Ref', { exact: true }).fill('main');
  await page.getByRole('button', { name: 'Create worktree' }).click();
  await expect(toastTitled(page, 'Worktree created.')).toBeVisible();
  expect(writesTo(writes, 'POST', `${base}/git/fetch`).map((entry) => entry.body)).toEqual([{ remote: 'origin', repositoryId: 'api' }]);
  expect(writesTo(writes, 'POST', `${base}/worktrees`).map((entry) => entry.body)).toEqual([{ name: 'hotfix', ref: 'main', repositoryId: 'api' }]);
});

test('finalize asks which repository, starts at the selected one, and sends it', async ({ page }) => {
  const writes = await stubBff(page, { reads: reads() });
  await page.goto(`/dashboard${base}`);
  await page.getByRole('button', { name: 'Finalize workspace' }).click();
  let dialog = page.getByRole('dialog', { name: 'Finalize workspace' });
  await dialog.getByLabel('Commit message').fill('Ship it');
  await dialog.getByRole('button', { name: 'Finalize workspace' }).click();
  // Nothing is sent to the workspace root while the repository is unchosen.
  await expect(dialog.getByText('Choose the repository to finalize.')).toBeVisible();
  expect(writesTo(writes, 'POST', `${base}/finalize`)).toEqual([]);
  await dialog.getByLabel('Repository').selectOption('web');
  await dialog.getByRole('button', { name: 'Finalize workspace' }).click();
  await expect(dialog).toBeHidden();

  await page.goto(`/dashboard${base}/git?repository=api`);
  await page.getByRole('button', { name: 'Finalize workspace' }).click();
  dialog = page.getByRole('dialog', { name: 'Finalize workspace' });
  await expect(dialog.getByLabel('Repository')).toHaveValue('api');
  await dialog.getByLabel('Commit message').fill('Ship api');
  await dialog.getByRole('button', { name: 'Finalize workspace' }).click();
  await expect(dialog).toBeHidden();

  const bodies = writesTo(writes, 'POST', `${base}/finalize`).map((entry) => entry.body as Record<string, unknown>);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toMatchObject({ all: true, push: true, commitMessage: 'Ship it', repositoryId: 'web' });
  expect(bodies[1]).toMatchObject({ commitMessage: 'Ship api', repositoryId: 'api' });
  expect(bodies[1]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey);
});

test('finalize preselects the repository a stable repo_ id link names', async ({ page }) => {
  await stubBff(page, { reads: reads() });
  await page.goto(`/dashboard${base}/git?repository=${WEB_ID}`);
  await expect(page.getByLabel('Repository', { exact: true })).toHaveValue('web');
  await page.getByRole('button', { name: 'Finalize workspace' }).click();
  await expect(page.getByRole('dialog', { name: 'Finalize workspace' }).getByLabel('Repository')).toHaveValue('web');
});

test('a failed registry refetch keeps the selected repository instead of moving to the root', async ({ page }) => {
  const seen = watchReads(page);
  const writes = await stubBff(page, { reads: reads() });
  await page.goto(`/dashboard${base}/files?repository=api`);
  await expect(page.getByLabel('Repository', { exact: true })).toHaveValue('api');
  await page.route((url) => url.pathname === `${API}${base}/repositories`, answer(502, { error: 'UPSTREAM', message: 'Runner unavailable.' }));
  const refetched = page.waitForResponse((response) => new URL(response.url()).pathname === `${API}${base}/repositories` && response.status() === 502);
  // A finalize invalidates the registry, so the page reads it again and that read fails.
  await page.getByRole('button', { name: 'Finalize workspace' }).click();
  const dialog = page.getByRole('dialog', { name: 'Finalize workspace' });
  await dialog.getByLabel('Commit message').fill('Ship api');
  await dialog.getByRole('button', { name: 'Finalize workspace' }).click();
  await expect(dialog).toBeHidden();
  await refetched;
  expect(writesTo(writes, 'POST', `${base}/finalize`)).toHaveLength(1);
  await expect(page.getByLabel('Repository', { exact: true })).toHaveValue('api');
  await expect(page.getByTestId('repository-unavailable')).toHaveCount(0);
  expect(readsOf(seen, '/files').every((query) => query.get('repositoryId') === 'api')).toBe(true);
});

test('a repository link that cannot be resolved because the registry read failed reads and writes nothing', async ({ page }) => {
  const seen = watchReads(page);
  await stubBff(page, { reads: { ...reads(), [`${base}/repositories`]: answer(502, { error: 'UPSTREAM', message: 'Runner unavailable.' }) } });
  await page.goto(`/dashboard${base}/files?repository=api`);
  await expect(page.getByTestId('repository-unavailable')).toContainText('api');
  await expect(page.getByRole('link', { name: 'open the workspace root' })).toBeVisible();
  expect(readsOf(seen, '/files')).toEqual([]);
});

test('terminal: a new session opens in the selected repository', async ({ page }) => {
  const writes = await stubBff(page, { reads: reads(), writes: { [`POST ${base}/terminals`]: answer(200, { data: { terminal: terminalView } }) } });
  await page.goto(`/dashboard${base}/terminal?repository=api`);
  await expect(page.getByLabel('Repository', { exact: true })).toHaveValue('api');
  await page.getByRole('button', { name: 'New session' }).click();
  await expect(page.getByTestId('terminal-status')).toContainText('Running');
  const opened = writesTo(writes, 'POST', `${base}/terminals`)[0]!.body as Record<string, unknown>;
  expect(opened.repositoryId).toBe('api');
  expect(opened.cols).toEqual(expect.any(Number));
});

test('terminal: the re-attach list says which repository a running shell started in', async ({ page }) => {
  await stubBff(page, { reads: { ...reads(), [`${base}/terminals`]: answer(200, { data: { terminals: [{ ...terminalView, cwd: 'repos/web' }] } }) } });
  await page.goto(`/dashboard${base}/terminal`);
  const offers = page.getByRole('list', { name: 'Running terminals' });
  await expect(offers.getByRole('listitem')).toContainText(TERMINAL_ID);
  await expect(offers.getByRole('listitem')).toContainText('in repos/web');
});

test('a stale repository link says so and falls back to the workspace root', async ({ page }) => {
  const seen = watchReads(page);
  await stubBff(page, { reads: reads() });
  await page.goto(`/dashboard${base}/files?repository=gone`);
  await expect(page.getByTestId('repository-stale')).toContainText('gone');
  await expect(page.getByLabel('Repository', { exact: true })).toHaveValue('');
  await expect(page.getByRole('list', { name: 'Contents of .' })).toBeVisible();
  expect(readsOf(seen, '/files').every((query) => !query.has('repositoryId'))).toBe(true);

  await page.goto(`/dashboard${base}/git?repository=gone`);
  await expect(page.getByTestId('repository-stale')).toBeVisible();
  await expect(page.getByText(/This workspace holds 2 repositories/)).toBeVisible();
  expect(readsOf(seen, '/git/status')).toEqual([]);
});

test('a single-repository workspace shows no selector, no explorer and sends no repositoryId', async ({ page }) => {
  const seen = watchReads(page);
  const writes = await stubBff(page, { reads: { ...cockpitTabReads(base), [`${base}/repositories`]: answer(200, { data: { multiRepository: false, statusAvailable: false, repositories: [registry[0]] } }) } });
  await page.goto(`/dashboard${base}`);
  await expect(page.getByRole('heading', { name: 'Summary' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Repositories' })).toHaveCount(0);
  await page.goto(`/dashboard${base}/files?repository=api`);
  await expect(page.getByRole('list', { name: 'Contents of .' })).toBeVisible();
  await expect(page.getByRole('form', { name: 'Repository scope' })).toHaveCount(0);
  await page.getByLabel('New folder path').fill('docs');
  await page.getByRole('button', { name: 'Create folder' }).click();
  await expect(toastTitled(page, 'Folder created.')).toBeVisible();
  expect(readsOf(seen, '/files').every((query) => !query.has('repositoryId'))).toBe(true);
  expect(writesTo(writes, 'POST', `${base}/files/directory`).map((entry) => entry.body)).toEqual([{ path: 'docs', recursive: true }]);
  await page.goto(`/dashboard${base}/git`);
  await expect(page.getByRole('list', { name: 'Changed files' })).toContainText('src/main.ts');
});
