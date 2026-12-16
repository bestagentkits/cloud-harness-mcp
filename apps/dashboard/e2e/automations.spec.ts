import { expect, type Page, test } from '@playwright/test';
import { answer, expectNoSeriousA11yViolations, expectPage, sidebarLink, watchConsole } from './support';
import { stubBff, watchForLeaks, writesTo } from './write-support';

// Webhook Automations (#556): each section is a route, the runner's run links open the run
// detail, a generated signing secret is revealed once and never kept, a supplied Linear secret
// is write-only, and every write sends the generation or state the page showed.

// Obviously fake placeholders in the shape of real values, never real credentials.
const GENERATED_SECRET = `whsec_e2e_fixture_${'g'.repeat(32)}`;
const LINEAR_SECRET = `lin_wh_e2e_fixture_${'l'.repeat(20)}`;
const CONNECTION_ID = `whc_${'a'.repeat(32)}`;
const RULE_ID = `arl_${'b'.repeat(32)}`;
const WORKFLOW_ID = `wfl_${'c'.repeat(32)}`;
const DELIVERY_ID = `dlv_${'d'.repeat(32)}`;
const PROJECT_ID = `prj_${'p'.repeat(24)}`;
const APPROVAL_ID = `apv_${'e'.repeat(32)}`;
const NOW = '2026-12-01T10:00:00.000Z';

const CONNECTION = {
  id: CONNECTION_ID, provider: 'github', name: 'acme GitHub', enabled: true, generation: 3, webhookPath: `/webhooks/automations/${CONNECTION_ID}`,
  secretRotatedAt: NOW, lastDeliveryAt: null, secretSource: 'generated', outboundConfigured: false, createdAt: NOW, updatedAt: NOW
};
const RULE = {
  id: RULE_ID, connectionId: CONNECTION_ID, name: 'Triage issues', enabled: true, generation: 2,
  match: { repository: 'acme/app', events: ['issues'], label: 'agent', ignoreBots: true, actorAllowlist: ['alice'] },
  action: { profileId: 'default', instructions: 'Fix it.', proxyOperations: ['files_read'], budget: { ttlSeconds: 900, maxInputTokens: 200000, maxOutputTokens: 32000, maxCostMicros: 2000000 }, publishComment: false, cooldownSeconds: 300, maxConcurrent: 1 },
  createdAt: NOW, updatedAt: NOW
};
const WORKFLOW = {
  id: WORKFLOW_ID, ruleId: RULE_ID, ruleGeneration: 2, connectionId: CONNECTION_ID, deliveryId: DELIVERY_ID, eventType: 'github.issue.label_added',
  repository: 'acme/app', resourceNumber: 7, resourceUrl: 'https://github.com/acme/app/issues/7', label: 'agent', state: 'WAITING_FOR_HUMAN',
  workspaceId: null, agentId: null, agentStatus: null, errorCode: null, publishState: 'NONE', usage: { inputTokens: 1200, outputTokens: 300, costMicros: 4500 },
  coding: { projectId: PROJECT_ID, phase: 'verifying', branch: 'agent/fix-7', commitSha: null, prNumber: null, prUrl: null, traceId: null },
  approvalId: APPROVAL_ID, createdAt: NOW, updatedAt: NOW, terminalAt: null
};
const RECEIPT = {
  actionId: 'act_1', origin: 'runner', step: 'verify', actionClass: 'exec', repository: 'acme/app', branch: 'agent/fix-7', paths: [], command: ['npm', 'test'],
  decision: 'REQUIRE_APPROVAL', reasonCode: 'policy.requires_approval', state: 'PENDING', projectId: PROJECT_ID, globalRevisionId: 'grv_1', projectRevisionId: 'prv_1',
  inputFingerprint: null, traceId: null, outcome: { approvalId: APPROVAL_ID }, createdAt: NOW
};
const DELIVERY = {
  id: DELIVERY_ID, connectionId: CONNECTION_ID, providerDeliveryId: 'gh-delivery-1', providerEvent: 'issues', eventType: 'github.issue.label_added',
  repository: 'acme/app', resourceNumber: 7, label: 'agent', state: 'PROCESSED', outcome: 'matched', workflowsCreated: 1, replayable: true, receivedAt: NOW
};
const PROFILES = { data: { profiles: [{ id: 'default', displayName: 'Default', status: 'ACTIVE' }] } };

const READS = {
  '/automations/workflows': answer(200, { data: { workflows: [WORKFLOW] } }),
  [`/automations/workflows/${WORKFLOW_ID}`]: answer(200, { data: { workflow: WORKFLOW, result: null, transitions: [{ fromState: null, toState: 'QUEUED', actor: 'system', code: null, at: NOW }], actions: [RECEIPT], actionsCursor: null } }),
  '/automations/rules': answer(200, { data: { rules: [RULE] } }),
  '/automations/connections': answer(200, { data: { connections: [CONNECTION] } }),
  '/automations/health': answer(200, { data: { health: [] } }),
  '/automations/deliveries': answer(200, { data: { deliveries: [DELIVERY] } }),
  '/automations/metrics': answer(200, { data: { windowDays: 7, since: NOW, providers: [], rules: [] } }),
  '/agent-model-profiles': answer(200, PROFILES)
};

async function open(page: Page, path: string, pageId: 'automations' | 'automation-run' = 'automations') {
  await page.goto(`/dashboard${path}`);
  await expectPage(page, pageId);
}

test('every section is a route reached from the sidebar and the section links', async ({ page }) => {
  const problems = watchConsole(page);
  await stubBff(page, { reads: READS });
  await page.goto('/dashboard/workspaces');
  await sidebarLink(page, 'automations').click();
  await expectPage(page, 'automations');
  await expect(page.getByTestId('automation-runs')).toContainText('acme/app#7');
  await expect(page.getByTestId('automation-runs')).toContainText('Triage issues');
  const tabs = page.getByTestId('automation-tabs');
  for (const [label, path, testId] of [['Rules', '/automations/rules', 'automation-rules'], ['Connections', '/automations/connections', 'automation-connections'],
    ['Deliveries', '/automations/deliveries', 'automation-deliveries'], ['Metrics', '/automations/metrics', 'automation-metrics']] as const) {
    await tabs.getByRole('link', { name: label }).click();
    await expect(page).toHaveURL(new RegExp(`/dashboard${path}$`));
    await expectPage(page, 'automations');
    await expect(page.getByTestId(testId)).toBeVisible();
    await expect(tabs.getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
  }
  expect(problems).toEqual([]);
});

test('a runner notification link opens the run with its approval, coding receipts and policy references', async ({ page }) => {
  const problems = watchConsole(page);
  await stubBff(page, { reads: READS });
  await open(page, `/automations/runs/${WORKFLOW_ID}`, 'automation-run');
  await expect(page.getByTestId('automation-run-waiting')).toContainText('Waiting for your decision');
  await expect(page.getByTestId('automation-run-waiting').getByRole('link', { name: /Approvals page/ })).toHaveAttribute('href', '/dashboard/approvals');
  const coding = page.getByTestId('automation-coding');
  await expect(coding).toContainText('agent/fix-7');
  await expect(coding).toContainText('policy.requires_approval');
  await expect(coding).toContainText('npm test');
  await expect(coding.getByRole('link', { name: `Open the agent policy of project ${PROJECT_ID}` })).toHaveAttribute('href', `/dashboard/projects/${PROJECT_ID}/agent-policies`);
  await expectNoSeriousA11yViolations(page);
  expect(problems).toEqual([]);
});

test('a malformed run id is a not-found page and reads nothing', async ({ page }) => {
  const writes = await stubBff(page, { reads: READS });
  await page.goto('/dashboard/automations/runs/wfl_not-a-run');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  expect(writes).toEqual([]);
});

test('disabled and denied automations block the page; an unreachable runner offers a retry', async ({ page }) => {
  let state: 'disabled' | 'denied' | 'unavailable' = 'disabled';
  const blocked = answer(503, { error: 'unavailable', message: 'Automations are disabled on this instance (set AUTOMATIONS_ENABLED=true on api and runner).' });
  await stubBff(page, {
    reads: {
      ...READS,
      '/automations/connections': (route) => (state === 'disabled' ? blocked(route)
        : state === 'denied' ? answer(403, { error: 'forbidden', message: 'Forbidden.' })(route)
          : answer(503, { error: 'unavailable', message: 'Automations are temporarily unavailable.' })(route))
    }
  });
  await open(page, '/automations/connections');
  await expect(page.getByTestId('automations-blocked')).toContainText('Automations are disabled on this instance');
  await expect(page.getByRole('button', { name: 'New connection' })).toHaveCount(0);
  await expectNoSeriousA11yViolations(page);
  state = 'denied';
  await page.reload();
  await expect(page.getByTestId('automations-blocked')).toContainText('You cannot manage automations');
  state = 'unavailable';
  await page.reload();
  await expect(page.getByTestId('automations-blocked')).toContainText('temporarily unavailable');
  state = 'disabled';
  // Retry reads again; the section stays blocked while the runner says so.
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByTestId('automations-blocked')).toContainText('Automations are disabled on this instance');
});

test('a new connection reveals its generated secret once and leaves no trace of it', async ({ page }) => {
  const problems = watchConsole(page);
  const leaks = watchForLeaks(page);
  const writes = await stubBff(page, {
    reads: { ...READS, '/automations/connections': [answer(200, { data: { connections: [] } }), answer(200, { data: { connections: [CONNECTION] } })] },
    writes: { 'POST /automations/connections': answer(200, { data: { connection: CONNECTION, secret: GENERATED_SECRET } }) }
  });
  await open(page, '/automations/connections');
  await page.getByRole('button', { name: 'New connection' }).click();
  const dialog = page.getByTestId('automation-connection-dialog');
  await dialog.getByLabel('Connection name').fill('acme GitHub');
  await dialog.getByRole('button', { name: 'Create connection' }).click();
  const reveal = page.getByTestId('automation-secret-reveal');
  await expect(reveal.locator('[data-reveal=automation-secret]')).toHaveValue(GENERATED_SECRET);
  await expectNoSeriousA11yViolations(page);
  const [create] = writesTo(writes, 'POST', '/automations/connections');
  expect(create?.body).toEqual({ provider: 'github', name: 'acme GitHub' });
  expect(create?.csrf).toBeTruthy();
  // Only the acknowledgement dismisses it; an outside click does not.
  await page.mouse.click(5, 5);
  await expect(reveal).toBeVisible();
  await reveal.getByRole('button', { name: 'I saved the secret' }).click();
  await expect(reveal).toBeHidden();
  await expect(page.getByTestId('automation-connection')).toContainText('Generated by Cloud Harness');
  await leaks.assertClean(GENERATED_SECRET);
  expect(problems).toEqual([]);
});

test('navigating away from a rotated secret clears it', async ({ page }) => {
  const leaks = watchForLeaks(page);
  const writes = await stubBff(page, {
    reads: READS,
    writes: { [`POST /automations/connections/${CONNECTION_ID}/rotate-secret`]: answer(200, { data: { connection: { ...CONNECTION, generation: 4 }, secret: GENERATED_SECRET } }) }
  });
  await open(page, '/automations');
  await page.getByTestId('automation-tabs').getByRole('link', { name: 'Connections' }).click();
  await page.getByRole('button', { name: 'Rotate secret of acme GitHub' }).click();
  await page.getByTestId('automation-rotate-dialog').getByRole('button', { name: 'Rotate secret' }).click();
  await expect(page.getByTestId('automation-secret-reveal').locator('[data-reveal=automation-secret]')).toHaveValue(GENERATED_SECRET);
  expect(writesTo(writes, 'POST', `/automations/connections/${CONNECTION_ID}/rotate-secret`)[0]?.body).toEqual({ expectedGeneration: 3 });
  // Browser back leaves the section under the open reveal.
  await page.goBack();
  await expect(page).toHaveURL(/\/dashboard\/automations$/);
  await expect(page.getByTestId('automation-secret-reveal')).toBeHidden();
  await leaks.assertClean(GENERATED_SECRET);
});

test('a Linear connection takes the signing secret Linear issued, write-only, on create and rotate', async ({ page }) => {
  const leaks = watchForLeaks(page);
  const linear = { ...CONNECTION, provider: 'linear', name: 'Linear', secretSource: 'supplied' };
  const writes = await stubBff(page, {
    reads: { ...READS, '/automations/connections': [answer(200, { data: { connections: [] } }), answer(200, { data: { connections: [linear] } })] },
    writes: {
      'POST /automations/connections': answer(200, { data: { connection: linear } }),
      [`POST /automations/connections/${CONNECTION_ID}/rotate-secret`]: answer(200, { data: { connection: { ...linear, generation: 4 } } })
    }
  });
  await open(page, '/automations/connections');
  await page.getByRole('button', { name: 'New connection' }).click();
  const dialog = page.getByTestId('automation-connection-dialog');
  await dialog.getByLabel('Connection name').fill('Linear');
  await dialog.getByLabel('Provider').selectOption('linear');
  const field = dialog.getByLabel('Linear signing secret');
  await expect(field).toHaveAttribute('type', 'password');
  await field.fill(LINEAR_SECRET);
  await dialog.getByRole('button', { name: 'Create connection' }).click();
  await expect(dialog).toBeHidden();
  expect(writesTo(writes, 'POST', '/automations/connections')[0]?.body).toEqual({ provider: 'linear', name: 'Linear', signingSecret: LINEAR_SECRET });
  await expect(page.getByTestId('automation-secret-reveal')).toBeHidden();
  await expect(page.getByTestId('automation-connection')).toContainText('Issued by Linear');

  await page.getByRole('button', { name: 'Rotate secret of Linear' }).click();
  const rotate = page.getByTestId('automation-rotate-dialog');
  await rotate.getByLabel(/signing secret/i).fill(LINEAR_SECRET);
  await rotate.getByRole('button', { name: 'Rotate secret' }).click();
  await expect(rotate).toBeHidden();
  const [rotation] = writesTo(writes, 'POST', `/automations/connections/${CONNECTION_ID}/rotate-secret`);
  expect(rotation?.body).toEqual({ expectedGeneration: 3, signingSecret: LINEAR_SECRET });
  expect(rotation?.csrf).toBeTruthy();
  await expect(page.getByTestId('automation-secret-reveal')).toBeHidden();
  await leaks.assertClean(LINEAR_SECRET);
});

test('a coding rule is created with its actor allowlist, and a stale toggle refetches the rules', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/409/] });
  const requested: string[] = [];
  page.on('request', (request) => { if (request.method() === 'GET') requested.push(new URL(request.url()).pathname); });
  const readsOf = (path: string) => requested.filter((entry) => entry === path).length;
  const writes = await stubBff(page, {
    reads: READS,
    writes: {
      'POST /automations/rules': answer(200, { data: { rule: RULE } }),
      [`PATCH /automations/rules/${RULE_ID}`]: answer(409, { error: 'conflict', message: 'The rule changed.' })
    }
  });
  await open(page, '/automations/rules');
  await page.getByRole('button', { name: 'New rule' }).click();
  const dialog = page.getByTestId('automation-rule-dialog');
  await dialog.getByLabel('Rule name').fill('Fix labelled issues');
  await dialog.getByLabel('Repository', { exact: true }).fill('acme/app');
  await dialog.getByLabel('Added label').fill('agent');
  await dialog.getByLabel('Allowed actors').fill('alice, bob');
  await dialog.getByLabel('Model profile').selectOption('default');
  await dialog.getByLabel('Instructions').fill('Fix the issue.');
  await dialog.getByLabel('Policy project').fill(PROJECT_ID);
  await dialog.getByLabel('Verify command').fill('npm test');
  await dialog.getByLabel('Pull request base branch').fill('main');
  await expectNoSeriousA11yViolations(page);
  await dialog.getByRole('button', { name: 'Create rule' }).click();
  await expect(dialog).toBeHidden();
  const [create] = writesTo(writes, 'POST', '/automations/rules');
  expect(create?.csrf).toBeTruthy();
  expect(create?.body).toMatchObject({
    connectionId: CONNECTION_ID, name: 'Fix labelled issues', enabled: false,
    match: { repository: 'acme/app', events: ['issues'], label: 'agent', ignoreBots: true, actorAllowlist: ['alice', 'bob'] },
    action: { profileId: 'default', instructions: 'Fix the issue.', coding: { projectId: PROJECT_ID, verifyCommand: 'npm test', baseBranch: 'main' } }
  });

  const ruleReads = () => readsOf('/dashboard/api/v1/automations/rules');
  const before = ruleReads();
  await page.getByRole('button', { name: 'Disable Triage issues' }).click();
  // Radix also mirrors a foreground toast into a transient screen-reader announcement, so scope to the visible toast.
  await expect(page.getByRole('region', { name: /Notifications/ }).getByText('The rule could not be disabled', { exact: true })).toBeVisible();
  await expect.poll(ruleReads).toBeGreaterThan(before);
  expect(writesTo(writes, 'PATCH', `/automations/rules/${RULE_ID}`)[0]?.body).toEqual({ expectedGeneration: 2, enabled: false });
  expect(problems).toEqual([]);
});

test('replay sends the delivery state shown and cancel sends an empty body', async ({ page }) => {
  const writes = await stubBff(page, {
    reads: READS,
    writes: { [`POST /automations/deliveries/${DELIVERY_ID}/replay`]: answer(200, { data: { outcome: 'matched', workflowIds: [WORKFLOW_ID] } }) }
  });
  await open(page, '/automations/deliveries');
  await expectNoSeriousA11yViolations(page);
  await page.getByRole('button', { name: 'Replay delivery gh-delivery-1' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Replay delivery' }).click();
  await expect(page.getByText('Delivery replayed. 1 run started.', { exact: true })).toBeVisible();
  expect(writesTo(writes, 'POST', `/automations/deliveries/${DELIVERY_ID}/replay`)[0]?.body).toEqual({ expectedState: 'PROCESSED' });

  await page.goto(`/dashboard/automations/runs/${WORKFLOW_ID}`);
  await expectPage(page, 'automation-run');
  await page.getByRole('button', { name: 'Cancel run' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: /Cancel run/ }).click();
  await expect.poll(() => writesTo(writes, 'POST', `/automations/workflows/${WORKFLOW_ID}/cancel`).length).toBe(1);
  const [cancel] = writesTo(writes, 'POST', `/automations/workflows/${WORKFLOW_ID}/cancel`);
  expect(cancel?.body).toEqual({});
  expect(cancel?.csrf).toBeTruthy();
});

test('run filters and the metrics window live in the URL', async ({ page }) => {
  const seen: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/api/v1/automations/')) seen.push(new URL(request.url()).pathname + new URL(request.url()).search); });
  await stubBff(page, { reads: READS });
  await open(page, `/automations?state=FAILED&ruleId=${RULE_ID}`);
  await expect.poll(() => seen.some((url) => url.startsWith('/dashboard/api/v1/automations/workflows?') && url.includes('state=FAILED') && url.includes(`ruleId=${RULE_ID}`))).toBe(true);
  await open(page, '/automations/metrics?windowDays=30');
  await expect.poll(() => seen.some((url) => url === '/dashboard/api/v1/automations/metrics?windowDays=30')).toBe(true);
  await page.getByLabel('Window').selectOption('1');
  await expect(page).toHaveURL(/windowDays=1$/);
  await expectNoSeriousA11yViolations(page);
});
