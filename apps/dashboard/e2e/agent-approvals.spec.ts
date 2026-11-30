import { expect, type Page, test } from '@playwright/test';
import { GRANTS, PLANS } from './fixtures/activity';
import {
  AGENT_APPROVALS, agentApproval, APPROVAL_ID, DIGEST, DISABLED_AGENT_APPROVALS, EXPIRED_ID, DECIDED_ID, HOSTILE, NO_AGENT_APPROVALS, WORKFLOW_ID
} from './fixtures/agent-approvals';
import { answer, expectNoSeriousA11yViolations, expectPage, type ReadHandler, watchConsole } from './support';
import { stubBff, writesTo } from './write-support';

// Agent actions on the Approvals page: coding steps the execution policy held for the owner. The
// decision body is exactly `{ decision, expectedDigest }` with the digest shown on the card; the
// runner alone decides whether it holds, and every refusal refreshes the list.

const DECISION = `/agent-approvals/${APPROVAL_ID}/decision`;
const EMPTY_GRANTS = { data: { grants: [] } };
const EMPTY_PLANS = { data: { enabled: true, approvalMode: 'required', plans: [] } };

async function openApprovals(page: Page, agent: ReadHandler | ReadHandler[], writes: Record<string, ReadHandler | ReadHandler[]> = {}) {
  const recorded = await stubBff(page, {
    reads: { '/agent-approvals': agent, '/privilege-grants': answer(200, EMPTY_GRANTS), '/package-plans': answer(200, EMPTY_PLANS) },
    writes
  });
  await page.goto('/dashboard/approvals');
  await expectPage(page, 'approvals');
  return recorded;
}

const card = (page: Page, approvalId: string) => page.locator(`[data-testid="agent-approval-card"][data-approval-id="${approvalId}"]`);

test('shows exactly what each held step would do, and offers a decision only on an actionable one', async ({ page }) => {
  const problems = watchConsole(page);
  await openApprovals(page, answer(200, AGENT_APPROVALS));
  const section = page.getByTestId('agent-approvals');
  await expect(section.getByRole('heading', { name: 'Agent actions' })).toBeVisible();
  await expect(page.getByTestId('agent-approval-card')).toHaveCount(3);

  const pending = card(page, APPROVAL_ID);
  await expect(pending.getByRole('heading', { name: 'Push the branch' })).toBeVisible();
  await expect(pending).toContainText('Pending');
  await expect(pending).toContainText('git_push');
  await expect(pending).toContainText('octo/widgets');
  await expect(pending).toContainText('agent/fix-login');
  // Exact argv: a token with a space and an empty token are quoted, so nothing reads ambiguously.
  await expect(pending).toContainText('git push origin "agent/fix login" ""');
  await expect(pending).toContainText('src/file-19.ts');
  await expect(pending).not.toContainText('src/file-20.ts');
  await expect(pending).toContainText('and 2 more');
  await expect(pending).toContainText('class_requires_approval');
  await expect(pending).toContainText('escalate · risk 0.82 · confidence 0.90');
  await expect(pending).toContainText('3 files, +10 −2');
  await expect(pending.getByTestId('digest')).toHaveAttribute('title', `Action digest: ${DIGEST}`);
  // The run link is the same document path the runner's notifications use.
  await expect(pending.getByRole('link', { name: WORKFLOW_ID })).toHaveAttribute('href', `/dashboard/automations/runs/${WORKFLOW_ID}`);
  await expect(pending.getByRole('button', { name: 'Approve: Push the branch' })).toBeVisible();
  await expect(pending.getByRole('button', { name: 'Deny: Push the branch' })).toBeVisible();

  // Decided and expired requests stay listed, truthfully, without actions.
  const decided = card(page, DECIDED_ID);
  await expect(decided).toContainText('Denied');
  await expect(decided).toContainText('by you');
  await expect(decided).toContainText('The change could not be read when the run paused.');
  await expect(decided.getByRole('button')).toHaveCount(0);
  const expired = card(page, EXPIRED_ID);
  await expect(expired).toContainText('Expired');
  await expect(expired.getByRole('button')).toHaveCount(0);

  // Hostile strings from the runner are text, never markup.
  await expect(pending).toContainText(HOSTILE);
  await expect(page.locator('main img')).toHaveCount(0);

  // The nav badge counts only the actionable agent action.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await expect(page.locator('main [style]')).toHaveCount(0);
  await expectNoSeriousA11yViolations(page);
  expect(problems).toEqual([]);
});

test('approving confirms the exact descriptor and digest, sends the exact body with CSRF, and refreshes', async ({ page }) => {
  const decided = { data: { enabled: true, approvals: [agentApproval({ state: 'APPROVED', decidedAt: '2026-11-30T10:06:00.000Z', decidedBy: 'owner' })] } };
  const writes = await openApprovals(page, [answer(200, AGENT_APPROVALS), answer(200, decided)], {
    [`POST ${DECISION}`]: answer(200, { data: { approval: decided.data.approvals[0], workflowState: 'RUNNING' } })
  });
  await card(page, APPROVAL_ID).getByRole('button', { name: 'Approve: Push the branch' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('heading', { name: 'Approve: Push the branch?' })).toBeVisible();
  await expect(dialog).toContainText(`Action digest ${DIGEST}`);
  await expect(dialog.getByTestId('agent-decision-descriptor')).toContainText('git_push');
  await expect(dialog.getByTestId('agent-decision-descriptor')).toContainText('octo/widgets');
  await expect(dialog.getByTestId('agent-decision-descriptor')).toContainText('git push origin "agent/fix login" ""');
  // Cancel is the safe default: nothing is sent.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(writesTo(writes, 'POST', DECISION)).toHaveLength(0);

  await card(page, APPROVAL_ID).getByRole('button', { name: 'Approve: Push the branch' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeHidden();
  const [write] = writesTo(writes, 'POST', DECISION);
  expect(write?.body).toEqual({ decision: 'approve', expectedDigest: DIGEST });
  expect(write?.csrf).toBeTruthy();
  await expect(page.getByText('Approved: Push the branch.', { exact: true })).toBeVisible();
  await expect(card(page, APPROVAL_ID)).toContainText('Approved, resuming');
  await expect(card(page, APPROVAL_ID).getByRole('button')).toHaveCount(0);
});

test('denying sends deny with the shown digest', async ({ page }) => {
  const writes = await openApprovals(page, answer(200, AGENT_APPROVALS));
  await card(page, APPROVAL_ID).getByRole('button', { name: 'Deny: Push the branch' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('heading', { name: 'Deny: Push the branch?' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writesTo(writes, 'POST', DECISION)[0]?.body).toEqual({ decision: 'deny', expectedDigest: DIGEST });
});

for (const [name, status, error, copy] of [
  ['a stale digest (409)', 409, 'approval_stale', 'The run changed since this request was shown'],
  ['a concurrent decision (409)', 409, 'approval_already_decided', 'This request was already decided'],
  ['an expired request (410)', 410, 'approval_expired', 'This request expired before the decision arrived']
] as const) {
  test(`${name} is explained and the list refreshes to what the runner holds`, async ({ page }) => {
    watchConsole(page, { allow: [/Failed to load resource/] });
    const after = { data: { enabled: true, approvals: [agentApproval({ state: error === 'approval_already_decided' ? 'APPROVED' : 'EXPIRED' })] } };
    await openApprovals(page, [answer(200, AGENT_APPROVALS), answer(200, after)], {
      [`POST ${DECISION}`]: answer(status, { error, message: 'refused' })
    });
    await card(page, APPROVAL_ID).getByRole('button', { name: 'Approve: Push the branch' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByText(copy).first()).toBeVisible();
    await expect(page.getByTestId('agent-approval-card')).toHaveCount(1);
    await expect(card(page, APPROVAL_ID).getByRole('button')).toHaveCount(0);
  });
}

test('a decision after the session ended says so instead of a generic failure', async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  await openApprovals(page, answer(200, AGENT_APPROVALS), { [`POST ${DECISION}`]: answer(401, { error: 'session_ended' }) });
  await page.route('**/dashboard/api/v1/session', (route) => answer(401, { error: 'session_ended' })(route));
  await card(page, APPROVAL_ID).getByRole('button', { name: 'Approve: Push the branch' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('Push the branch could not be approved', { exact: true })).toBeVisible();
  await expect(page.getByText(/session/i).first()).toBeVisible();
});

test('a pending request listed while the feature is off offers no decision and is not counted', async ({ page }) => {
  await openApprovals(page, answer(200, { data: { enabled: false, approvals: [agentApproval()] } }));
  await expect(page.getByTestId('agent-approvals-disabled')).toBeVisible();
  await expect(card(page, APPROVAL_ID)).toBeVisible();
  await expect(card(page, APPROVAL_ID).getByRole('button')).toHaveCount(0);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
});

test('disabled, unavailable and empty are three different states', async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  let answerWith: ReadHandler = answer(200, DISABLED_AGENT_APPROVALS);
  await openApprovals(page, (route) => answerWith(route));
  const section = page.getByTestId('agent-approvals');
  await expect(section.getByTestId('agent-approvals-disabled')).toContainText('AGENT_APPROVALS_ENABLED=true');
  await expect(section.getByRole('button', { name: /Approve|Deny/ })).toHaveCount(0);

  // A failed read never reads as "nothing is waiting"; Retry asks again.
  answerWith = answer(503, { error: 'unavailable', message: 'Agent approvals are not available.' });
  await page.reload();
  await expectPage(page, 'approvals');
  await expect(section.getByTestId('agent-approvals-unavailable')).toContainText('could not be loaded');
  await expect(section).not.toContainText('No agent actions are waiting.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('!');
  answerWith = answer(200, NO_AGENT_APPROVALS);
  await section.getByRole('button', { name: 'Retry' }).click();
  await expect(section).toContainText('No agent actions are waiting.');
  await expect(section.getByTestId('agent-approvals-disabled')).toHaveCount(0);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
});

test('a failed agent read keeps the known count, marked partial, and legible in the light theme', async ({ page }) => {
  watchConsole(page, { allow: [/Failed to load resource/] });
  // Settled colours (no fade-in) in the light theme, where the partial badge is easiest to misread.
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await stubBff(page, {
    reads: {
      '/agent-approvals': answer(503, { error: 'unavailable' }), '/privilege-grants': answer(200, GRANTS), '/package-plans': answer(200, EMPTY_PLANS)
    }
  });
  await page.goto('/dashboard/approvals');
  await expectPage(page, 'approvals');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1+');
  await expectNoSeriousA11yViolations(page);
});

test('a notification deep link opens the page, and the Activity summary counts agent actions', async ({ page }) => {
  await stubBff(page, {
    reads: {
      '/agent-approvals': answer(200, AGENT_APPROVALS), '/privilege-grants': answer(200, GRANTS), '/package-plans': answer(200, PLANS),
      '/activity': answer(200, { data: { events: [] } })
    }
  });
  // The runner's waiting notification links to /dashboard/approvals.
  await page.goto('/dashboard/approvals');
  await expectPage(page, 'approvals');
  await expect(card(page, APPROVAL_ID)).toBeVisible();
  await expect(page.getByTestId('approvals-badge')).toHaveText('3');
  await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: /^Activity/ }).click();
  await expectPage(page, 'activity');
  const summary = page.getByTestId('approvals-summary');
  await expect(summary).toContainText('3 approvals are waiting.');
  await expect(summary).toContainText('1 privilege request · 1 package plan · 1 agent action');
});

test('works at 375px without page-level horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openApprovals(page, answer(200, AGENT_APPROVALS));
  await expect(card(page, APPROVAL_ID)).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
