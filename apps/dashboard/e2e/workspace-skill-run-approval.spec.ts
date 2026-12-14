import { expect, type Page, test } from '@playwright/test';
import { answer, expectNoSeriousA11yViolations, type ReadHandler, watchConsole } from './support';
import { WORKSPACE_ID } from './fixtures/workspaces';
import { cockpitTabReads, SHA } from './fixtures/cockpit-tabs';
import { type RecordedWrite, stubBff, watchForLeaks, writesTo } from './write-support';

// A skill script runs in a disposable helper container only with an owner privilege grant. The
// first run request is answered 428 with the grant the runner minted for exactly that request;
// the cockpit shows the request, approves or rejects the grant, and on approval sends the same
// body once more with `approvalGrantToken`. The grant id is the token: it must never reach the
// URL, storage, the DOM or the console. This replaces the browser part of the legacy
// `apps/api/test/dashboard-skill-run-approval.test.ts`.

const base = `/workspaces/${WORKSPACE_ID}`;
const RUN = `${base}/skills/lint/run`;
const GRANT = 'pvg_0f1e2d3c4b5a69788796a5b4c3d2e1f0';
const APPROVE = `/privilege-grants/${GRANT}/approve`;
const REJECT = `/privilege-grants/${GRANT}/reject`;
const BODY = { script: 'check.sh', expectedContentSha256: SHA, source: 'repository' };
// The listed skill names the tier it resolved from, so the run sends `source` and the retry repeats it.
const reads: Record<string, ReadHandler> = {
  ...cockpitTabReads(base),
  [`${base}/skills`]: answer(200, { data: { skills: [{ name: 'lint', tier: 'library', source: 'repository', description: 'Runs the linters.', contentSha256: SHA }] } })
};

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const needsApproval = (expiresAt = inMinutes(1)) => answer(428, {
  error: 'privilege_approval_required',
  message: 'This action needs your approval before it runs.',
  grantRequest: { grantId: GRANT, expiresAt }
});

async function requestRun(page: Page) {
  await page.goto(`/dashboard${base}/automation`);
  await page.getByRole('button', { name: 'Run script of lint' }).click();
  const form = page.getByRole('dialog', { name: 'Run a skill script' });
  await form.getByLabel('Script').fill('check.sh');
  await form.getByRole('button', { name: 'Run script' }).click();
  return page.getByRole('dialog', { name: 'Approve and run this skill script?' });
}

const paths = (writes: RecordedWrite[]) => writes.map((entry) => `${entry.method} ${entry.path}`);

test('approve and run: the grant is approved and the same request runs once more with it', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/428/] });
  const leaks = watchForLeaks(page);
  const writes = await stubBff(page, {
    reads,
    writes: { [`POST ${RUN}`]: [needsApproval(), answer(200, { data: { exitCode: 0, durationMs: 40, executionMode: 'helper-container', output: 'lint ok' }, truncated: true })] }
  });
  const approval = await requestRun(page);
  await expect(approval).toContainText('lint');
  await expect(approval).toContainText('check.sh');
  await expect(approval).toContainText(SHA);
  await expect(approval).toContainText('repository');
  await expect(approval.getByRole('button', { name: 'Approve and run' })).toBeFocused();
  await expectNoSeriousA11yViolations(page);
  await approval.getByRole('button', { name: 'Approve and run' }).click();

  await expect(page.getByLabel('lint · check.sh output')).toHaveText('lint ok');
  const result = page.getByRole('region', { name: 'lint · check.sh' });
  await expect(result).toContainText('Disposable helper container');
  await expect(result).toContainText('Output is truncated.');
  await expect(approval).toBeHidden();
  expect(paths(writes)).toEqual([`POST ${RUN}`, `POST ${APPROVE}`, `POST ${RUN}`]);
  expect(writesTo(writes, 'POST', RUN).map((entry) => entry.body)).toEqual([BODY, { ...BODY, approvalGrantToken: GRANT }]);
  expect(writesTo(writes, 'POST', APPROVE)[0]!.body).toEqual({});
  expect(writes.every((entry) => entry.csrf)).toBe(true);

  expect(page.url()).not.toContain(GRANT);
  await leaks.assertClean(GRANT);
  expect(problems.filter((line) => !/Failed to load resource/.test(line))).toEqual([]);
});

test('reject: the grant is rejected and the script never runs', async ({ page }) => {
  const writes = await stubBff(page, { reads, writes: { [`POST ${RUN}`]: needsApproval() } });
  const approval = await requestRun(page);
  await approval.getByRole('button', { name: 'Reject' }).click();
  await expect(approval).toBeHidden();
  await expect(page.getByRole('region', { name: /Notifications/ }).getByText('Approval rejected. The script did not run.')).toBeVisible();
  expect(paths(writes)).toEqual([`POST ${RUN}`, `POST ${REJECT}`]);
  expect(writes.every((entry) => entry.csrf)).toBe(true);
});

test('leaving the tab with an approval open rejects the grant', async ({ page }) => {
  const writes = await stubBff(page, { reads, writes: { [`POST ${RUN}`]: needsApproval() } });
  await page.goto(`/dashboard${base}`);
  await page.getByRole('navigation', { name: 'Workspace sections' }).getByRole('link', { name: 'Automation' }).click();
  await page.getByRole('button', { name: 'Run script of lint' }).click();
  const form = page.getByRole('dialog', { name: 'Run a skill script' });
  await form.getByLabel('Script').fill('check.sh');
  await form.getByRole('button', { name: 'Run script' }).click();
  await expect(page.getByRole('dialog', { name: 'Approve and run this skill script?' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${base}$`));
  await expect.poll(() => paths(writes)).toEqual([`POST ${RUN}`, `POST ${REJECT}`]);
});

test('an expired approval is not offered, and a stale digest after approval is reported', async ({ page }) => {
  const writes = await stubBff(page, {
    reads,
    writes: {
      [`POST ${RUN}`]: [needsApproval(new Date(Date.now() + 1_500).toISOString()), needsApproval(), answer(409, { error: 'conflict', message: 'Changed.' })]
    }
  });
  const approval = await requestRun(page);
  const form = page.getByRole('dialog', { name: 'Run a skill script' });
  await expect(form.getByRole('alert')).toContainText('The approval expired before it was approved');
  await expect(approval).toBeHidden();
  expect(writesTo(writes, 'POST', APPROVE)).toEqual([]);

  // A new attempt mints a new grant; the skill changed meanwhile, so the approved run is refused.
  await form.getByRole('button', { name: 'Run script' }).click();
  await page.getByRole('dialog', { name: 'Approve and run this skill script?' }).getByRole('button', { name: 'Approve and run' }).click();
  await expect(form.getByRole('alert')).toContainText('The skill changed since this page loaded');
  expect(writesTo(writes, 'POST', RUN).map((entry) => entry.body)).toEqual([BODY, BODY, { ...BODY, approvalGrantToken: GRANT }]);
});
