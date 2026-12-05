import { expect, type Locator, type Page, test } from '@playwright/test';
import { answer, expectNoSeriousA11yViolations, expectPage, type ReadHandler, watchConsole } from './support';
import { activeWorkspace, WORKSPACE_ID, workspacesList } from './fixtures/workspaces';
import { ARTIFACT, PACKAGES } from './fixtures/artifacts-packages';
import { lifecycle, settingsBody } from './fixtures/settings';
import { stubBff, writesTo } from './write-support';

// The open-workspace wizard (Workspaces primary action), the Artifacts page and the Packages
// page. Each write is asserted with its exact body, its fences and its CSRF header.

const SET = `skset_${'a'.repeat(20)}`;
const REV_LIB = `skrev_${'a'.repeat(20)}`;
const REV_SET = `skrev_${'b'.repeat(20)}`;
const REPO = 'https://github.com/acme/rocket';
const RESTORE = 'ch-dashboard-restore:open-workspace';

const toastTitled = (page: Page, title: string) => page.getByRole('region', { name: /Notifications/ }).getByText(title, { exact: true });
// The header button renders before the lazy page registers its handler; wait for page code.
const openWizard = async (page: Page) => {
  await expect(page.getByLabel('Search workspaces')).toBeVisible();
  await page.getByTestId('primary-action').click();
};
// The value the review step shows for a label.
const reviewed = (scope: Locator, label: string) => scope.locator('dt').getByText(label, { exact: true }).locator('xpath=following-sibling::dd');
const stored = (page: Page) => page.evaluate((key) => sessionStorage.getItem(key) ?? '', RESTORE);

const WIZARD_READS: Record<string, ReadHandler> = {
  '/workspaces': answer(200, workspacesList),
  [`/workspaces/${WORKSPACE_ID}`]: answer(200, { data: activeWorkspace }),
  '/skill-sets': answer(200, { data: { sets: [{ id: SET, name: 'Core engineering', description: 'Lint and test skills.', generation: 3 }] } }),
  '/toolkits': answer(200, { data: {
    toolkits: [{ id: 'obra/superpowers', name: 'Superpowers', description: 'Planning skills.', license: 'MIT' }],
    licensedKits: [{ kitId: 'engineer', name: 'Engineer kit', description: 'Licensed engineering kit.', defaultChannel: 'stable', available: true, credentialReady: false }]
  } })
};
const PREVIEW = answer(200, { data: { resolved: [{ name: 'lint' }, { name: 'test' }], excluded: [], conflicts: [{ name: 'lint', candidates: [{ revisionId: REV_LIB, tier: 'library' }, { revisionId: REV_SET, tier: 'set' }] }] } });

test('open workspace: repository, skills with a settled conflict, review, and one key across a lost answer', async ({ page }) => {
  const problems = watchConsole(page, { allow: [/Failed to load resource/] });
  const writes = await stubBff(page, {
    reads: WIZARD_READS,
    writes: {
      'POST /skill-sets/preview': PREVIEW,
      'POST /toolkits/preview': answer(200, { data: { requestFingerprint: 'f'.repeat(64), toolkitsCount: 1 } }),
      'POST /workspaces': [answer(503, { error: 'RUNNER_UNAVAILABLE', message: 'Try again.' }), answer(200, { data: { workspaceId: WORKSPACE_ID } })]
    }
  });
  await page.goto('/dashboard/workspaces');
  await expectPage(page, 'workspaces');
  await openWizard(page);
  const dialog = page.getByRole('dialog', { name: 'Open new workspace' });
  await expect(dialog.getByRole('list', { name: 'Open workspace steps' }).getByRole('listitem').first()).toHaveAttribute('aria-current', 'step');
  await expectNoSeriousA11yViolations(page);

  // The URL is checked before anything is sent; credentials in it are refused and never stored.
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Enter the repository HTTPS URL.');
  await dialog.getByLabel('Repository HTTPS URL').fill('https://owner:hunter2-token@github.com/acme/rocket');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Remove credentials');
  expect(await stored(page)).not.toContain('hunter2-token');
  // A query or fragment is where a pasted access token sits: refused, and never stored.
  await dialog.getByLabel('Repository HTTPS URL').fill(`${REPO}.git?private_token=hunter3-token`);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Remove the query and fragment');
  expect(await stored(page)).not.toContain('hunter3-token');
  await dialog.getByLabel('Repository HTTPS URL').fill(REPO);
  await dialog.getByLabel('Branch or commit ref').fill('main');
  await dialog.getByLabel('Network profile').selectOption('network-none');
  await dialog.getByRole('button', { name: 'Next' }).click();

  await dialog.getByLabel('Core engineering').check();
  await expect(dialog.getByText('2 skill(s) resolved, 1 conflict(s) to settle.')).toBeVisible();
  await dialog.getByLabel('Superpowers').check();
  // A licensed kit without a licence token cannot be chosen.
  await expect(dialog.getByLabel('Engineer kit')).toBeDisabled();
  await expectNoSeriousA11yViolations(page);

  // The draft survives a reload: the wizard reopens on the same step with the same choices.
  await page.reload();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Core engineering')).toBeChecked();
  await expect(dialog.getByLabel('Superpowers')).toBeChecked();

  await dialog.getByRole('button', { name: 'Next' }).click();
  // Launch stays blocked while the conflict has no override.
  await expect(dialog.getByRole('button', { name: 'Launch workspace' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('radio', { name: /set ·/ }).check();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog).toContainText(REPO);
  await expect(dialog).toContainText('1 toolkit selection(s) checked by the runner.');
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  // The pending launch is stored as a key and a digest of the request, never the request.
  const pending = JSON.parse(await stored(page)) as { launch?: { intent?: string } };
  expect(pending.launch?.intent).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(pending.launch)).not.toContain('github.com');
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WORKSPACE_ID}$`));
  await expect(toastTitled(page, 'Workspace opened.')).toBeVisible();

  const launches = writesTo(writes, 'POST', '/workspaces').map((entry) => entry.body as Record<string, unknown>);
  expect(launches).toHaveLength(2);
  expect(launches[0]).toEqual({
    repositoryUrl: REPO, ref: 'main', networkProfile: 'network-none',
    skillSets: [{ skillSetId: SET, expectedGeneration: 3 }], skillOverrides: { lint: REV_SET },
    toolkits: [{ kind: 'preset', id: 'obra/superpowers', scope: 'owner' }],
    idempotencyKey: launches[0]!.idempotencyKey
  });
  expect(typeof launches[0]!.idempotencyKey).toBe('string');
  expect(launches[1]!.idempotencyKey).toBe(launches[0]!.idempotencyKey);
  expect(writesTo(writes, 'POST', '/skill-sets/preview').at(-1)?.body).toEqual({ skillSets: [{ skillSetId: SET, expectedGeneration: 3 }], skillOverrides: { lint: REV_SET } });
  expect(writes.every((entry) => entry.csrf)).toBe(true);
  // A finished launch leaves no draft behind.
  expect(await stored(page)).toBe('');
  expect(problems).toEqual([]);
});

test('open workspace: a changed request is a new intent with a new key; cancel discards the draft', async ({ page }) => {
  const writes = await stubBff(page, {
    reads: WIZARD_READS,
    writes: { 'POST /workspaces': answer(503, { error: 'RUNNER_UNAVAILABLE', message: 'Try again.' }) }
  });
  await page.goto('/dashboard/workspaces');
  await openWizard(page);
  const dialog = page.getByRole('dialog', { name: 'Open new workspace' });
  await dialog.getByLabel('Repository HTTPS URL').fill(REPO);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByLabel('Branch or commit ref').fill('release');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect.poll(() => writesTo(writes, 'POST', '/workspaces').length).toBe(2);
  const keys = writesTo(writes, 'POST', '/workspaces').map((entry) => (entry.body as { idempotencyKey: string }).idempotencyKey);
  expect(new Set(keys).size).toBe(2);

  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  expect(await stored(page)).toBe('');
  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Open new workspace' })).toHaveCount(0);
});


test('open workspace: a requested lifetime is checked against the instance ceiling, restored, and sent only when set', async ({ page }) => {
  const ceiling = lifecycle();
  ceiling.settings.maxWallTtlSeconds = { value: 14_400, source: 'environment', runnerValue: 14_400, min: 60, max: 86_400 };
  const writes = await stubBff(page, {
    reads: { ...WIZARD_READS, '/settings': answer(200, settingsBody({ workspaceLifecycle: ceiling })) },
    writes: { 'POST /workspaces': [answer(503, { error: 'RUNNER_UNAVAILABLE', message: 'Try again.' }), answer(200, { data: { workspaceId: WORKSPACE_ID } })] }
  });
  await page.goto('/dashboard/workspaces');
  await openWizard(page);
  const dialog = page.getByRole('dialog', { name: 'Open new workspace' });
  await dialog.getByLabel('Repository HTTPS URL').fill(REPO);
  await expect(dialog).toContainText('Empty uses the instance default (15 min). This instance grants up to 240 min (4 h).');
  // Above the readable ceiling: refused before anything is sent, and the step does not advance.
  await dialog.getByRole('textbox', { name: /^Workspace lifetime/ }).fill('5');
  await expect(dialog.getByRole('alert')).toContainText('This instance grants at most 240 min (4 h).');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByLabel('Repository HTTPS URL')).toBeVisible();
  // Text that is not a whole number is refused, never read as an empty field meaning the default.
  await dialog.getByRole('textbox', { name: /^Workspace lifetime/ }).fill('2.5h');
  await expect(dialog.getByRole('alert')).toContainText('Enter whole minutes or hours');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByLabel('Repository HTTPS URL')).toBeVisible();
  await dialog.getByRole('textbox', { name: /^Workspace lifetime/ }).fill('3');
  await dialog.getByRole('textbox', { name: /^Idle timeout/ }).fill('30');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expectNoSeriousA11yViolations(page);

  // The typed lifetime and its unit survive a reload.
  await page.reload();
  await expect(dialog.getByRole('textbox', { name: /^Workspace lifetime/ })).toHaveValue('3');
  await expect(dialog.getByLabel('Workspace lifetime unit')).toHaveValue('hours');
  await expect(dialog.getByLabel('Idle timeout unit')).toHaveValue('minutes');

  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog).toContainText('180 min (3 h)');
  await expect(reviewed(dialog, 'Idle timeout')).toHaveText('30 min');
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();

  // Clearing the lifetime is a changed intent: a new key, and no lifetime fields at all.
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('textbox', { name: /^Workspace lifetime/ }).fill('');
  await dialog.getByRole('textbox', { name: /^Idle timeout/ }).fill('');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(reviewed(dialog, 'Lifetime')).toHaveText('Instance default (15 min)');
  await expect(reviewed(dialog, 'Idle timeout')).toHaveText('Instance default (5 min)');
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WORKSPACE_ID}$`));

  const launches = writesTo(writes, 'POST', '/workspaces').map((entry) => entry.body as Record<string, unknown>);
  expect(launches).toHaveLength(2);
  expect(launches[0]).toMatchObject({ repositoryUrl: REPO, ttlSeconds: 10_800, idleTtlSeconds: 1_800 });
  expect(launches[1]).not.toHaveProperty('ttlSeconds');
  expect(launches[1]).not.toHaveProperty('idleTtlSeconds');
  expect(launches[1]!.idempotencyKey).not.toBe(launches[0]!.idempotencyKey);
  expect(writes.every((entry) => entry.csrf)).toBe(true);
});

test('open workspace: a short lifetime bounds the default idle timeout, and a capped grant is reported', async ({ page }) => {
  // The ceiling the wizard read allows 10 h; the runner, which decides, grants less (its ceiling
  // changed after the read), and the launch toast says so.
  const ceiling = lifecycle();
  ceiling.settings.maxWallTtlSeconds = { value: 86_400, source: 'environment', runnerValue: 86_400, min: 60, max: 86_400 };
  const writes = await stubBff(page, {
    reads: { ...WIZARD_READS, '/settings': answer(200, settingsBody({ workspaceLifecycle: ceiling })) },
    writes: { 'POST /workspaces': answer(200, { data: {
      workspaceId: WORKSPACE_ID, status: 'ACTIVE', version: 1, lifetime: { requestedSeconds: 36_000, grantedSeconds: 14_400, capped: true }
    } }) }
  });
  await page.goto('/dashboard/workspaces');
  await openWizard(page);
  const dialog = page.getByRole('dialog', { name: 'Open new workspace' });
  await dialog.getByLabel('Repository HTTPS URL').fill(REPO);
  // The runner grants min(default idle, lifetime): a 2 min lifetime never idles for the 5 min default.
  await dialog.getByRole('textbox', { name: /^Workspace lifetime/ }).fill('2');
  await dialog.getByLabel('Workspace lifetime unit').selectOption('minutes');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(reviewed(dialog, 'Lifetime')).toHaveText('2 min');
  await expect(reviewed(dialog, 'Idle timeout')).toHaveText('Instance default (2 min)');

  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await dialog.getByRole('textbox', { name: /^Workspace lifetime/ }).fill('10');
  await dialog.getByLabel('Workspace lifetime unit').selectOption('hours');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WORKSPACE_ID}$`));
  await expect(toastTitled(page, 'Workspace opened. The runner capped the lifetime at 240 min (4 h), the instance ceiling.')).toBeVisible();
  expect(writesTo(writes, 'POST', '/workspaces').map((entry) => entry.body)).toEqual([expect.objectContaining({ ttlSeconds: 36_000 })]);
  expect(writes.every((entry) => entry.csrf)).toBe(true);
});

test('open workspace: a stale skill-set generation re-reads the sets and launches with the new one under a new key', async ({ page }) => {
  let setReads = 0;
  const setsAt = (generation: number) => ({ data: { sets: [{ id: SET, name: 'Core engineering', description: 'Lint and test skills.', generation }] } });
  const writes = await stubBff(page, {
    reads: { ...WIZARD_READS, '/skill-sets': (route) => answer(200, setsAt(++setReads > 1 ? 4 : 3))(route) },
    writes: {
      'POST /skill-sets/preview': answer(200, { data: { resolved: [{ name: 'lint' }], excluded: [], conflicts: [] } }),
      'POST /workspaces': [answer(409, { error: 'STALE_GENERATION', message: 'The skill set changed.' }), answer(200, { data: { workspaceId: WORKSPACE_ID } })]
    }
  });
  await page.goto('/dashboard/workspaces');
  await openWizard(page);
  const dialog = page.getByRole('dialog', { name: 'Open new workspace' });
  await dialog.getByLabel('Repository HTTPS URL').fill(REPO);
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByLabel('Core engineering').check();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect.poll(() => setReads).toBeGreaterThan(1);
  await expect.poll(() => writesTo(writes, 'POST', '/skill-sets/preview').at(-1)?.body).toEqual({ skillSets: [{ skillSetId: SET, expectedGeneration: 4 }], skillOverrides: {} });
  await expect(dialog.getByRole('button', { name: 'Launch workspace' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Launch workspace' }).click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${WORKSPACE_ID}$`));
  const launches = writesTo(writes, 'POST', '/workspaces').map((entry) => entry.body as { skillSets: unknown; idempotencyKey: string });
  expect(launches.map((launch) => launch.skillSets)).toEqual([[{ skillSetId: SET, expectedGeneration: 3 }], [{ skillSetId: SET, expectedGeneration: 4 }]]);
  expect(launches[1]!.idempotencyKey).not.toBe(launches[0]!.idempotencyKey);
});

test('artifacts: create a retained snapshot and delete one, each fenced by its generation', async ({ page }) => {
  const writes = await stubBff(page, {
    reads: { '/artifacts': answer(200, { data: { artifacts: [ARTIFACT] } }) },
    writes: { 'POST /artifacts': answer(200, { data: { ...ARTIFACT, artifactId: 'art_page_02' } }) }
  });
  await page.goto('/dashboard/artifacts');
  await expectPage(page, 'artifacts');
  await expect(page.getByRole('link', { name: 'Download report.json' })).toHaveAttribute('href', '/dashboard/api/v1/artifacts/art_page_01/download');
  await expectNoSeriousA11yViolations(page);

  await page.getByTestId('primary-action').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Workspace ID').fill(WORKSPACE_ID);
  await dialog.getByLabel('Workspace path').fill('dist/report.json');
  await dialog.getByLabel('Logical name').fill('report.json');
  await dialog.getByLabel('Retention in seconds').fill('30');
  await dialog.getByRole('button', { name: 'Create retained snapshot' }).click();
  await expect(dialog).toContainText('Use 60 to 2592000 seconds');
  await dialog.getByLabel('Retention in seconds').fill('3600');
  await dialog.getByRole('button', { name: 'Create retained snapshot' }).click();
  await expect(toastTitled(page, 'Retained artifact snapshot created.')).toBeVisible();
  expect(writesTo(writes, 'POST', '/artifacts').map((entry) => entry.body)).toEqual([
    { workspaceId: WORKSPACE_ID, path: 'dist/report.json', logicalName: 'report.json', retentionSeconds: 3600, expectedGeneration: 0 }
  ]);

  await page.getByRole('button', { name: 'Delete report.json' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('art_page_01');
  await confirm.getByRole('button', { name: 'Delete artifact' }).click();
  await expect(toastTitled(page, 'Artifact deleted.')).toBeVisible();
  expect(writesTo(writes, 'DELETE', '/artifacts/art_page_01').map((entry) => entry.body)).toEqual([{ expectedGeneration: 4 }]);
  expect(writes.every((entry) => entry.csrf)).toBe(true);
});

test('artifacts: restore into an active workspace refuses an existing file until replacing is confirmed', async ({ page }) => {
  const restorePath = '/artifacts/art_page_01/restore';
  const writes = await stubBff(page, {
    reads: { '/artifacts': answer(200, { data: { artifacts: [ARTIFACT] } }), '/workspaces': answer(200, workspacesList) },
    writes: {
      [`POST ${restorePath}`]: [
        answer(409, { error: 'conflict', message: 'destination file already exists' }),
        answer(200, { data: { artifactId: ARTIFACT.artifactId, workspaceId: WORKSPACE_ID, path: 'report.json', sizeBytes: 512, sha256: ARTIFACT.sha256 } })
      ]
    }
  });
  await page.goto('/dashboard/artifacts');
  await expectPage(page, 'artifacts');
  await page.getByRole('button', { name: 'Restore report.json' }).click();
  const dialog = page.getByRole('dialog', { name: 'Restore to workspace' });
  const target = dialog.getByLabel('Target workspace');
  await expect(target).toHaveValue(WORKSPACE_ID);
  // A closed workspace cannot take a restore, so it is not offered.
  await expect(target.locator('option')).toHaveCount(3);
  await expect(dialog.getByLabel('Destination path')).toHaveValue('report.json');
  await expectNoSeriousA11yViolations(page);

  await dialog.getByRole('button', { name: 'Restore to workspace' }).click();
  await expect(dialog.getByTestId('restore-conflict')).toContainText('destination file already exists');
  await dialog.getByLabel('Replace an existing file at this path').check();
  await dialog.getByRole('button', { name: 'Restore and replace file' }).click();
  await expect(toastTitled(page, 'Artifact restored to the workspace.')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(writesTo(writes, 'POST', restorePath).map((entry) => entry.body)).toEqual([
    { workspaceId: WORKSPACE_ID, path: 'report.json', overwrite: false, expectedSha256: ARTIFACT.sha256 },
    { workspaceId: WORKSPACE_ID, path: 'report.json', overwrite: true, expectedSha256: ARTIFACT.sha256 }
  ]);
  expect(writes.every((entry) => entry.csrf)).toBe(true);
});


test('packages: roll back and uninstall confirm with the classic copy and are fenced by the binding generation', async ({ page }) => {
  const writes = await stubBff(page, { reads: { '/packages': answer(200, PACKAGES) } });
  await page.goto('/dashboard/packages');
  await expectPage(page, 'packages');
  await expect(page.getByRole('table', { name: 'History of tsx' })).toContainText('Current');
  await expectNoSeriousA11yViolations(page);

  await page.getByRole('button', { name: 'Roll back to 4.0.0' }).click();
  let confirm = page.getByRole('alertdialog', { name: 'Roll back tsx from 4.1.0 to 4.0.0?' });
  await expect(confirm).toContainText('expected generation 5');
  await confirm.getByRole('button', { name: 'Roll back' }).click();
  await expect(toastTitled(page, 'tsx rolled back to 4.0.0.')).toBeVisible();
  expect(writesTo(writes, 'POST', '/packages/rollback').map((entry) => entry.body)).toEqual([{ bindingId: 'pkb_tsx_01', releaseId: 'pkr_tsx_1', expectedGeneration: 5 }]);

  await page.getByRole('button', { name: 'Uninstall tsx' }).click();
  confirm = page.getByRole('alertdialog', { name: 'Uninstall tsx?' });
  await confirm.getByRole('button', { name: 'Uninstall' }).click();
  await expect(toastTitled(page, 'tsx uninstalled.')).toBeVisible();
  expect(writesTo(writes, 'POST', '/packages/remove').map((entry) => entry.body)).toEqual([{ bindingId: 'pkb_tsx_01', expectedGeneration: 5 }]);
  expect(writes.every((entry) => entry.csrf)).toBe(true);
});

test('artifacts and packages: a refused delete, rollback or uninstall says so in a toast', async ({ page }) => {
  await stubBff(page, {
    reads: { '/artifacts': answer(200, { data: { artifacts: [ARTIFACT] } }), '/packages': answer(200, PACKAGES) },
    writes: {
      'DELETE /artifacts/art_page_01': answer(409, { error: 'STALE_GENERATION', message: 'The artifact changed.' }),
      'POST /packages/rollback': answer(503, { error: 'RUNNER_UNAVAILABLE', message: 'Try again.' }),
      'POST /packages/remove': answer(409, { error: 'STALE_GENERATION', message: 'The package changed.' })
    }
  });
  await page.goto('/dashboard/artifacts');
  await page.getByRole('button', { name: 'Delete report.json' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete artifact' }).click();
  await expect(toastTitled(page, 'The artifact was not deleted')).toBeVisible();
  await expect(toastTitled(page, 'Artifact deleted.')).toHaveCount(0);

  await page.goto('/dashboard/packages');
  await page.getByRole('button', { name: 'Roll back to 4.0.0' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Roll back' }).click();
  await expect(toastTitled(page, 'The package change was not applied')).toBeVisible();
  await page.getByRole('button', { name: 'Uninstall tsx' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Uninstall' }).click();
  await expect(toastTitled(page, 'The package change was not applied')).toHaveCount(2);
  await expect(toastTitled(page, 'tsx uninstalled.')).toHaveCount(0);
});

test('packages: a disabled instance says so and offers no change', async ({ page }) => {
  await stubBff(page, { reads: { '/packages': answer(200, { data: { enabled: false } }) } });
  await page.goto('/dashboard/packages');
  await expect(page.getByText('Managed packages are off', { exact: false }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Uninstall|Roll back/ })).toHaveCount(0);
});
