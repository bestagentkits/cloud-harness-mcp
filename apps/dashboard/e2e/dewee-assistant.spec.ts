import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { answer, expectNoSeriousA11yViolations, expectPage, watchConsole } from './support';
import { stubBff, writesTo } from './write-support';

// The embedded assistant end to end: the real widget, the real Dewee BFF (Access, session,
// CSRF, rate limit) and a scripted loopback gateway (`e2e/dewee-gateway-stub.mjs`). The agent
// may navigate and prepare a mutation; nothing is written until the owner confirms the exact
// request, and no secret reaches the gateway through page context or action results.

const SENTINEL = 'e2e-assistant-leak-sentinel';
const PROJECT_ID = `prj_${'a'.repeat(24)}`;
const NEW_PROJECT_ID = `prj_${'b'.repeat(24)}`;
const WIDGET_SESSION_KEY = 'dewee-webchat:session:/dashboard/api/v1/dewee';

/** Project rows carrying a secret-shaped field the page context must never forward. */
const projects = { data: { projects: [{ id: PROJECT_ID, name: 'Rocket', state: 'ACTIVE', generation: 2, token: SENTINEL, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', deletedAt: null }] }, truncated: false };

async function gatewayMessages(page: Page): Promise<string[]> {
  const response = await page.request.get('/__e2e/dewee-messages');
  return ((await response.json()) as { messages: string[] }).messages;
}

/** Every Dewee BFF request the widget makes, with whether it carried the CSRF header. */
function trackDewee(page: Page): Array<{ method: string; path: string; csrf: boolean }> {
  const seen: Array<{ method: string; path: string; csrf: boolean }> = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/dashboard/api/v1/dewee/')) seen.push({ method: request.method(), path: url.pathname, csrf: Boolean(request.headers()['x-csrf-token']) });
  });
  return seen;
}

async function openAssistant(page: Page) {
  await page.getByTestId('assistant-trigger').click();
  const input = page.locator('dewee-chat').getByRole('textbox');
  await expect(input).toBeVisible();
  return input;
}

async function ask(page: Page, text: string) {
  const input = page.locator('dewee-chat').getByRole('textbox');
  await input.fill(text);
  await input.press('Enter');
}

test.beforeEach(async ({ page }) => {
  await page.request.delete('/__e2e/dewee-messages');
});

test('the agent navigates through a typed action with CSRF on every widget request', async ({ page }) => {
  const problems = watchConsole(page);
  const dewee = trackDewee(page);
  await stubBff(page, { reads: { '/projects': answer(200, projects) } });
  await page.goto('/dashboard/');
  await expectPage(page, 'overview');

  await openAssistant(page);
  await ask(page, 'Please open projects');
  await expectPage(page, 'projects');
  await expect(page.locator('dewee-chat').getByText('Done. Anything else?')).toBeVisible();

  // Every widget write carried the in-memory CSRF token; the token never sat in storage.
  const posts = dewee.filter((entry) => entry.method === 'POST');
  expect(posts.length).toBeGreaterThan(0);
  expect(posts.every((entry) => entry.csrf)).toBe(true);
  expect(await page.evaluate((key) => localStorage.getItem(key), WIDGET_SESSION_KEY)).toBeNull();
  // The widget's styles and the AA state colours were adopted (no inline <style>, which the CSP refuses).
  expect(await page.evaluate(() => {
    const root = document.querySelector('dewee-chat')?.shadowRoot;
    return { adopted: root?.adoptedStyleSheets.length ?? 0, inline: root?.querySelectorAll('style').length ?? -1 };
  })).toEqual({ adopted: 2, inline: 0 });

  await expectNoSeriousA11yViolations(page);
  expect(problems).toEqual([]);
});

test('a prepared mutation stays blocked until the owner confirms the exact request', async ({ page }) => {
  const problems = watchConsole(page);
  const recorded = await stubBff(page, {
    // Nothing waits, so the pane shows no approval cards and the chat keeps its room.
    reads: { '/projects': answer(200, projects), '/approvals': answer(200, { data: { items: [], nextCursor: null } }) },
    writes: { 'POST /projects': answer(200, { data: { id: NEW_PROJECT_ID, name: 'Assistant Alpha', generation: 1, token: SENTINEL } }) }
  });
  await page.goto('/dashboard/projects');
  await expectPage(page, 'projects');
  await openAssistant(page);
  await ask(page, 'create project please');

  const dialog = page.getByRole('alertdialog', { name: 'Create this project?' });
  await expect(dialog).toBeVisible();
  // A readable card first; the exact request one click away.
  await expect(dialog.getByTestId('prepared-request-card')).toContainText('Creates or starts something');
  await expect(dialog.getByLabel('What this request sets')).toContainText('Assistant Alpha');
  await expect(dialog.getByTestId('prepared-request')).toBeHidden();
  await dialog.getByText('Inspect raw payload').click();
  await expect(dialog.getByTestId('prepared-request')).toContainText('POST /dashboard/api/v1/projects');
  await expect(dialog.getByLabel('Request body')).toContainText('"name": "Assistant Alpha"');
  await expectNoSeriousA11yViolations(page);
  // Nothing has been written while the dialog waits.
  await page.waitForTimeout(300);
  expect(writesTo(recorded, 'POST', '/projects')).toEqual([]);

  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => writesTo(recorded, 'POST', '/projects').length).toBe(1);
  const [write] = writesTo(recorded, 'POST', '/projects');
  expect(write?.body).toEqual({ name: 'Assistant Alpha', expectedGeneration: 0 });
  expect(write?.csrf).toBeTruthy();
  await expect(page.locator('dewee-chat').getByText('Done. Anything else?')).toBeVisible();

  // The gateway saw the page context and the action result, never the secret-shaped fields.
  const messages = await gatewayMessages(page);
  expect(messages.some((message) => message.includes(PROJECT_ID))).toBe(true);
  expect(messages.some((message) => message.includes('dewee-action-result') && message.includes(NEW_PROJECT_ID))).toBe(true);
  expect(messages.filter((message) => message.includes(SENTINEL))).toEqual([]);
  expect(problems).toEqual([]);
});

test('a failed send tells the agent a fixed reason, never the server message', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/status of 500/] });
  const SERVER_SECRET = 'sk-e2eSENTINELabcdefghijklmnop';
  const recorded = await stubBff(page, {
    reads: { '/projects': answer(200, projects) },
    writes: { 'POST /projects': answer(500, { error: 'internal_error', message: `upstream said: ${SERVER_SECRET}` }) }
  });
  await page.goto('/dashboard/projects');
  await expectPage(page, 'projects');
  await openAssistant(page);
  await ask(page, 'create project please');

  const dialog = page.getByRole('alertdialog', { name: 'Create this project?' });
  await dialog.getByRole('button', { name: 'Create project' }).click();
  await expect.poll(() => writesTo(recorded, 'POST', '/projects').length).toBe(1);
  // The owner sees the server's message; the agent gets fixed text with the status and code.
  await expect(page.getByRole('region', { name: /Notifications/ }).getByText(`upstream said: ${SERVER_SECRET}`)).toBeVisible();
  await expect.poll(async () => (await gatewayMessages(page)).some((message) => message.includes('dewee-action-result') && message.includes('HTTP 500, internal_error'))).toBe(true);
  expect((await gatewayMessages(page)).filter((message) => message.includes('SENTINEL'))).toEqual([]);
  expect(problems).toEqual([]);
});

test('dismissing the confirmation denies the request and sends nothing', async ({ page }) => {
  const problems = watchConsole(page);
  const recorded = await stubBff(page, { reads: { '/projects': answer(200, projects) } });
  await page.goto('/dashboard/projects');
  await expectPage(page, 'projects');
  await openAssistant(page);
  await ask(page, 'create project please');

  const dialog = page.getByRole('alertdialog', { name: 'Create this project?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await gatewayMessages(page)).some((message) => message.includes('"status":"denied"'))).toBe(true);
  expect(recorded.filter((entry) => entry.method !== 'GET')).toEqual([]);
  expect(problems).toEqual([]);
});

test('the docked pane keeps the chat beside the page, confirms through the card and stores nothing sensitive', async ({ page }) => {
  const problems = watchConsole(page);
  const recorded = await stubBff(page, {
    // Nothing waits, so the pane shows no approval cards and the chat keeps its room.
    reads: { '/projects': answer(200, projects), '/approvals': answer(200, { data: { items: [], nextCursor: null } }) },
    writes: { 'POST /projects': answer(200, { data: { id: NEW_PROJECT_ID, name: 'Assistant Alpha', generation: 1, token: SENTINEL } }) }
  });
  await page.addInitScript(() => localStorage.setItem('ch-dashboard-preferences', JSON.stringify({ assistantLayout: 'docked' })));
  await page.goto('/dashboard/');
  await expectPage(page, 'overview');

  const trigger = page.getByTestId('assistant-trigger');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  const pane = page.getByRole('complementary', { name: 'Assistant' });
  await expect(pane).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(pane.locator('dewee-chat')).toHaveAttribute('data-mode', 'inline');

  // An agent-driven navigation keeps the pane and the conversation.
  await ask(page, 'Please open projects');
  await expectPage(page, 'projects');
  await expect(pane.locator('dewee-chat').getByText('Done. Anything else?')).toBeVisible();
  await ask(page, 'create project please');
  const dialog = page.getByRole('alertdialog', { name: 'Create this project?' });
  await expect(dialog.getByTestId('prepared-request-card')).toBeVisible();
  await expectNoSeriousA11yViolations(page);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  expect(recorded.filter((entry) => entry.method !== 'GET')).toEqual([]);

  // The step timeline names the actions and their outcomes, nothing they carried.
  const steps = pane.getByRole('region', { name: 'Assistant steps' });
  await expect(steps).toContainText('navigate');
  await expect(steps).toContainText('prepare_project_create');
  await expect(steps).toContainText('Declined');
  await expect(steps).not.toContainText('Assistant Alpha');

  // The layout preference is stored; the widget session token, page data and secrets are not.
  const storage = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key) ?? ''])));
  expect(storage[WIDGET_SESSION_KEY]).toBeUndefined();
  expect(JSON.stringify(storage)).not.toContain(SENTINEL);
  expect(JSON.stringify(storage)).not.toContain(PROJECT_ID);
  expect(JSON.parse(storage['ch-dashboard-preferences'] ?? '{}')).toMatchObject({ assistantLayout: 'docked' });

  // Undocking moves the same conversation into the floating popup.
  await pane.getByRole('button', { name: 'Undock assistant' }).click();
  await expect(pane).toBeHidden();
  await expect(page.locator('dewee-chat')).toHaveAttribute('data-mode', 'floating');
  await expect(page.locator('dewee-chat').getByText('Please open projects')).toBeVisible();
  expect(problems).toEqual([]);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the docked pane's empty chat, widget included, is axe clean (${colorScheme})`, async ({ page }) => {
    const problems = watchConsole(page);
    await stubBff(page, { reads: { '/projects': answer(200, projects) } });
    await page.emulateMedia({ colorScheme });
    await page.addInitScript(() => localStorage.setItem('ch-dashboard-preferences', JSON.stringify({ assistantLayout: 'docked' })));
    await page.goto('/dashboard/');
    await expectPage(page, 'overview');
    await page.getByTestId('assistant-trigger').click();
    const widget = page.getByRole('complementary', { name: 'Assistant' }).locator('dewee-chat');
    await expect(widget).toHaveAttribute('data-theme', colorScheme);
    // The widget's empty state (greeting and muted intro) is what the scan must reach.
    await expect(widget.locator('.welcome p')).toBeVisible();
    // The scan helper only sees document-level animations; let the widget's own fade-in settle.
    await widget.evaluate((element) => Promise.all((element.shadowRoot?.getAnimations() ?? []).map((animation) => animation.finished)));
    await expectNoSeriousA11yViolations(page);
    expect(problems).toEqual([]);
  });
}

const APPROVAL_ID = `apv_${'c'.repeat(32)}`;
const APPROVAL_DIGEST = 'e'.repeat(64);
const pendingApproval = {
  approvalId: APPROVAL_ID, kind: 'agent_action', state: 'PENDING', title: 'Run the verify command', summary: 'verify held by a project rule',
  subject: { type: 'agent', id: `agent_${'d'.repeat(24)}` }, workspaceId: `ws_${'f'.repeat(24)}`, decidable: true, digest: APPROVAL_DIGEST,
  dashboardUrl: '/dashboard/approvals', createdAt: '2026-12-01T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z', decidedAt: null, rememberable: false, risk: null
};
const activationRequest = {
  ...pendingApproval, approvalId: `oar_${'a'.repeat(32)}`, kind: 'activation', title: 'Enable a model profile', decidable: false, digest: null,
  dashboardUrl: '/dashboard/models', subject: { type: 'model_profile', id: 'fast' }, workspaceId: null
};

test('the docked pane shows pending approvals as cards the owner decides through the digest confirmation', async ({ page }) => {
  const problems = watchConsole(page);
  const decision = `/approvals/${APPROVAL_ID}/decision`;
  const recorded = await stubBff(page, {
    reads: { '/approvals': [answer(200, { data: { items: [pendingApproval, activationRequest], nextCursor: null } }), answer(200, { data: { items: [activationRequest], nextCursor: null } })] },
    writes: { [`POST ${decision}`]: answer(200, { data: { item: { ...pendingApproval, state: 'APPROVED' } } }) }
  });
  await page.addInitScript(() => localStorage.setItem('ch-dashboard-preferences', JSON.stringify({ assistantLayout: 'docked' })));
  await page.goto('/dashboard/');
  await expectPage(page, 'overview');
  await page.getByTestId('assistant-trigger').click();
  const pane = page.getByRole('complementary', { name: 'Assistant' });
  const cards = pane.getByRole('region', { name: 'Assistant: waiting on you' });
  await expect(cards.getByRole('heading', { name: 'Waiting on you (2)' })).toBeVisible();
  const agentCard = cards.locator(`[data-approval-id="${APPROVAL_ID}"]`);
  await expect(agentCard).toContainText('Agent action');
  await expect(agentCard).toContainText(`ws_${'f'.repeat(24)}`);
  await expect(agentCard).toContainText('eeeeeeeeeeee…eeeeee');
  const activationCard = cards.locator('[data-kind="activation"]');
  await expect(activationCard.getByRole('button')).toHaveCount(0);
  await expect(activationCard.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/dashboard/models');
  // The cards are checked with the page around them, widget included, once its own fade-in settled.
  await pane.locator('dewee-chat').evaluate((element) => Promise.all((element.shadowRoot?.getAnimations() ?? []).map((animation) => animation.finished)));
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(axe.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical').map((violation) => violation.id)).toEqual([]);

  await agentCard.getByRole('button', { name: 'Approve: Run the verify command' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(`Digest ${APPROVAL_DIGEST}`);
  expect(writesTo(recorded, 'POST', decision)).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(cards.getByRole('heading', { name: 'Waiting on you (1)' })).toBeVisible();
  const writes = writesTo(recorded, 'POST', decision);
  expect(writes).toHaveLength(1);
  expect(writes[0]?.body).toEqual({ decision: 'approve', digest: APPROVAL_DIGEST });
  expect(writes[0]?.csrf).toBeTruthy();
  expect(recorded.filter((entry) => entry.method !== 'GET')).toHaveLength(1);

  // No approval id or digest reaches browser storage.
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage].map((area) => Object.fromEntries(Object.keys(area).map((key) => [key, area.getItem(key) ?? ''])))));
  expect(storage).not.toContain(APPROVAL_ID);
  expect(storage).not.toContain(APPROVAL_DIGEST);
  expect(storage).not.toContain(activationRequest.approvalId);
  expect(problems).toEqual([]);
});

test('the command palette offers pages, recent workspaces and actions from the keyboard alone', async ({ page }) => {
  const problems = watchConsole(page);
  await stubBff(page, { reads: { '/projects': answer(200, projects) } });
  // A workspace visited earlier is offered under Recent (ids only, validated on read).
  await page.addInitScript(() => localStorage.setItem('ch-dashboard-recent-workspaces', JSON.stringify([`ws_${'r'.repeat(24)}`])));
  await page.goto('/dashboard/projects');
  await expectPage(page, 'projects');

  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('option', { name: /ws_r{24}/ })).toBeVisible();
  // The current page's primary action is a palette action too.
  await page.keyboard.type('New project');
  await expect(palette.getByRole('option', { name: /New project/ })).toBeVisible();
  await expectNoSeriousA11yViolations(page);

  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Ask the assistant');
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.locator('dewee-chat').getByRole('textbox')).toBeVisible();
  await expect(page.locator('dewee-chat').getByRole('textbox')).toBeFocused();
  expect(problems).toEqual([]);
});
