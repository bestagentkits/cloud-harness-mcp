import { expect, type Page, test } from '@playwright/test';
import { answer, watchConsole } from './support';
import { WORKSPACE_ID } from './fixtures/workspaces';

// CSRF and Origin negatives for every write area this phase moved to React, against the real
// in-process BFF: its session, CSRF and Origin checks run before any handler, so a refused
// write never reaches the (unreachable) runner. A write that passes them fails later with a
// server error, never a 401 or 403.

const API = '/dashboard/api/v1';
const ws = `/workspaces/${WORKSPACE_ID}`;
// A well-formed id, so these writes pass the route's own validation and reach the runner.
const ARTIFACT_ID = `art_${'a'.repeat(24)}`;
const TERMINAL = `${ws}/terminals/term_${'a'.repeat(24)}`;
const CONNECTION_ID = `whc_${'a'.repeat(32)}`;
const RULE_ID = `arl_${'a'.repeat(32)}`;
const WORKFLOW_ID = `wfl_${'a'.repeat(32)}`;
const DELIVERY_ID = `dlv_${'a'.repeat(32)}`;

const AREAS: Array<{ area: string; method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body: unknown; reachesRunner?: true }> = [
  { area: 'files', method: 'PUT', path: `${ws}/files/content`, body: { path: 'a.txt', content: 'x', expectedSha256: 'a'.repeat(64) } },
  { area: 'git', method: 'POST', path: `${ws}/git/fetch`, body: { remote: 'origin' } },
  { area: 'worktrees', method: 'POST', path: `${ws}/worktrees`, body: { name: 'wt', ref: 'main' } },
  { area: 'automation skills', method: 'POST', path: `${ws}/skills/lint/run`, body: { script: 'check.sh', expectedContentSha256: 'a'.repeat(64) } },
  { area: 'automation hooks', method: 'POST', path: `${ws}/hooks/run`, body: { name: 'format', event: 'manual', expectedManifestSha256: 'a'.repeat(64) } },
  { area: 'deploy', method: 'POST', path: `${ws}/deployments/run`, body: { name: 'production' } },
  { area: 'finalize', method: 'POST', path: `${ws}/finalize`, body: { all: true, push: false, commitMessage: 'x', idempotencyKey: 'k'.repeat(16) } },
  { area: 'close', method: 'POST', path: `${ws}/close`, body: { expectedGeneration: 1 } },
  { area: 'open workspace', method: 'POST', path: '/workspaces', body: { repositoryUrl: 'https://github.com/acme/rocket', idempotencyKey: 'k'.repeat(16) } },
  { area: 'artifacts create', method: 'POST', path: '/artifacts', body: { workspaceId: WORKSPACE_ID, path: 'a', logicalName: 'a', expectedGeneration: 0 } },
  { area: 'artifacts restore', method: 'POST', path: `/artifacts/${ARTIFACT_ID}/restore`, body: { workspaceId: WORKSPACE_ID, path: 'a.txt', overwrite: false }, reachesRunner: true },
  { area: 'artifacts delete', method: 'DELETE', path: `/artifacts/${ARTIFACT_ID}`, body: { expectedGeneration: 1 }, reachesRunner: true },
  { area: 'packages', method: 'POST', path: '/packages/rollback', body: { bindingId: 'pkb_1', releaseId: 'pkr_1', expectedGeneration: 1 } },
  { area: 'agent policy save', method: 'PUT', path: '/agent-policies/global', body: { document: { version: 1 }, expectedVersion: 0, confirmWeakening: false } },
  { area: 'agent policy check', method: 'POST', path: '/agent-policies/global/validate', body: { document: { version: 1 }, intent: 'save' } },
  { area: 'agent policy remove', method: 'DELETE', path: `/agent-policies/projects/prj_${'a'.repeat(24)}`, body: { expectedVersion: 1, confirmWeakening: false } },
  { area: 'agent policy rollback', method: 'POST', path: '/agent-policies/revisions/apr_11111111111111111111111111111111/rollback', body: { expectedVersion: 1, confirmWeakening: false } },
  { area: 'inbox mark read', method: 'POST', path: '/inbox/read', body: { notificationIds: [`ntf_${'a'.repeat(32)}`] } },
  { area: 'inbox mark all', method: 'POST', path: '/inbox/read', body: { all: true, through: 1 } },
  { area: 'notification preferences', method: 'PUT', path: '/notification-preferences', body: { preferences: [{ channel: 'github', kind: 'agent.failed', enabled: false }] } },
  // The terminal dock, the cockpit Terminal tab and the Terminal Hub share these writes.
  { area: 'terminal open', method: 'POST', path: `${ws}/terminals`, body: { cols: 80, rows: 24 } },
  { area: 'terminal open in a repository', method: 'POST', path: `${ws}/terminals`, body: { cols: 80, rows: 24, repositoryId: 'api' } },
  { area: 'terminal input', method: 'POST', path: `${TERMINAL}/input`, body: { data: 'bHMK' } },
  { area: 'terminal resize', method: 'POST', path: `${TERMINAL}/resize`, body: { cols: 100, rows: 30 } },
  { area: 'terminal close', method: 'POST', path: `${TERMINAL}/close`, body: {} },
  { area: 'automation connection create', method: 'POST', path: '/automations/connections', body: { provider: 'github', name: 'acme' } },
  { area: 'automation connection update', method: 'PATCH', path: `/automations/connections/${CONNECTION_ID}`, body: { expectedGeneration: 1, enabled: false } },
  { area: 'automation connection rotate', method: 'POST', path: `/automations/connections/${CONNECTION_ID}/rotate-secret`, body: { expectedGeneration: 1 } },
  { area: 'automation connection delete', method: 'DELETE', path: `/automations/connections/${CONNECTION_ID}`, body: { expectedGeneration: 1 } },
  { area: 'automation rule create', method: 'POST', path: '/automations/rules', body: { connectionId: CONNECTION_ID, name: 'r', enabled: false, match: {}, action: {} } },
  { area: 'automation rule update', method: 'PATCH', path: `/automations/rules/${RULE_ID}`, body: { expectedGeneration: 1, enabled: true } },
  { area: 'automation rule delete', method: 'DELETE', path: `/automations/rules/${RULE_ID}`, body: { expectedGeneration: 1 } },
  { area: 'automation rule preview', method: 'POST', path: `/automations/rules/${RULE_ID}/preview`, body: { sample: {} } },
  { area: 'automation run cancel', method: 'POST', path: `/automations/workflows/${WORKFLOW_ID}/cancel`, body: {} },
  { area: 'automation delivery replay', method: 'POST', path: `/automations/deliveries/${DELIVERY_ID}/replay`, body: { expectedState: 'PROCESSED' } },
  { area: 'agent policy simulate', method: 'POST', path: '/agent-policies/simulate', body: { action: { version: 1, actionClass: 'read', repository: 'acme/rocket' } } }
];

/** Reads answer empty so the page renders; writes and the session go to the real BFF. */
async function realWrites(page: Page) {
  await page.route(`**${API}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice(API.length);
    if (['/session', '/profile', '/preferences'].includes(path) || request.method() !== 'GET') return route.fallback();
    return answer(200, { data: {} })(route);
  });
}

function pageWrite(page: Page, { method, path, body }: (typeof AREAS)[number], headers: Record<string, string>) {
  return page.evaluate(async ({ url, method: verb, body: payload, headers: extra }) => {
    const response = await fetch(url, { method: verb, headers: { 'content-type': 'application/json', accept: 'application/json', ...extra }, body: JSON.stringify(payload) });
    return { status: response.status, json: await response.json().catch(() => null) as unknown };
  }, { url: `${API}${path}`, method, body, headers });
}

test.beforeEach(async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  await realWrites(page);
  await page.goto('/dashboard/workspaces');
  expect(await page.evaluate(async (url) => (await fetch(url)).status, `${API}/session`)).toBe(200);
});

// Every test signs in as the same owner, and the API allows that principal 120 requests a
// minute; one page load per check keeps this spec from starving the specs that follow it.
test('a write without the CSRF token, or with a wrong one, is refused with 403 in every area', async ({ page }) => {
  for (const area of AREAS) {
    for (const headers of [{}, { 'x-csrf-token': 'not-the-session-token' }]) {
      const result = await pageWrite(page, area, headers);
      expect(result.status, area.area).toBe(403);
      expect(result.json, area.area).toEqual({ error: 'csrf_failed' });
    }
  }
});

test('a write from another Origin is refused with 403 in every area', async ({ page }) => {
  for (const area of AREAS) {
    const response = await page.request.fetch(`${API}${area.path}`, {
      method: area.method,
      headers: { origin: 'https://attacker.example.test', 'content-type': 'application/json' },
      data: area.body
    });
    expect(response.status(), area.area).toBe(403);
    expect(await response.json(), area.area).toEqual({ error: 'forbidden_origin' });
  }
});

test('a write with the session token passes the checks and fails only at the runner', async ({ page }) => {
  const token = await page.evaluate(async (url) => ((await (await fetch(url)).json()) as { csrfToken: string }).csrfToken, `${API}/session`);
  for (const area of AREAS) {
    const result = await pageWrite(page, area, { 'x-csrf-token': token });
    expect([401, 403], area.area).not.toContain(result.status);
    // The e2e runner is unreachable, so a write that got past validation answers "unavailable".
    if (area.reachesRunner) expect(result.json, area.area).toMatchObject({ error: 'unavailable' });
  }
});
