import { expect, type Page, type Route, test } from '@playwright/test';
import { answer, expectNoSeriousA11yViolations, type ReadHandler, stubReads, watchConsole } from './support';
import {
  decision, GLOBAL_DOCUMENT, globalHistory, globalView, olderHistory, overview, projectHistory, projectView, validation
} from './fixtures/agent-policies';
import { environmentsList, PROJECT_ID, projectsList } from './fixtures/projects';
import { TYPESAFE_STATUS } from './fixtures/settings';

// Agent policies (global and project override): every write is fenced on the loaded head
// version, a weakening is confirmed against the exact digest the owner reviewed, a stale head
// keeps the draft, and the advisor and the simulation only ever show the runner's answer.

type Write = { method: string; path: string; body: Record<string, unknown>; csrf: boolean };

const GLOBAL = '/agent-policies/global';
const RECIPE_DIGEST = 'd'.repeat(64);
const RECIPES = { data: { truncated: false, recipes: [{
  repository: 'acme/widgets', name: 'test', state: 'suggested', approved: null,
  detected: { argv: ['npm', 'run', 'test'], source: 'package.json', manifestDigest: RECIPE_DIGEST, detectedAt: '2026-12-01T10:00:00.000Z' }
}] } };
const PROJECT = `/agent-policies/projects/${PROJECT_ID}`;

/** Records every non-GET request to `path` and answers it from `writes` in order (the last answer repeats). */
function writable(read: ReadHandler, log: Write[], answers: ReadHandler[] = [answer(200, { data: {} })]): ReadHandler {
  let index = 0;
  return async (route: Route) => {
    const request = route.request();
    if (request.method() === 'GET') return read(route);
    log.push({ method: request.method(), path: new URL(request.url()).pathname.replace('/dashboard/api/v1', ''), body: request.postDataJSON() as Record<string, unknown>, csrf: Boolean(request.headers()['x-csrf-token']) });
    const handler = answers[Math.min(index, answers.length - 1)] ?? answer(200, { data: {} });
    index += 1;
    return handler(route);
  };
}

const postOnly = (log: Write[], answers: ReadHandler[]) => writable(answer(405, {}), log, answers);

async function openGlobal(page: Page, handlers: Record<string, ReadHandler> = {}) {
  const seen = await stubReads(page, {
    [GLOBAL]: answer(200, globalView),
    [`${GLOBAL}/history`]: answer(200, globalHistory),
    '/agent-policies': answer(200, overview),
    '/projects': answer(200, projectsList),
    '/typesafe/status': answer(200, TYPESAFE_STATUS),
    '/agent-policies/recipes': answer(200, RECIPES),
    ...handlers
  });
  await page.goto('/dashboard/settings/agent-policies');
  await expect(page.locator('[data-testid=page-frame]')).toHaveAttribute('data-page-id', 'agent-policies');
  await expect(page.getByTestId('policy-source')).toContainText('v3');
  return seen;
}

const status = (page: Page) => page.getByTestId('policy-status');

test('a task recipe is approved with the exact detected argv and digest, behind a confirmation and CSRF', async ({ page }) => {
  const writes: Write[] = [];
  await openGlobal(page, {
    '/agent-policies/recipes/approve': postOnly(writes, [answer(200, { data: { recipe: { ...RECIPES.data.recipes[0], state: 'approved' } } })])
  });
  const table = page.getByTestId('task-recipes-table');
  await expect(table.getByText('Suggested')).toBeVisible();
  await table.getByRole('button', { name: 'Approve test' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(RECIPE_DIGEST);
  expect(writes).toEqual([]);
  await dialog.getByRole('button', { name: 'Approve recipe' }).click();
  await expect(page.getByTestId('task-recipes-status')).toHaveText('Approved test for acme/widgets.');
  expect(writes).toEqual([{
    method: 'POST', path: '/agent-policies/recipes/approve', csrf: true,
    body: { repository: 'acme/widgets', name: 'test', argv: ['npm', 'run', 'test'], manifestDigest: RECIPE_DIGEST }
  }]);
});

test('the global page renders the saved policy, the effective preview, history and project policies', async ({ page }) => {
  const problems = watchConsole(page);
  await openGlobal(page);
  await expect(page.getByTestId('page-title')).toHaveText('Agent policies');
  await expect(page).toHaveTitle('Agent policies | Cloud Harness');
  // Reached from Settings: the Settings entry stays current in the sidebar.
  await expect(page.locator('nav[aria-label=Primary] [aria-current=page]')).toHaveAttribute('data-nav-id', 'settings');

  await expect(page.getByRole('checkbox', { name: 'Network: Hard deny' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Open pull request: Always approve' })).toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Edit files default' })).toHaveValue('advisor_or_approval');
  await expect(page.getByTestId('policy-advisor').getByRole('checkbox', { name: 'Let the advisor clear Advisor or approval actions' })).toBeChecked();
  await expect(page.getByTestId('typesafe-hint')).toContainText('configured, egress off');
  await expect(page.getByTestId('effective-policy')).toBeVisible();

  const history = page.getByTestId('policy-history-table');
  await expect(history.getByRole('row', { name: /v3/ })).toContainText('Current');
  await expect(history.getByRole('button', { name: 'Roll back to v2' })).toBeVisible();

  const projects = page.getByTestId('policy-projects');
  await expect(projects.getByRole('link', { name: 'Rocket' })).toHaveAttribute('href', `/dashboard/projects/${PROJECT_ID}/agent-policies`);
  await expect(projects.getByText('Orphaned')).toBeVisible();
  await expect(page.locator('main img')).toHaveCount(0);
  // Only the shared Radix checkbox indicator sets a style (pointer-events, through the CSSOM).
  expect(await page.locator('main [style]:not([role=checkbox] *)').count()).toBe(0);

  await expectNoSeriousA11yViolations(page);
  await page.setViewportSize({ width: 375, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(problems).toEqual([]);
});

test('Settings and the project page link to the policy pages', async ({ page }) => {
  await stubReads(page, {
    '/projects': answer(200, projectsList),
    [`/projects/${PROJECT_ID}/environments`]: answer(200, environmentsList),
    [PROJECT]: answer(200, projectView),
    [`${PROJECT}/history`]: answer(200, projectHistory),
    [GLOBAL]: answer(200, globalView),
    [`${GLOBAL}/history`]: answer(200, globalHistory),
    '/agent-policies': answer(200, overview)
  });
  await page.goto('/dashboard/settings');
  await page.getByRole('link', { name: 'Agent policies' }).click();
  await expect(page).toHaveURL(/\/dashboard\/settings\/agent-policies$/);
  await expect(page.getByTestId('page-title')).toHaveText('Agent policies');

  await page.goto(`/dashboard/projects/${PROJECT_ID}`);
  await page.getByRole('link', { name: 'Agent policies' }).click();
  await expect(page).toHaveURL(new RegExp(`/dashboard/projects/${PROJECT_ID}/agent-policies$`));
  await expect(page.getByTestId('page-title')).toHaveText('Project agent policy');
  await page.getByRole('link', { name: 'Global agent policy' }).click();
  await expect(page).toHaveURL(/\/dashboard\/settings\/agent-policies$/);
});

test('Save checks the draft first and sends the loaded version without a confirmation', async ({ page }) => {
  const writes: Write[] = [];
  await openGlobal(page, {
    [GLOBAL]: writable(answer(200, globalView), writes),
    [`${GLOBAL}/validate`]: postOnly(writes, [answer(200, validation())])
  });
  await page.getByLabel('Run time (seconds)').fill('900');
  await page.getByLabel('Change note').fill('Shorter runs');
  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText('Saved.');

  expect(writes.map(({ method, path, csrf }) => ({ method, path, csrf }))).toEqual([
    { method: 'POST', path: `${GLOBAL}/validate`, csrf: true },
    { method: 'PUT', path: GLOBAL, csrf: true }
  ]);
  expect(writes[0]?.body).toEqual({ document: { ...GLOBAL_DOCUMENT, budget: { ...GLOBAL_DOCUMENT.budget, maxRunSeconds: 900 } }, intent: 'save' });
  expect(writes[1]?.body).toEqual({ document: writes[0]?.body.document, expectedVersion: 3, confirmWeakening: false, note: 'Shorter runs' });
});

test('an invalid draft is never saved, and Check changes shows the runner result', async ({ page }) => {
  const writes: Write[] = [];
  await openGlobal(page, {
    [GLOBAL]: writable(answer(200, globalView), writes),
    [`${GLOBAL}/validate`]: postOnly(writes, [answer(200, validation({ valid: false, errors: ['budget.maxRunSeconds: must be a positive integer'] }))])
  });
  await page.getByLabel('Run time (seconds)').fill('ten minutes');
  await page.getByTestId('policy-check').click();
  await expect(page.getByTestId('policy-validation')).toContainText('budget.maxRunSeconds: must be a positive integer');
  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText('The draft cannot be saved as it is. See the check result below.');
  expect(writes.map((write) => write.method)).toEqual(['POST', 'POST']);
  expect(writes[0]?.body.document).toMatchObject({ budget: { maxRunSeconds: 'ten minutes' } });
});

test('a weakening is confirmed with its exact digest, and a 428 asks again with the new list', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/Failed to load resource/] });
  const writes: Write[] = [];
  await openGlobal(page, {
    [GLOBAL]: writable(answer(200, globalView), writes, [
      answer(428, { error: 'confirmation_required', message: 'The weakening list changed.' }),
      answer(200, { data: {} })
    ]),
    [`${GLOBAL}/validate`]: postOnly(writes, [
      answer(200, validation({ weakenings: ['hardDeny: network removed'], weakeningDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })),
      answer(200, validation({ weakenings: ['hardDeny: network removed', 'scope.networkHosts widened'], weakeningDigest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }))
    ])
  });
  await page.getByRole('checkbox', { name: 'Network: Hard deny' }).click();
  await page.getByTestId('policy-save').click();

  const confirm = page.getByRole('alertdialog', { name: 'Save a weaker policy?' });
  await expect(confirm).toContainText('hardDeny: network removed');
  await expectNoSeriousA11yViolations(page);
  await confirm.getByRole('button', { name: 'Save weaker policy' }).click();

  // The runner refused the stale digest: the page re-checks and shows the current list.
  await expect(confirm).toContainText('scope.networkHosts widened');
  await expect(confirm).toContainText('The effective policy changed after your review');
  await confirm.getByRole('button', { name: 'Save weaker policy' }).click();
  await expect(status(page)).toHaveText('Saved.');

  const puts = writes.filter((write) => write.method === 'PUT');
  expect(puts.map((write) => ({ expectedVersion: write.body.expectedVersion, confirmWeakening: write.body.confirmWeakening, weakeningDigest: write.body.weakeningDigest, csrf: write.csrf }))).toEqual([
    { expectedVersion: 3, confirmWeakening: true, weakeningDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', csrf: true },
    { expectedVersion: 3, confirmWeakening: true, weakeningDigest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', csrf: true }
  ]);
  expect((puts[0]?.body.document as { hardDeny: string[] } | undefined)?.hardDeny).toEqual([]);
  expect(problems).toEqual([]);
});

test('a weakening without a digest cannot be confirmed', async ({ page }) => {
  const writes: Write[] = [];
  await openGlobal(page, {
    [GLOBAL]: writable(answer(200, globalView), writes),
    [`${GLOBAL}/validate`]: postOnly(writes, [answer(200, validation({ weakenings: ['a', 'b'], weakeningDigest: '', errors: ['Too many weakenings to confirm at once; save smaller changes.'] }))])
  });
  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText('Too many weakenings to confirm at once; save smaller changes.');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  expect(writes.map((write) => write.method)).toEqual(['POST']);
});

test('a 409 reloads the saved policy and keeps the draft', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/Failed to load resource/] });
  const writes: Write[] = [];
  let reads = 0;
  await openGlobal(page, {
    [GLOBAL]: writable((route) => { reads += 1; return answer(200, globalView)(route); }, writes, [answer(409, { error: 'conflict', message: 'The policy changed.' })]),
    [`${GLOBAL}/validate`]: postOnly(writes, [answer(200, validation())])
  });
  const before = reads;
  await page.getByLabel('Change note').fill('My edit');
  await page.getByLabel('Run time (seconds)').fill('60');
  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText(/Someone saved this policy while you were editing/);
  await expect(status(page)).toHaveAttribute('data-tone', 'error');
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(page.getByLabel('Change note')).toHaveValue('My edit');
  await expect(page.getByLabel('Run time (seconds)')).toHaveValue('60');
  expect(problems).toEqual([]);
});

test('a background refetch does not move the fence of an edited draft; after the 409 the draft is rebased', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/Failed to load resource/] });
  const writes: Write[] = [];
  const newer = { data: { ...globalView.data, head: { ...globalView.data.head, revisionId: `apr_${'4'.repeat(32)}`, version: 4 } } };
  let reads = 0;
  await page.clock.install();
  await openGlobal(page, {
    [GLOBAL]: writable((route) => { reads += 1; return answer(200, reads === 1 ? globalView : newer)(route); }, writes, [
      answer(409, { error: 'conflict', message: 'The policy changed.' }),
      answer(200, { data: {} })
    ]),
    [`${GLOBAL}/validate`]: postOnly(writes, [answer(200, validation())])
  });
  await page.getByLabel('Run time (seconds)').fill('60');
  // Someone else saved v4; the page refetches it when the window regains focus.
  await page.clock.fastForward(20_000);
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('policy-source')).toContainText('v4');
  await expect(page.getByLabel('Run time (seconds)')).toHaveValue('60');

  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText(/Someone saved this policy while you were editing/);
  await expect(page.getByLabel('Run time (seconds)')).toHaveValue('60');
  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText('Saved.');

  expect(writes.filter((write) => write.method === 'PUT').map((write) => write.body.expectedVersion)).toEqual([3, 4]);
  expect(problems).toEqual([]);
});

test('history pages older revisions, compares and rolls back with the loaded version', async ({ page }) => {
  const writes: Write[] = [];
  const historyQueries: string[] = [];
  await openGlobal(page, {
    [`${GLOBAL}/history`]: (route) => {
      const query = new URL(route.request().url()).search;
      historyQueries.push(query);
      return answer(200, query.includes('beforeVersion=2') ? olderHistory : globalHistory)(route);
    },
    '/agent-policies/diff': (route) => {
      expect(new URL(route.request().url()).search).toBe('?from=apr_22222222222222222222222222222222&to=apr_33333333333333333333333333333333');
      return answer(200, { data: { changes: [{ path: 'hardDeny', before: '[]', after: '["network"]' }] } })(route);
    },
    '/agent-policies/revisions/apr_22222222222222222222222222222222': answer(200, { data: { revision: { revisionId: 'apr_22222222222222222222222222222222', version: 2, document: { ...GLOBAL_DOCUMENT, hardDeny: [] } } } }),
    [`${GLOBAL}/validate`]: postOnly(writes, [answer(200, validation({ weakenings: ['hardDeny: network removed'], weakeningDigest: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' }))]),
    '/agent-policies/revisions/apr_22222222222222222222222222222222/rollback': postOnly(writes, [answer(200, { data: {} })])
  });
  const history = page.getByTestId('policy-history-table');
  await page.getByRole('button', { name: 'Older revisions' }).click();
  await expect(history.getByRole('row', { name: /v1/ })).toContainText('First policy');
  expect(historyQueries).toContain('?beforeVersion=2');

  await history.getByRole('row', { name: /v2/ }).getByRole('button', { name: 'Compare with current' }).click();
  await expect(page.getByRole('region', { name: 'Changes from v2 to the current policy' })).toContainText('["network"]');

  await page.getByRole('button', { name: 'Roll back to v2' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Roll back to v2?' });
  await expect(confirm).toContainText('hardDeny: network removed');
  await confirm.getByRole('button', { name: 'Roll back and weaken' }).click();
  await expect(status(page)).toHaveText('Rolled back to v2.');
  expect(writes.map(({ method, path, body, csrf }) => ({ method, path, body, csrf }))).toEqual([
    { method: 'POST', path: `${GLOBAL}/validate`, body: { document: { ...GLOBAL_DOCUMENT, hardDeny: [] }, intent: 'rollback' }, csrf: true },
    { method: 'POST', path: '/agent-policies/revisions/apr_22222222222222222222222222222222/rollback', body: { expectedVersion: 3, confirmWeakening: true, weakeningDigest: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' }, csrf: true }
  ]);
});

test('Simulate sends an action descriptor, optionally with the draft, and shows the runner decision', async ({ page }) => {
  const problems = watchConsole(page);
  const writes: Write[] = [];
  await openGlobal(page, { '/agent-policies/simulate': postOnly(writes, [answer(200, decision)]) });
  const form = page.getByRole('group', { name: 'Simulate an action' });
  await form.getByLabel('Action').selectOption('open_pr');
  await form.getByLabel('Repository').fill('acme/rocket');
  await form.getByLabel('Branch').fill('agent/fix-1');
  await form.getByRole('checkbox', { name: 'docker access' }).click();
  await form.getByRole('checkbox', { name: 'Evaluate the unsaved editor draft instead of the saved policy' }).click();
  await form.getByRole('button', { name: 'Simulate' }).click();

  const result = page.getByTestId('policy-decision');
  await expect(result).toHaveAttribute('data-decision', 'REQUIRE_APPROVAL');
  await expect(result).toContainText('open_pr always needs a human');
  await expect(result.getByRole('link', { name: 'Approvals' })).toHaveAttribute('href', '/dashboard/approvals');
  expect(writes).toEqual([{
    method: 'POST', path: '/agent-policies/simulate', csrf: true,
    body: {
      action: { version: 1, actionClass: 'open_pr', repository: 'acme/rocket', branch: 'agent/fix-1', platformEffects: ['docker_access'] },
      draft: { scope: 'global', document: GLOBAL_DOCUMENT }
    }
  }]);
  await expectNoSeriousA11yViolations(page);
  expect(problems).toEqual([]);
});

test('the project page narrows the global policy, explains inheritance and removes its policy with a preview', async ({ page }) => {
  const problems = watchConsole(page);
  const writes: Write[] = [];
  await stubReads(page, {
    [PROJECT]: writable(answer(200, projectView), writes),
    [`${PROJECT}/history`]: answer(200, projectHistory),
    [`${PROJECT}/validate`]: postOnly(writes, [answer(200, validation({ weakenings: ['hardDeny: vcs_local removed'], weakeningDigest: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' }))]),
    '/projects': answer(200, projectsList)
  });
  await page.goto(`/dashboard/projects/${PROJECT_ID}/agent-policies`);
  await expect(page.locator('[data-testid=page-frame]')).toHaveAttribute('data-page-id', 'project-agent-policies');
  await expect(page.getByTestId('page-title')).toHaveText('Project agent policy');
  await expect(page.locator('nav[aria-label=Primary] [aria-current=page]')).toHaveAttribute('data-nav-id', 'projects');
  await expect(page.getByText('Narrows the global policy for')).toContainText('Rocket');
  await expect(page.getByRole('checkbox', { name: 'Local git: Deny here' })).toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Run tests rule' })).toHaveValue('require_approval');
  await expect(page.getByTestId('policy-inheritance')).toBeVisible();
  await expect(page.getByTestId('policy-advisor').getByRole('combobox', { name: 'When the advisor cannot answer' }).locator('option')).toHaveText(['Inherit', 'Deny']);
  await expect(page.getByRole('link', { name: 'Back to project' })).toHaveAttribute('href', `/dashboard/projects/${PROJECT_ID}`);
  await expectNoSeriousA11yViolations(page);

  await page.getByRole('button', { name: 'Remove project policy' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Remove the project policy?' });
  await expect(confirm).toContainText('hardDeny: vcs_local removed');
  await confirm.getByRole('button', { name: 'Remove policy' }).click();
  await expect(status(page)).toHaveText('Project policy removed.');
  expect(writes.map(({ method, path, body, csrf }) => ({ method, path, body, csrf }))).toEqual([
    { method: 'POST', path: `${PROJECT}/validate`, body: { document: { version: 1 }, intent: 'delete' }, csrf: true },
    { method: 'DELETE', path: PROJECT, body: { expectedVersion: 2, confirmWeakening: true, weakeningDigest: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd' }, csrf: true }
  ]);
  expect(problems).toEqual([]);
});

test('a malformed project id is a not-found page and never reaches the BFF', async ({ page }) => {
  const seen = await stubReads(page);
  await page.goto('/dashboard/projects/not-a-project/agent-policies');
  await expect(page.getByText(/not found/i).first()).toBeVisible();
  expect(seen.filter((path) => path.startsWith('/agent-policies'))).toEqual([]);
});

test('with the feature off the page says how to turn it on instead of an editor', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/Failed to load resource/] });
  await stubReads(page, { [GLOBAL]: answer(503, { error: 'feature_disabled', message: 'Agent policies are disabled.' }) });
  await page.goto('/dashboard/settings/agent-policies');
  await expect(page.getByText('Agent policies are off on this instance.')).toBeVisible();
  await expect(page.getByText('AGENT_POLICIES_ENABLED=true')).toBeVisible();
  await expect(page.getByTestId('policy-save')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('the JSON view edits the same draft, and invalid JSON is never sent', async ({ page }) => {
  const writes: Write[] = [];
  await openGlobal(page, { [GLOBAL]: writable(answer(200, globalView), writes) });
  const view = page.getByRole('group', { name: 'Editor view' });
  await page.getByLabel('Run time (seconds)').fill('600');
  await view.getByRole('button', { name: 'JSON' }).click();
  await expect(view.getByRole('button', { name: 'JSON' })).toHaveAttribute('aria-pressed', 'true');
  const json = page.getByLabel('Policy document (JSON)');
  await expect(json).toHaveValue(/"maxRunSeconds": 600/);
  await json.fill('{ not json');
  await page.getByTestId('policy-save').click();
  await expect(status(page)).toHaveText('The JSON view does not contain valid JSON.');
  await view.getByRole('button', { name: 'Form' }).click();
  await expect(view.getByRole('button', { name: 'JSON' })).toHaveAttribute('aria-pressed', 'true');
  await json.fill(JSON.stringify({ ...GLOBAL_DOCUMENT, hardDeny: ['network', 'package_install'] }));
  await view.getByRole('button', { name: 'Form' }).click();
  await expect(page.getByRole('checkbox', { name: 'Install packages: Hard deny' })).toBeChecked();
  expect(writes).toEqual([]);
});
