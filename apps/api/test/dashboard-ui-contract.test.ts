import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORBIDDEN_SECRET_NAMES, FORBIDDEN_SECRET_PREFIXES, validateSecretName } from '@cloud-harness/contracts';
import {
  FORBIDDEN_CLIENT_NAMES,
  FORBIDDEN_CLIENT_PREFIXES,
  validateSecretClient
} from '../dashboard/dashboard.js';

import { renderSettings, renderSkillsSkeleton, renderTypesafeSettings, renderWorkspaceLifecycleSettings } from '../dashboard/dashboard-render.js';
import { DASHBOARD_PAGES } from '../dashboard/dashboard-pages.js';
import { renderSkillRevisions, renderSkillsLibraryRows } from '../dashboard/dashboard-render.js';
import { planIsActionable, renderApprovals, renderPackages, shortDigest } from '../dashboard/dashboard-render.js';

describe('skills version surfacing', () => {
  const skill = (overrides = {}) => ({
    id: 'sk_test', slug: 'example', displayName: 'Example', provider: 'custom',
    kind: 'owner', state: 'enabled', version: null, ...overrides
  });

  it('pins a Version column in the library table', () => {
    expect(renderSkillsSkeleton()).toContain('<th scope="col">Version</th>');
  });

  it('shows a declared version and an explicit empty state when none is declared', () => {
    expect(renderSkillsLibraryRows([skill({ version: '1.2.3' })])).toContain('1.2.3');
    // A skill that declares nothing must render an empty state, not a blank cell.
    expect(renderSkillsLibraryRows([skill({ version: null })])).toContain('—');
    // The empty table still spans every column, including the new one.
    expect(renderSkillsLibraryRows([])).toContain('colspan="6"');
  });

  it('shows each revision version with an empty state', () => {
    const list = renderSkillRevisions([
      { id: 'skrev_one', origin: 'edit', createdAt: 0, version: '2.0.0' },
      { id: 'skrev_two', origin: 'import', createdAt: 0, version: null }
    ], 'skrev_one');
    expect(list).toContain('2.0.0');
    expect(list).toContain('—');
  });
});

describe('skills archive upload control', () => {
  const skeleton = renderSkillsSkeleton();
  const uploadScript = `${asset('dashboard.js')}\n${asset('dashboard-render.js')}`;

  it('reaches the upload through a dialog rather than a permanent form under the list', () => {
    expect(skeleton).toContain('<dialog id="skill-upload-dialog"');
    expect(skeleton).toContain('id="skill-upload-file"');
    expect(skeleton).toContain('type="file"');
    // Same depth as the editor dialog: a direct child of the section, because a dialog inside a hidden
    // tab panel would not render.
    expect(containerDepth(skeleton, 'skills-section', 'skill-upload-dialog')).toBe(0);
  });

  it('states the caps before an upload rather than after a rejection', () => {
    expect(squish(skeleton)).toContain('Up to 200 skills, 8 MB per upload.');
  });

  it('posts the archive as bytes to the upload route', () => {
    expect(uploadScript).toContain("api('/skill-archives'");
    expect(uploadScript).toContain("'content-type': 'application/zip'");
    expect(uploadScript).toContain('const SKILL_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024;');
    expect(uploadScript).toContain('maxBytes: SKILL_ARCHIVE_MAX_BYTES');
    expect(uploadScript).toContain('chosen.size > maxBytes');
    expect(uploadScript).toContain('Archive must be 8 MiB or smaller.');
    // The bytes must not be wrapped in JSON, which is what every other write on this page uses.
    expect(uploadScript).toContain('body: buffer');
  });

  it('reports the outcome per entry so a conflict does not read as a failed upload', () => {
    expect(uploadScript).toContain('The rest were reported per entry.');
    expect(uploadScript).toContain('row.ok');
  });
});

const asset = (name: string) => readFileSync(new URL(`../dashboard/${name}`, import.meta.url), 'utf8');

// The stylesheet is authored as compact single-line rules, but a formatter may
// reflow them. Normalizing whitespace keeps the structural assertions below
// about the declarations themselves rather than about their layout, so a reflow
// cannot silently drop the contract.
const squish = (value: string) => value.replace(/\s+/g, ' ').trim();

// Tag names that never open a container, so the depth walk below must not push them.
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/**
 * How many containers are still open at `id` inside `ownerId`, so a test can assert nesting rather than
 * mere source order. A direct child of the owner is 0; anything inside a wrapper is 1 or more.
 */
function containerDepth(markup: string, ownerId: string, id: string): number {
  const owner = markup.indexOf(`id="${ownerId}"`);
  const target = markup.indexOf(`id="${id}"`);
  if (owner < 0 || target < 0 || target < owner) return -1;
  const open: string[] = [];
  for (const match of markup.slice(owner, target).matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, rawName, , selfClose] = match;
    const name = rawName.toLowerCase();
    if (VOID_TAGS.has(name)) continue;
    if (closing) open.pop();
    else if (!selfClose) open.push(name);
  }
  return open.length;
}

describe('dashboard static UI contract', () => {
  const html = asset('index.html');
  const css = asset('dashboard.css');
  const script = `${asset('dashboard.js')}\n${asset('dashboard-api.js')}\n${asset('dashboard-render.js')}\n${asset('dashboard-pages.js')}\n${asset('dashboard-models.js')}\n${asset('dashboard-policies.js')}`;
  const squishedCss = squish(css);

  it('provides native landmarks, focus entry, live status, and destructive confirmation', () => {
    expect(html).toContain('href="#main"');
    expect(html).toContain('<aside id="product-nav"');
    expect(html).toContain('<main id="main" tabindex="-1">');
    expect(html).toContain('role="search"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('<dialog id="confirm-dialog"');
    expect(html).toContain('<dialog id="file-conflict-dialog"');
    for (const recovery of ['Review latest', 'Copy my changes', 'Cancel']) expect(html).toContain(recovery);
    expect(html).not.toContain('<form method="dialog"');
    expect((html.match(/<h1/g) ?? [])).toHaveLength(1);
  });

  it('marks state changes with bounded motion that reduced-motion collapses', () => {
    for (const selector of [
      '.content-just-updated', '.status-message[data-save-state="saved"]', '.lease-soon', '.lease-expired',
      '.chart-bar:focus-visible', '.task-node:focus-visible', '.nav-badge', '#detail'
    ]) expect(css, selector).toContain(selector);

    // The only infinite animation is the loading skeleton; everything else is a
    // state change, and the reduced-motion block collapses all of it by selector `*`.
    const infinite = css.split('\n').filter((line) => line.includes('infinite'));
    expect(infinite).toHaveLength(1);
    expect(infinite[0]).toContain('.skeleton');
    expect(css).toContain('animation-iteration-count: 1 !important');
    expect(css).toContain('transition-duration: .01ms !important');
    // Durations come from the motion tokens rather than ad-hoc numbers.
    expect(css).toContain('var(--motion-fast)');
    expect(css).toContain('var(--motion-state)');
    expect(css).not.toContain('gradient(');
  });

  it('exposes the save state and the mutation cue in the client', () => {
    expect(script).toContain("status.dataset.saveState = 'saved'");
    expect(script).toContain("status.dataset.saveState = 'saving'");
    expect(script).toContain('content-just-updated');
    expect(script).toContain('flashUpdated');
  });

  it('uses tokenized responsive styling with reduced-motion and narrow-screen rules', () => {
    for (const token of ['--canvas:', '--surface:', '--ink:', '--accent:', '--space-4:', '--motion-state:', '--info:', '--hud-cyan:', '--void:', '--panel:']) expect(css).toContain(token);
    expect(css).toContain('@media (max-width: 47.9375rem)');
    expect(css).toContain('@media (prefers-color-scheme: light)');
    expect(css).toContain(':root[data-theme="light"]');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('min-height: 2.75rem');
    expect(squishedCss).toContain(squish('.drawer-close { display: block; margin-inline-start: auto; margin-block-end: var(--space-4); }'));
    expect(css).not.toContain('.drawer-close { float:');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toContain('gradient(');
  });

  it('keeps the dashboard free of external assets and inline styles', () => {
    // The dashboard document is served with a strict CSP (`style-src 'self'`, no
    // 'unsafe-inline'), so a web font, an external stylesheet, or a markup
    // `style=` attribute would either be blocked at runtime or silently widen the
    // policy. Nothing asserted this before.
    expect(css).not.toMatch(/@font-face|@import|url\(/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/<link[^>]+href="https?:/i);
    expect(script).not.toMatch(/setAttribute\('style'|setAttribute\("style"/);
    // The artifact download is served under the /dashboard mount, so a bare
    // /api/v1 href would 404. Pin both directions.
    expect(script).toContain('/dashboard/api/v1/artifacts/');
    expect(script).not.toContain('href="/api/v1/artifacts/');
    // Three CSSOM inline-style mutations remain, all in the knowledge-graph zoom
    // (svg.style.transform). CSSOM inline-style handling under CSP is
    // browser-dependent, so they are pinned by identity rather than asserted
    // away: any new inline-style site fails this count, and the zoom control is
    // called out for a browser check in the PR.
    expect([...script.matchAll(/\.style\.[A-Za-z]+/g)].map((m) => m[0])).toEqual(['.style.transform', '.style.transform', '.style.transform']);
  });

  it('confines the terminal emulator to local assets and one audited CSSOM adapter', () => {
    // The emulator is served from this release's asset namespace: no CDN, no font, no remote stylesheet.
    const terminal = asset('dashboard-terminal.js');
    expect(terminal).not.toMatch(/https?:\/\//);
    expect([...terminal.matchAll(/import\('([^']+)'\)/g)].map((m) => m[1])).toEqual(['./xterm.mjs', './xterm-addon-fit.mjs']);
    expect([...terminal.matchAll(/new URL\('([^']+)', import\.meta\.url\)/g)].map((m) => m[1])).toEqual(['./xterm.css']);
    // xterm writes its theme into script-created <style> elements and true-colour cells through
    // setAttribute('style'); both are blocked by `style-src 'self'`. The adapter reroutes exactly those
    // script paths through CSSOM, so the only inline-style write in this file is that one cssText.
    expect([...terminal.matchAll(/\.style\.[A-Za-z]+/g)].map((m) => m[0])).toEqual(['.style.cssText']);
    expect(terminal).toContain('replaceSync');
    expect(terminal).toContain('adoptedStyleSheets');
    // The terminal never borrows a nonce to slip inline styles past the policy, and renders no style markup.
    expect(terminal).not.toMatch(/\.nonce\b|'nonce'/);
    expect(terminal).not.toMatch(/style=/);
  });

  it('keeps every spacing step on the marketing 4px rhythm', () => {
    const steps = [...css.matchAll(/--space-(\d+):\s*([\d.]+)rem;/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(steps.length).toBeGreaterThan(0);
    for (const [step, value] of steps) expect((value * 16) % 4, `--space-${step} is ${value * 16}px`).toBe(0);
    // The marketing scale is exactly this set; 20px is the trap it excludes.
    expect(steps.map(([step]) => step).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 6, 8]);
  });

  it('never removes a focus indicator without a replacement', () => {
    expect(css).not.toContain('outline: none');
    expect(css).not.toContain('outline: 0');
  });

  it('keeps the interactive target floor at 24px', () => {
    const start = css.indexOf('.checkbox-label input {');
    expect(start, 'the checkbox rule exists').toBeGreaterThan(-1);
    const rule = css.slice(start, css.indexOf('}', start));
    expect(rule).toContain('1.5rem');
    expect(rule).not.toContain('1.25rem');
  });

  it('backs files and runtime with bounded APIs and exposes no execution surface', () => {
    for (const operation of ['/files/content', '/files/move', '/files/directory', '/runtime', '/close']) expect(script).toContain(operation);
    for (const forbidden of ['exec_run', 'shell_open', 'deployments_run', 'runnerToken', 'cf-access-jwt-assertion', 'ownerId', 'containerName', 'workspacePath']) expect(script).not.toContain(forbidden);
    expect(script).toContain('This item changed after you opened it.');
    expect(script).toContain('No current tasks.');
    expect(script).toContain('No named sessions.');
  });

  it('renders the TypeSafe panel with only server-backed controls and a write-only key', () => {
    const credential = { id: 'icr_12345678901234567890', integration: 'typesafe', label: 'TypeSafe', status: 'ACTIVE', activeVersion: 2, generation: 3 };
    const panel = renderTypesafeSettings({ status: { configured: true, enabled: true, endpoint: 'https://typesafe.example/v1', model: 'jev-latest' }, credential });
    for (const selector of ['id="typesafe-panel"', 'id="typesafe-form"', 'id="typesafe-key"', 'id="typesafe-save"', 'id="typesafe-remove"', 'id="typesafe-status"']) expect(panel, selector).toContain(selector);

    // The key field never renders a stored value back, and nothing the server cannot persist is offered.
    expect(panel).toMatch(/id="typesafe-key"[^>]*type="password"/);
    expect(panel).not.toMatch(/id="typesafe-key"[^>]*\svalue=/);
    for (const unbacked of ['typesafe-model', 'gate-threshold', 'fit-threshold', 'max-egress-bytes', 'cache-ttl', 'typesafe-enabled', 'typesafe-test', 'typesafe-usage', 'Send suggestions', 'Test connection']) {
      expect(panel, unbacked).not.toContain(unbacked);
    }
    expect(panel).not.toMatch(/prompt/i);
    expect(panel).toContain('aria-live="polite"');
    // Rotation and removal carry the generation the runner checks.
    expect(panel).toContain('data-credential-id="icr_12345678901234567890" data-generation="3"');

    // The shipped client reads status and the credential list, and saves through create or rotate.
    for (const wiring of ["'/typesafe/status'", "'/integration-credentials'", '/integration-credentials/${encodeURIComponent(id)}/rotate', 'fetchTypesafeSettings()', 'bindTypesafeSettingsControls()']) expect(script, wiring).toContain(wiring);
    // Settings mounts the panel when its view is supplied.
    expect(renderSettings({ defaultNetworkProfile: { value: 'network-none', source: 'setting' } }, undefined, undefined, { status: { configured: false, enabled: true, endpoint: 'https://typesafe.example/v1', model: 'jev-latest' } })).toContain('id="typesafe-panel"');
  });

  it('renders every skills selector the UI contract names', () => {
    const skeleton = renderSkillsSkeleton();
    for (const selector of [
      'id="skills-section"',
      'id="skills-tab-library"', 'id="skills-tab-discover"', 'id="skills-tab-sets"', 'id="skills-tab-registry"',
      'id="skills-library-search"', 'id="skills-library-table"', 'id="skills-bulk-bar"',
      'id="skills-library-empty"', 'id="skills-library-empty-message"', 'id="skills-library-empty-action"',
      'id="skill-detail"', 'id="skill-detail-title"', 'id="skill-detail-slug"', 'id="skill-detail-close"',
      'id="skill-detail-instructions"', 'id="skill-detail-files"', 'id="skill-detail-revisions"', 'id="skill-detail-usage"',
      'id="skill-editor"', 'id="skill-editor-title"', 'id="skill-editor-save"', 'id="skill-editor-status"',
      'id="skill-revision-diff"',
      'id="skill-import-dialog"', 'id="skill-import-source"', 'id="skill-import-ref"', 'id="skill-import-scope"',
      'id="skill-import-review"', 'id="skill-import-job"', 'id="skill-import-retry"',
      'id="skill-set-builder"', 'id="skill-set-picker"', 'id="skill-set-members"', 'id="skill-set-save"', 'id="skill-set-status"',
      'id="skills-registry-table"', 'id="skills-registry-status"'
    ]) expect(skeleton, selector).toContain(selector);
    // The registry live region has to announce changes, or a cache-state update stays silent.
    expect(skeleton).toMatch(/id="skills-registry-status"[^>]*aria-live="polite"/);
  });

  it('keeps the skills layout decisions the previous markup got wrong', () => {
    const skeleton = renderSkillsSkeleton();
    const mobileBreakpoint = squishedCss.indexOf('@media (max-width: 47.9375rem)');
    expect(mobileBreakpoint, 'the mobile breakpoint exists').toBeGreaterThan(-1);

    // The card list is the library's mobile rendering of the same rows. It had no base rule while the
    // table was already hidden on a phone, so it rendered beside the table at every wider width and every
    // skill appeared twice. The base rule hides it and the mobile block is the only place it returns.
    expect(squishedCss).toContain(squish('#skills-library-cards { display: none; }'));
    expect(squishedCss.slice(mobileBreakpoint)).toContain(squish('#skills-library-cards { display: grid; }'));

    // The active tab is marked from the state the tab controller already maintains, so the strip needs no
    // second source of truth.
    expect(squishedCss).toContain(squish('.skills-tabs [role="tab"][aria-selected="true"]'));

    // The filter bar and the editor declare their own layout rather than inheriting the global form rule
    // that laid every label and control out as one wrapping, end-aligned row.
    expect(squishedCss).toContain(squish('.skills-toolbar { display: grid;'));
    expect(squishedCss).toContain(squish('.skills-editor { display: grid;'));

    // An author `display` rule beats the UA `[hidden]` rule, so each surface this page toggles from data or
    // from its tab controller needs an explicit guard, the same way `.command-surface[hidden]` does.
    expect(squishedCss).toContain(squish('#skills-library-table[hidden], #skills-library-cards[hidden], #skills-library-empty[hidden], #skill-detail[hidden], .skills-panel[hidden] { display: none; }'));

    // The detail panel names the skill it opened and offers the only way out, and the revision diff renders
    // inside it instead of in the Discover panel, which is hidden whenever the Library tab is open.
    expect(skeleton.indexOf('id="skill-revision-diff"')).toBeLessThan(skeleton.indexOf('id="skills-panel-discover"'));
    expect(skeleton.indexOf('id="skill-revision-diff"')).toBeGreaterThan(skeleton.indexOf('id="skills-panel-library"'));
  });

  it('opens the skill editor as a dialog that is a sibling of the tab panels', () => {
    const skeleton = renderSkillsSkeleton();

    // The dialog is named by the element the submit path switches between create and edit, and it carries
    // the shared close affordance the dismissal binder looks for.
    expect(skeleton).toMatch(/<dialog id="skill-editor-dialog"[^>]*aria-labelledby="skill-editor-title"/);
    expect(skeleton).toMatch(/id="skill-editor-description"/);
    expect(skeleton).toContain('data-dialog-close');

    // Nesting, not source order: a dialog inside a hidden `.skills-panel` never renders, and this dialog's
    // opener is the page-action button, which belongs to the page rather than to any one tab. The detail
    // drawer is measured as the control, and it is inside the library panel.
    expect(containerDepth(skeleton, 'skills-section', 'skill-editor-dialog')).toBe(0);
    expect(containerDepth(skeleton, 'skills-section', 'skill-detail')).toBeGreaterThan(0);

    // The form itself lives in the dialog rather than floating on the page.
    expect(skeleton.indexOf('id="skill-editor"')).toBeGreaterThan(skeleton.indexOf('id="skill-editor-dialog"'));
  });

  it('wires the skill editor to a page action and gives it one start path for both modes', () => {
    // Creating a skill is the page's primary action; `selectNavigation` runs first and empties the slot, so
    // no other page can inherit this button.
    expect(script).toContain("renderSecondaryAction({ id: 'open-skill-upload', label: 'Upload skills', dialogId: 'skill-upload-dialog' })");
    expect(script).toContain("renderPrimaryAction({ id: 'open-skill-editor', label: 'New skill', dialogId: 'skill-editor-dialog' })");
    expect(script).toContain("selectNavigation('skills')");
    // One opener fills the dialog for both modes, so create and edit cannot drift, and the slug and name
    // are fixed while editing because a revision carries the instructions only.
    expect(script).toContain('function openSkillEditor(skill)');
    expect(script).toContain("dialog.dataset.invokerId = skill ? 'skill-detail-edit' : 'open-skill-editor'");
    // A successful save closes the dialog and announces the outcome where the operator still is; a failure
    // keeps the dialog open with the draft intact.
    expect(script).toContain("document.querySelector('#skill-editor-dialog')?.close()");
    expect(script).toContain("const outcome = wasEditing ? 'Revision added.' : 'Skill created.';");
    expect(script).toContain('announce(drift ? `${outcome} ${drift}` : outcome)');
    expect(script).toContain('if (!result.ok) { if (status) status.textContent = result.message; return; }');
  });

  it('drives the import wizard from one path, including its retry, and states the job guidance', () => {
    // The wizard's submit and its retry are one start path, and the job line reports the guidance for the
    // state rather than the bare state token, so a failed import is actionable where the operator is
    // already looking. The control router does serve these routes
    // (`apps/api/src/dashboard-control-router.ts`), so the wizard is wired end to end.
    expect(script).toContain("document.querySelector('#skill-import-submit')?.addEventListener");
    expect(script).toContain("document.querySelector('#skill-import-retry')?.addEventListener");
    expect(script).toContain('jobBox.textContent = renderImportJobGuidance(job)');
    expect(script).toContain("api('/skill-imports'");
    // The bare state token is what the job line used to print, and it is not guidance.
    expect(script).not.toContain("String(job.state ?? 'queued')");
    // The cancel is fenced on the generation of the job line the operator is watching, never a constant,
    // so a cancel that raced the job's own transition is refused instead of landing unseen.
    expect(script).toContain("jobBox.setAttribute('data-job-generation', String(job.generation))");
    expect(script).toContain('body: JSON.stringify({ expectedGeneration: generation })');
    expect(script).not.toContain('JSON.stringify({ expectedGeneration: 1 })');
  });

  it('reduces the open workspace dialog to skill-set selection and drops the dead toolkit grid', () => {
    for (const selector of [
      'id="open-skill-sets-select"', 'id="open-skill-sets-chips"', 'id="open-skill-conflicts"',
      'id="open-workspace-preview"', 'id="skills-manage-link"'
    ]) expect(html, selector).toContain(selector);

    // The placeholder grid was never populated by any code path, so leaving it would show operators an
    // empty box that looks like a loading failure.
    expect(html).not.toContain('toolkits-selection-grid');
    expect(script).not.toContain('toolkits-selection-grid');
    expect(script).not.toContain('toolkits-grid');
  });

  it('exposes accessible metadata navigation and only existing dashboard BFF controls', () => {
    // Navigation is registry output (see dashboard-pages.test.ts for the parity and
    // group contracts), so this test asserts the destinations exist as pages rather
    // than as literals in the shell markup.
    for (const [id, route, label] of [
      ['overview', '/dashboard', 'Overview'], ['workspaces', '/dashboard/workspaces', 'Workspaces'],
      ['agents', '/dashboard/agents', 'Agents'],
      ['projects', '/dashboard/projects', 'Projects'], ['secrets', '/dashboard/secrets', 'Secrets'],
      ['models', '/dashboard/models', 'Models & Budgets'], ['artifacts', '/dashboard/artifacts', 'Artifacts'],
      ['audit', '/dashboard/audit', 'Audit'], ['api-keys', '/dashboard/api-keys', 'API Access'],
      ['integrations', '/dashboard/integrations', 'Integrations'],
      ['mcp-servers', '/dashboard/mcp-servers', 'MCP Servers'],
      ['skills', '/dashboard/skills', 'Skills'],
      ['profile', '/dashboard/profile', 'Profile']
    ]) {
      const page = DASHBOARD_PAGES.find((candidate) => candidate.id === id);
      expect(page, id).toBeDefined();
      expect(page?.route, id).toBe(route);
      expect(page?.label, id).toBe(label);
    }
    // GitHub lives on the Integrations page; MCP Servers owns its own rail entry.
    expect(DASHBOARD_PAGES.some((page) => page.route === '/dashboard/github')).toBe(false);
    expect(DASHBOARD_PAGES.find((page) => page.id === 'mcp-servers')?.nav).toBe(true);
    for (const endpoint of [
      "api('/projects')", "api('/secrets')", "api('/artifacts',", '`/audit?limit=50', "api('/github')", "api('/profile')",
      "'/github/setup'", "'/github/authorize'", "'/github/complete'", "'/github/reconcile'", "'/github/disconnect'", "'/github/user/disconnect'", "purpose: 'user'", '`/environments/${'
    ]) expect(script).toContain(endpoint);
    expect(script).toContain('expectedGeneration');
    expect(script).toContain('retentionSeconds');
    expect(script).toContain('Write-only');
    for (const forbidden of ['sessionStorage', 'document.cookie', 'secret.value', 'secretValue', 'privateKey', 'accessToken']) expect(script).not.toContain(forbidden);
  });

  it('exposes the settings page through the registry, the loader dispatch, and the palette', () => {
    const settings = DASHBOARD_PAGES.find((page) => page.id === 'settings');
    expect(settings?.route).toBe('/dashboard/settings');
    expect(settings?.nav).toBe(true);
    expect(settings?.palette).toBe(true);
    expect(script).toContain('loadSettings()');
    expect(script).toContain('settings: loadSettings');
    expect(script).toContain('palettePageCommands()');
    for (const contract of ["api('/settings')", "api('/settings/network-check'", 'id="settings-network-profile"', 'id="settings-status"']) expect(script).toContain(contract);
    for (const contract of [
      "api('/settings/oauth')", "api('/settings/oauth', { method: 'POST'", 'id="settings-oauth-persistent"', 'id="settings-oauth-grant"',
      'id="settings-oauth-token-minutes"', 'id="settings-oauth-status"', 'expectedRevision: view.revision'
    ]) expect(script).toContain(contract);
  });

  it('renders the workspace limits and lifecycle panel from the runner view and wires its save, reset, and conflict paths', () => {
    const setting = (value: number, source: string, runnerValue: number, min: number, max: number) => ({ value, source, runnerValue, min, max });
    const view = {
      revision: 7, updatedAt: '2026-10-15T00:00:00.000Z', reaperIntervalSeconds: 60,
      settings: {
        maxActiveWorkspacesPerOwner: setting(5, 'setting', 3, 1, 64),
        idleTtlSeconds: setting(300, 'environment', 300, 60, 43_200),
        wallTtlSeconds: setting(900, 'default', 900, 60, 86_400),
        maxWallTtlSeconds: setting(14_400, 'setting', 900, 60, 86_400),
        recoverableGraceSeconds: setting(3_600, 'default', 3_600, 0, 86_400)
      },
      usage: { counted: 2, limit: 5, recoverable: 1, autoCloseDeferred: 4 },
      executorCeilings: { memoryBytes: 1_073_741_824, cpus: 1, pids: 256 }
    };
    const page = renderSettings({ defaultNetworkProfile: { value: 'network-none', source: 'setting' }, workspaceLifecycle: view });
    // The network panel is unchanged and the lifecycle panel follows it.
    expect(page.indexOf('id="settings-network-heading"')).toBeGreaterThan(-1);
    expect(page.indexOf('id="settings-lifecycle-panel"')).toBeGreaterThan(page.indexOf('id="settings-status"'));

    const panel = renderWorkspaceLifecycleSettings(view);
    for (const selector of [
      'aria-labelledby="settings-lifecycle-heading"', 'id="settings-lifecycle-form"', 'id="settings-lifecycle-max-active"', 'id="settings-lifecycle-idle"',
      'id="settings-lifecycle-wall"', 'id="settings-lifecycle-max-wall"', 'id="settings-lifecycle-grace"', 'id="settings-lifecycle-ack"', 'id="save-settings-lifecycle"',
      'id="reset-settings-lifecycle"', 'id="settings-lifecycle-status"'
    ]) expect(panel, selector).toContain(selector);
    expect(panel).toMatch(/id="settings-lifecycle-status" class="status-message" aria-live="polite"/);
    // Fields edit whole minutes inside the contract bounds and carry their provenance and error slots.
    expect(panel).toMatch(/id="settings-lifecycle-max-active"[^>]*min="1" max="64" value="5"/);
    expect(panel).toMatch(/id="settings-lifecycle-idle"[^>]*step="1" min="1" max="720" value="5"/);
    expect(panel).toMatch(/id="settings-lifecycle-wall"[^>]*min="1" max="1440" value="15"/);
    expect(panel).toMatch(/id="settings-lifecycle-max-wall"[^>]*min="1" max="1440" value="240"/);
    // The fields render in display order, the ceiling directly after the default lifetime it may not undercut.
    const order = ['max-active', 'idle', 'wall', 'max-wall', 'grace'].map((id) => panel.indexOf(`id="settings-lifecycle-${id}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const label of ['Default workspace lifetime (minutes)', 'Maximum requestable lifetime (minutes)']) expect(panel, label).toContain(label);
    expect(panel).not.toContain('Maximum workspace lifetime');
    expect(panel).toMatch(/id="settings-lifecycle-grace"[^>]*min="0" max="1440" value="60"/);
    expect(panel).toMatch(/id="settings-lifecycle-idle"[^>]*aria-describedby="settings-lifecycle-idle-meta settings-lifecycle-idle-error"/);
    expect(panel).toContain('Source: Dashboard override · Runner value: 3');
    expect(panel).toContain('Source: Runner environment · Runner value: 5 min');
    expect(panel).toContain('Source: Built-in default · Runner value: 15 min');
    expect(panel).toContain('2 / 5');
    expect(panel).toContain('4 of your workspaces');
    // Resource ceilings, timeline, retention, and the non-retroactive disclosure are stated, not implied.
    for (const text of ['1 GiB memory, 1 CPU, 256 pids', 'ceilings, not reservations', 'never closes an existing workspace', 'ACTIVE', 'EXPIRED_RECOVERABLE', 'CLOSED',
      'up to 1 min', 'workspace_close', 'workspace_lease_renew', 'do not keep a workspace alive', 'only to newly opened workspaces', 'MCP OAuth session lifetime', 'agent task TTLs', 'earlier of',
      'requests none', 'ttlSeconds</span> up to this ceiling', 'cannot be below the default lifetime (now 15 min)', 'up to 240 min (4 h)']) {
      expect(panel, text).toContain(text);
    }
    // The grace-0 acknowledgement stays hidden until grace is 0, and shows when the stored grace is already 0.
    expect(panel).toMatch(/id="settings-lifecycle-ack-block" class="lifecycle-ack" hidden/);
    expect(renderWorkspaceLifecycleSettings({ ...view, settings: { ...view.settings, recoverableGraceSeconds: setting(0, 'setting', 3_600, 0, 86_400) } }))
      .toMatch(/id="settings-lifecycle-ack-block" class="lifecycle-ack">/);
    // An older runner without the view, or a malformed view, renders no panel and leaves the page intact.
    expect(renderSettings({ defaultNetworkProfile: { value: 'network-none', source: 'setting' } })).not.toContain('settings-lifecycle');
    expect(renderWorkspaceLifecycleSettings({ revision: 1, settings: { idleTtlSeconds: setting(300, 'default', 300, 60, 43_200) } })).toBe('');
    expect(renderWorkspaceLifecycleSettings(undefined)).toBe('');
    // Runner-supplied text is escaped.
    expect(renderWorkspaceLifecycleSettings({ ...view, executorCeilings: { memoryBytes: 1, cpus: '<b>', pids: 1 } })).not.toContain('<b>');

    // The shipped client saves through the BFF with the loaded revision and reloads on a conflict.
    for (const wiring of [
      'bindLifecycleSettingsControls()', 'workspaceLifecycleUpdateInput(view, values(), acknowledge.checked)', 'workspaceLifecycleResetInput(view)',
      "requestBody({ workspaceLifecycle })", 'error?.status === 409', 'reloadLifecycleSettings(', "api('/settings')", "setAttribute('aria-invalid', 'true')"
    ]) expect(script, wiring).toContain(wiring);
  });

  it('offers only the contract network profiles and drops the retired networkMode markup', () => {
    expect(html).toContain('<label for="open-network-profile">Network profile (optional)</label>');
    expect(html).toContain('<select id="open-network-profile" name="networkProfile">');
    expect(html).toContain('<option value="dependency-access" selected>');
    expect(html).toContain('<option value="network-none">');
    expect(html).not.toContain('networkMode');
    expect(html).not.toContain('open-network-mode');
    // The retired field must not survive anywhere the browser can send or render it.
    expect(asset('dashboard-render.js')).not.toContain('networkMode');
    expect(asset('dashboard-render.js')).toContain('networkLabel(workspace.networkProfile)');
  });

  it('keeps the server version in the persistent sidebar rail', () => {
    expect(html).toContain('class="sidebar-version"');
    // The version foot opens the Changelog, and the loader keeps the envelope's truncation flag.
    expect(html).toContain('<a class="sidebar-version" href="/dashboard/changelog"');
    expect(readFileSync(new URL('../dashboard/dashboard.js', import.meta.url), 'utf8')).toContain("renderChangelog({ ...result.data, truncated: result.truncated === true })");
    expect(html).toContain('__CH_VERSION__');
    expect(html).toContain('<span class="sr-only">Server version </span>');
    expect(css).toContain('.sidebar-version');
    expect(css).toContain('.app-shell.nav-collapsed .sidebar-version');
  });

  it('renders page section tabs above the content so they stay reachable at every width', () => {
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    expect(main).toContain('<nav id="context-nav" aria-label="Page sections"></nav>');
    expect(main.indexOf('id="context-nav"')).toBeLessThan(main.indexOf('id="content"'));
    const sidebar = html.slice(html.indexOf('class="sidebar"'), html.indexOf('<main'));
    expect(sidebar).not.toContain('context-nav');
    expect(css).toContain('#context-nav:empty { display: none; }');
  });

  it('exposes a bounded keyboard command palette without a second search landmark', () => {
    expect(html).toContain('<dialog id="command-palette"');
    expect(html).toContain('id="palette-input"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="palette-results"');
    expect(html).toContain('aria-autocomplete="list"');
    expect(html).toContain('id="palette-results"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('id="palette-status"');
    expect(html).toContain('id="open-palette"');
    expect(html).toContain('aria-keyshortcuts="Meta+K Control+K"');
    expect(html).toContain('class="palette-note"');
    // The workspaces toolbar already owns the page's single search landmark.
    expect((html.match(/role="search"/g) ?? [])).toHaveLength(1);
    const paletteStart = html.indexOf('<dialog id="command-palette"');
    const palette = html.slice(paletteStart, html.indexOf('</dialog>', paletteStart));
    expect(palette).not.toContain('<form');
    expect(palette).toContain('Results cover the first page');
    expect(script).toContain('isPaletteHotkey');
    expect(script).toContain('buildPaletteIndex');
    expect(script).toContain('rankPaletteMatches');
  });

  it('keeps API keys transient while exposing create, list, and generation-fenced revoke controls', () => {
    for (const text of [
      'id="api-key-reveal-dialog"', 'This is the only time the complete key will be shown',
      'full MCP access', 'arbitrary command execution', 'I have saved it'
    ]) expect(html).toContain(text);
    for (const contract of [
      "api('/api-keys')", "api('/api-keys', { method: 'POST'", '`/api-keys/${',
      "method: 'DELETE'", 'expiresInDays', 'expectedGeneration', 'apiKeyReveal.clear()'
    ]) expect(script).toContain(contract);
    // No client-side tracking, and no persistence of a transient key. The word
    // "analytics" itself is allowed: the Analytics section is a dashboard surface, not a
    // tracking call, so the guard checks the call shapes instead of the word.
    for (const forbidden of ['localStorage', 'sessionStorage', 'document.cookie', 'console.', 'sendBeacon(', 'gtag(', 'posthog', 'plausible(', 'mixpanel']) expect(script).not.toContain(forbidden);
    expect(html).not.toContain('value="chm_key_');
  });

  it('keeps the navigation rail fixed and internally scrollable with a global footer', () => {
    expect(squishedCss).toContain(squish('.sidebar { position: sticky; inset-block-start: 3.5rem; height: calc(100dvh - 3.5rem); overflow: hidden;'));
    expect(squishedCss).toContain(squish('.sidebar nav { display: grid; gap: var(--space-1); align-content: start; flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }'));
    expect(css).toContain('.site-footer');
    expect(css).toContain('.profile-chip:hover');
    // An author display rule beats the UA [hidden] rule, so the shell's hiding of
    // the workspaces toolbar and conditional form rows needs an explicit rule.
    expect(squishedCss).toContain(squish('.command-surface[hidden], .form-row[hidden] { display: none; }'));
    expect(html).toContain('<footer class="site-footer">');
    expect(html).toContain('Made with ❤️ by <a href="https://agentkit.best"');
    expect(html).toContain('>AgentKit</a>');
  });

  it('routes the header identity to the profile page and keeps sign out as an icon control', () => {
    expect(html).toContain('<a class="profile-chip" id="profile-chip" href="/dashboard/profile" aria-label="Open profile">');
    expect(html).toContain('<a class="icon-btn signout" id="signout" href="/cdn-cgi/access/logout" aria-label="Sign out" title="Sign out">');
    expect(html).not.toContain('>Sign out</a>');
    expect(html).toContain('id="profile-name"');
    expect(script).toContain('profileDisplayName');
    expect(script).toContain('dismissOnBackdrop');
  });

  it('lets an operator edit the display name from the profile page', () => {
    expect(script).toContain('id="profile-name-form"');
    expect(script).toContain('profileDisplayName(data)');
    expect(script).toContain("method: 'PUT', body: requestBody({ displayName: value })");
  });

  it('provides a top header with profile, theme control, sign out, an icon collapse, and server status', () => {
    expect(html).toContain('<header class="topbar">');
    expect(html).toContain('href="/cdn-cgi/access/logout"');
    for (const theme of ['data-theme-value="system"', 'data-theme-value="light"', 'data-theme-value="dark"']) expect(html).toContain(theme);
    const themeStart = html.indexOf('<button id="theme-toggle"');
    expect(themeStart, 'a single icon theme control exists').toBeGreaterThan(-1);
    const themeButton = html.slice(themeStart, html.indexOf('</button>', themeStart));
    expect(themeButton).toContain('class="icon-btn theme-toggle"');
    expect(themeButton).toContain('aria-label="Theme: system.');
    // A three-state cycler must not advertise a two-state pressed condition.
    expect(themeButton).not.toContain('aria-pressed');
    expect(html).not.toContain('class="theme-control"');
    expect(html).not.toContain('class="theme-opt"');
    expect(css).not.toContain('theme-opt');
    expect(html).toContain('id="profile-name"');
    expect(html).toContain('id="nav-toggle"');
    expect(html).not.toContain('>Collapse navigation</button>');
    expect(script).toContain("api('/server')");
    expect(script).toContain("api('/preferences'");
    expect(script).toContain("classList.toggle('nav-collapsed')");
    expect(css).toContain('.app-shell.nav-collapsed');
  });
});

describe('dashboard secret-name policy parity', () => {
  it('mirrors the reserved-name policy exactly so the browser cannot drift from the server', () => {
    expect([...FORBIDDEN_CLIENT_NAMES].sort()).toEqual(Object.keys(FORBIDDEN_SECRET_NAMES).sort());
    expect([...FORBIDDEN_CLIENT_PREFIXES].sort()).toEqual([...FORBIDDEN_SECRET_PREFIXES].sort());
  });

  it('accepts GitHub credential names in the form instead of rejecting them as reserved', () => {
    for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
      expect(validateSecretClient(name, 'ghp_example_value'), name).toBeNull();
      expect(validateSecretName(name).ok, name).toBe(true);
    }
  });

  it('still rejects control-plane and toolchain names', () => {
    for (const name of ['RUNNER_TOKEN', 'PATH', 'GITHUB_APP_PRIVATE_KEY', 'CLOUDFLARE_API_TOKEN']) {
      expect(validateSecretClient(name, 'ghp_example_value'), name).not.toBeNull();
      expect(validateSecretName(name).ok, name).toBe(false);
    }
  });
});

describe('managed packages surfaces', () => {
  const now = Date.parse('2026-10-14T00:10:00.000Z');
  const digest = '0123456789abcdef'.repeat(4);
  const plan = (overrides = {}) => ({
    planId: `pkp_${'a'.repeat(24)}`, planDigest: digest, status: 'PENDING_APPROVAL', scope: 'owner', ecosystem: 'npm',
    name: 'chm-hello', version: '1.1.0', requestedSpec: '^1.1.0',
    source: { registry: 'https://registry.npmjs.org/', resolved: 'https://registry.npmjs.org/chm-hello/-/chm-hello-1.1.0.tgz' },
    integrity: 'sha512-abc', dependencyCount: 2, sizeEstimateBytes: 8_192, binaries: ['hello'], conflicts: [], lifecycleScripts: false,
    runtime: { node: 'v24.11.0', npm: '11.6.0', uv: null, python: null }, bindingGeneration: 1, stale: false,
    affectedWorkspaces: ['ws_1', 'ws_2'], currentRelease: { releaseId: `pkr_${'d'.repeat(24)}`, version: '1.0.0', generation: 1 },
    createdAt: '2026-10-14T00:00:00.000Z', expiresAt: '2026-10-14T00:30:00.000Z', ...overrides
  });
  const binding = {
    bindingId: `pkb_${'c'.repeat(24)}`, scope: 'owner', ecosystem: 'npm', name: 'chm-hello', generation: 2, affectedWorkspaces: ['ws_1'],
    release: { releaseId: `pkr_${'e'.repeat(24)}`, version: '1.1.0', treeDigest: digest, sizeBytes: 2_048, binaries: ['hello'], status: 'VERIFIED', stale: false, createdAt: '2026-10-14T00:00:00.000Z' },
    history: [
      { generation: 2, releaseId: `pkr_${'e'.repeat(24)}`, version: '1.1.0', reason: 'apply', actor: 'mcp', createdAt: '2026-10-14T00:05:00.000Z', available: true },
      { generation: 1, releaseId: `pkr_${'d'.repeat(24)}`, version: '1.0.0', reason: 'apply', actor: 'mcp', createdAt: '2026-10-14T00:00:00.000Z', available: true },
      { generation: 0, releaseId: `pkr_${'f'.repeat(24)}`, version: '0.9.0', reason: 'apply', actor: 'mcp', createdAt: '2026-10-13T00:00:00.000Z', available: false }
    ]
  };

  it('shows a plan digest shortened with the full value kept for focus, and posts that digest on approve', () => {
    const markup = renderApprovals({ grants: [], plans: [plan()], packages: { enabled: true, approvalMode: 'required' }, now });
    expect(markup).toContain('Package plans');
    expect(markup).toContain(shortDigest(digest));
    expect(shortDigest(digest).length).toBeLessThan(digest.length);
    expect(markup).toContain(`<span class="digest-full">${digest}</span>`);
    expect(markup).toContain(`title="Plan digest: ${digest}"`);
    expect(markup).toContain(`data-plan-digest="${digest}"`);
    expect(markup).toContain('approve-plan');
    expect(markup).toContain('reject-plan');
    for (const fact of ['Current <strong>1.0.0</strong>', 'Planned <strong>1.1.0</strong>', 'sha512-abc', '8.0 KiB', '2 workspaces', 'Node v24.11.0']) expect(markup).toContain(fact);
    expect(markup).not.toMatch(/\sstyle=/);
  });

  it('warns about lifecycle scripts, binary collisions, and a moved binding', () => {
    const markup = renderApprovals({
      plans: [plan({ lifecycleScripts: true, stale: true, conflicts: [{ binary: 'hello', scope: 'owner', ecosystem: 'npm', name: 'other' }] })],
      packages: { enabled: true, approvalMode: 'required' }, now
    });
    expect(markup).toContain('package-risks');
    expect(markup).toContain('lifecycle scripts');
    expect(markup).toContain('hello (already provided by other)');
    expect(markup).toContain('changed after this plan was made');
  });

  it('offers decisions only on an unexpired pending plan', () => {
    expect(planIsActionable(plan(), now)).toBe(true);
    expect(planIsActionable(plan({ expiresAt: '2026-10-14T00:05:00.000Z' }), now)).toBe(false);
    expect(planIsActionable(plan({ status: 'APPROVED' }), now)).toBe(false);
    const expired = renderApprovals({ plans: [plan({ expiresAt: '2026-10-14T00:05:00.000Z' })], packages: { enabled: true }, now });
    expect(expired).toContain('<span class="status expired">Expired</span>');
    expect(expired).not.toContain('approve-plan');
    const approved = renderApprovals({ plans: [plan({ status: 'APPROVED', decidedBy: 'dashboard' })], packages: { enabled: true }, now });
    expect(approved).not.toContain('approve-plan');
    expect(approved).toContain('Withdraw approval');
  });

  it('states the disabled copy on both surfaces', () => {
    const copy = 'Managed packages are off. Operators enable them with PACKAGES_ENABLED=true.';
    expect(renderApprovals({ grants: [], packages: { enabled: false } })).toContain(copy);
    expect(renderPackages({ overview: { enabled: false } })).toContain('Operators enable them with PACKAGES_ENABLED=true.');
  });

  it('renders health, apply progress, quotas, and a rollback that carries the expected generation', () => {
    const markup = renderPackages({
      now,
      overview: {
        enabled: true, approvalMode: 'required', ecosystems: ['npm', 'uv'], lifecycleScripts: 'deny',
        quotas: { maxReleaseBytes: 536_870_912, maxOwnerBytes: 4_294_967_296, maxBindings: 32 }, usage: { ownerBytes: 2_048, bindings: 1 },
        bindings: [binding], releases: [{ ...binding.release, ecosystem: 'npm', name: 'chm-hello', fileCount: 4, dependencyCount: 2 }],
        inFlight: [{ applyId: `pka_${'b'.repeat(24)}`, state: 'VERIFYING', name: 'chm-hello', version: '1.2.0', createdAt: '2026-10-14T00:09:00.000Z', updatedAt: '2026-10-14T00:09:30.000Z' }],
        recentApplies: [], pendingPlans: [plan()]
      }
    });
    expect(markup).toContain('<span class="status healthy">Verified</span>');
    expect(markup).toContain('aria-current="step">Verifying</li>');
    expect(markup).toContain('2.0 KiB');
    expect(markup).toContain('4.0 GiB');
    expect(markup).toContain('1 / 32');
    expect(markup).toContain('href="/dashboard/approvals"');
    expect(markup).toContain(`data-release-id="pkr_${'d'.repeat(24)}"`);
    expect(markup).toContain('data-generation="2"');
    expect(markup).toContain('Roll back to 1.0.0');
    // The current release and a release that left the disk offer no rollback.
    expect(markup).not.toContain('Roll back to 1.1.0');
    expect(markup).not.toContain('Roll back to 0.9.0');
    expect(markup).toContain('Unavailable');
    expect(markup).toContain('class="danger remove-package"');
    expect(markup).toContain('Uninstall chm-hello');
    expect(markup).toMatch(/class="danger remove-package"[^>]*data-generation="2"/);
    const missing = renderPackages({ overview: { enabled: true, bindings: [{ ...binding, release: { ...binding.release, status: 'MISSING' } }] } });
    expect(missing).toContain('Missing on disk');
    const stale = renderPackages({ overview: { enabled: true, bindings: [{ ...binding, release: { ...binding.release, stale: true } }] } });
    expect(stale).toContain('Stale image');
  });

  it('routes the Packages page through the registry and wires decisions to the shown values', () => {
    const page = DASHBOARD_PAGES.find((candidate) => candidate.id === 'packages');
    expect(page).toMatchObject({ route: '/dashboard/packages', group: 'operate', nav: true });
    const script = readFileSync(new URL('../dashboard/dashboard.js', import.meta.url), 'utf8');
    expect(script).toContain('packages: loadPackages');
    expect(script).toContain("api('/packages/rollback'");
    expect(script).toContain("api('/packages/remove', { method: 'POST', body: requestBody({ bindingId, expectedGeneration }) })");
    expect(script).toContain('requestBody(approving ? { planDigest } : {})');
    // The Approvals badge counts pending plans alongside grants and held agent actions.
    expect(script).toContain('pendingApprovals(grants, plans, agent.approvals)');
  });
});

describe('destructive confirmation wiring', () => {
  const client = readFileSync(new URL('../dashboard/dashboard.js', import.meta.url), 'utf8');

  it('calls the confirmAction function directly, never a nonexistent .open method', () => {
    expect(client).toMatch(/function confirmAction\(options, invoker\)/);
    expect(client).not.toMatch(/confirmAction\.open\(/);
  });
});

describe('model pricing and spend surfaces', () => {
  const read = (name: string) => readFileSync(new URL(`../dashboard/${name}`, import.meta.url), 'utf8');
  const apiClient = read('dashboard-api.js');
  const client = read('dashboard.js');
  const models = read('dashboard-models.js');

  it('sends spend policy changes through the shared API helper, with the generation on delete', () => {
    expect(apiClient).toContain("export const getModelSpend = () => api('/model-spend');");
    expect(apiClient).toContain("export const setModelSpendPolicy = (payload) => api('/model-spend/policies', { method: 'PUT', body: JSON.stringify(payload) });");
    expect(apiClient).toContain("api(`/model-spend/policies/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify({ expectedGeneration }) })");
    expect(client).toMatch(/createSpendPanel\(\{[\s\S]*?confirm: confirmAction,[\s\S]*?getSpend: getModelSpend, setPolicy: setModelSpendPolicy, deletePolicy: deleteModelSpendPolicy/);
  });

  it('takes repricing from the runner review, and opens the review as an edit', () => {
    // The list no longer searches the catalog per profile; the runner's pricingReview is the one source.
    expect(client).not.toContain('checkProfilePricing');
    expect(models).not.toContain('pricing-drift');
    expect(client).toContain("openWizard('edit', profile, button, { useCatalogPrice: true })");
  });

  it('never shows an unknown saved price as zero', () => {
    expect(models).toContain("export const UNKNOWN_SAVED_PRICE = 'Unknown (charged conservatively)';");
    expect(models).not.toMatch(/\?\?\s*['"]\$0/);
  });
});

describe('repository scope wiring', () => {
  const client = readFileSync(new URL('../dashboard/dashboard.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../dashboard/dashboard.css', import.meta.url), 'utf8');

  it('reads the registry without executor status for the selector and live status only for the explorer', () => {
    expect(client).toContain('/repositories?status=false`');
    expect(client).toContain("/repositories?status=${live ? 'true' : 'false'}`");
  });

  it('requires a repository choice before Git renders or binds in a multi-repository workspace', () => {
    expect(client).toContain("if (tab === 'git' && scope.repositories.length && !scope.repository) return renderRepositoryRequired(scope.repositories);");
    expect(client).toContain("tab === 'git' && (scope.repository || !scope.repositories.length)) bindGitControls(id, scope.repository);");
    expect(client).toContain("allowRoot: tab !== 'git'");
  });

  it('scopes the cockpit tabs, the selector form, and the Git return paths to the selected repository', () => {
    expect(client).toContain('renderWorkspaceTabs(id, tab, scope.repository)');
    expect(client).toContain("document.querySelector('#repository-scope-form')");
    expect(client).toContain("const gitTab = workspaceTabHref(workspaceId, 'git', repository);");
  });

  it('lays the scope selector out with tokens so it wraps at phone width', () => {
    expect(styles).toMatch(/\.repository-scope \{[^}]*var\(--space-4\)/);
    expect(styles).toMatch(/\.repository-scope select \{[^}]*max-width: 100%/);
  });
});
