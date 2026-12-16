// The clock must freeze before any fixture module evaluates; keep these two imports first and last.
import { VISUAL_NOW } from './visual/freeze-time';
import { expect, type Page, test } from '@playwright/test';
import { ACTIVITY, GRANTS, PLANS } from './fixtures/activity';
import { AGENTS, LOGS_FIRST, PARENT, PARENT_ID } from './fixtures/agents';
import { AUDIT_PAGE_1 } from './fixtures/audit';
import { FIRST_PAGE as INBOX_FIRST_PAGE, PREFERENCES as INBOX_PREFERENCES, STATUS_ON as INBOX_STATUS_ON } from './fixtures/inbox';
import { knowledgeList } from './fixtures/knowledge';
import { metricsProjection, overviewProjection, reliabilityProjection, serverInfo } from './fixtures/overview';
import { PROFILE_BODY } from './fixtures/profile';
import { projectsList } from './fixtures/projects';
import { OAUTH_REDIRECT_URIS, oauthBody, settingsBody, TYPESAFE_CREDENTIALS, TYPESAFE_STATUS } from './fixtures/settings';
import { skillsBody } from './fixtures/skills';
import { TRACE_ID, traceDetail, TRACES_ON, TRACES_PAGE_1, traceSpans } from './fixtures/traces';
import { ARTIFACT, PACKAGES } from './fixtures/artifacts-packages';
import { cockpitTabReads } from './fixtures/cockpit-tabs';
import { activeWorkspace, contextProjection, runtimeProjection, WORKSPACE_ID, workspaceActivity, workspaceAgents, workspacesList } from './fixtures/workspaces';
import { answer, type ReadHandler, stubReads } from './support';
import './visual/thaw-time';

// Screenshot baselines of the migrated pages in light and dark at desktop, tablet and phone
// widths. Fonts and anti-aliasing differ by OS, so baselines are Linux-only (CI runs
// ubuntu-24.04); generate them with the pinned Playwright image as docs/development.md shows.

test.skip(process.platform !== 'linux', 'Screenshot baselines are recorded on Linux only');
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const API = '/dashboard/api/v1';
// The real test API stamps the profile with a live session expiry; answer a fixed body instead.
const PROFILE = { ...PROFILE_BODY, data: { ...PROFILE_BODY.data, sessionExpiresAt: new Date(VISUAL_NOW + 3_600_000).toISOString() } };

const workspace = `/workspaces/${WORKSPACE_ID}`;

// The sidebar shows the server version the API writes into the shell. Release commits skip
// CI, so a live version would move every baseline on each bump without a run noticing; serve
// the real shell with a fixed one instead.
const VISUAL_VERSION = '0.0.0-visual';
const VERSION_META = /(<meta name="ch-server-version" content=")[^"]*(")/;

const READS: Record<string, ReadHandler> = {
  '/overview': answer(200, overviewProjection),
  '/metrics': answer(200, metricsProjection),
  '/reliability': answer(200, reliabilityProjection),
  '/server': answer(200, serverInfo),
  '/workspaces': answer(200, workspacesList),
  [workspace]: answer(200, { data: activeWorkspace }),
  [`${workspace}/context`]: answer(200, contextProjection),
  [`${workspace}/runtime`]: answer(200, runtimeProjection),
  [`${workspace}/agents`]: answer(200, workspaceAgents),
  [`${workspace}/activity`]: answer(200, workspaceActivity),
  ...Object.fromEntries(Object.entries(cockpitTabReads(workspace)).filter(([path]) => /\/(files|git|worktrees|skills|hooks|deployments|artifacts|tasks)/.test(path.slice(workspace.length)))),
  '/artifacts': answer(200, { data: { artifacts: [ARTIFACT] } }),
  '/packages': answer(200, PACKAGES),
  '/agents': answer(200, AGENTS),
  [`/agents/${PARENT_ID}`]: answer(200, { data: PARENT }),
  [`/agents/${PARENT_ID}/logs`]: answer(200, LOGS_FIRST),
  '/activity': answer(200, ACTIVITY),
  '/privilege-grants': answer(200, GRANTS),
  '/package-plans': answer(200, PLANS),
  '/agent-approvals': answer(200, { data: { enabled: true, approvals: [] } }),
  '/audit': answer(200, AUDIT_PAGE_1),
  '/projects': answer(200, projectsList),
  '/knowledge': answer(200, knowledgeList),
  '/skills': answer(200, skillsBody),
  '/settings': answer(200, settingsBody()),
  '/settings/oauth': answer(200, oauthBody({ redirectUris: OAUTH_REDIRECT_URIS })),
  '/typesafe/status': answer(200, TYPESAFE_STATUS),
  '/integration-credentials': answer(200, TYPESAFE_CREDENTIALS),
  '/terminals': answer(200, { data: { terminals: [
    { terminalId: 'term_visualvisualvisual0001', workspaceId: WORKSPACE_ID, status: 'running', cols: 120, rows: 32, createdAt: new Date(VISUAL_NOW - 42 * 60_000).toISOString(), idleExpiresAt: new Date(VISUAL_NOW + 30 * 60_000).toISOString() },
    { terminalId: 'term_visualvisualvisual0002', workspaceId: WORKSPACE_ID, status: 'exited', exitCode: 0, cols: 80, rows: 24, createdAt: new Date(VISUAL_NOW - 130 * 60_000).toISOString(), idleExpiresAt: new Date(VISUAL_NOW + 10 * 60_000).toISOString() }
  ] } })
};

// The Traces pages need traces turned on (every other page shows the default: off, no entry).
const TRACE_READS: Record<string, ReadHandler> = {
  '/traces/status': answer(200, TRACES_ON),
  '/traces': answer(200, TRACES_PAGE_1),
  [`/traces/${TRACE_ID}`]: answer(200, traceDetail()),
  [`/traces/${TRACE_ID}/spans`]: answer(200, traceSpans())
};

/**
 * Each migrated page, by screenshot name. `reads` adds answers for that page only: the Inbox
 * turns notifications on and the Traces pages turn traces on, which every other page keeps off
 * so its sidebar stays unchanged.
 */
const PAGES: { name: string; path: string; reads?: Record<string, ReadHandler>; open?: (page: Page) => Promise<void>; viewportOnly?: true }[] = [
  { name: 'overview', path: '/dashboard' },
  {
    name: 'inbox', path: '/dashboard/inbox',
    reads: { '/inbox/status': answer(200, INBOX_STATUS_ON), '/inbox': answer(200, INBOX_FIRST_PAGE), '/notification-preferences': answer(200, INBOX_PREFERENCES) }
  },
  { name: 'workspaces', path: '/dashboard/workspaces' },
  { name: 'workspace-summary', path: `/dashboard${workspace}` },
  { name: 'workspace-runtime', path: `/dashboard${workspace}/runtime` },
  { name: 'workspace-files', path: `/dashboard${workspace}/files?path=src&file=src%2Fmain.ts` },
  { name: 'workspace-git', path: `/dashboard${workspace}/git` },
  { name: 'workspace-automation', path: `/dashboard${workspace}/automation` },
  { name: 'workspace-deploy', path: `/dashboard${workspace}/deploy` },
  { name: 'agents', path: '/dashboard/agents' },
  { name: 'agent', path: `/dashboard/agents/${PARENT_ID}` },
  { name: 'traces', path: '/dashboard/traces', reads: TRACE_READS },
  { name: 'trace', path: `/dashboard/traces/${TRACE_ID}`, reads: TRACE_READS },
  { name: 'activity', path: '/dashboard/activity' },
  { name: 'audit', path: '/dashboard/audit' },
  { name: 'projects', path: '/dashboard/projects' },
  { name: 'knowledge', path: '/dashboard/knowledge' },
  { name: 'skills', path: '/dashboard/skills' },
  { name: 'profile', path: '/dashboard/profile' },
  { name: 'settings', path: '/dashboard/settings' },
  { name: 'artifacts', path: '/dashboard/artifacts' },
  { name: 'packages', path: '/dashboard/packages' },
  { name: 'terminals', path: '/dashboard/terminals' },
  {
    // The terminal dock's launcher over a page: workspace picker and the running terminal to attach.
    // The dock sticks to the viewport's bottom edge, so it is captured as the operator sees it.
    name: 'terminal-dock', path: '/dashboard/agents', viewportOnly: true,
    open: async (page) => {
      await page.getByRole('button', { name: 'Terminal dock', exact: true }).click();
      await expect(page.getByTestId('dock-launcher')).toContainText('term_visualvisualvisual0001');
    }
  }
];

const WIDTHS = [1280, 768, 375] as const;
const THEMES = ['light', 'dark'] as const;

for (const { name, path, reads, open, viewportOnly } of PAGES) {
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      test(`${name} looks right in ${theme} at ${width}px`, async ({ page }) => {
        await page.clock.setFixedTime(VISUAL_NOW);
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        await page.setViewportSize({ width, height: 900 });
        await stubReads(page, { ...READS, ...reads });
        await page.route(`**${API}/profile`, (route) => (route.request().method() === 'GET' ? answer(200, PROFILE)(route) : route.fallback()));
        await page.route('**/dashboard**', async (route) => {
          if (route.request().resourceType() !== 'document') return route.fallback();
          const response = await route.fetch();
          const shell = await response.text();
          expect(shell).toMatch(VERSION_META);
          // The body length changes with the version, so let Playwright set Content-Length.
          const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => name !== 'content-length'));
          await route.fulfill({ response, headers, body: shell.replace(VERSION_META, `$1${VISUAL_VERSION}$2`) });
        });
        await page.goto(path);
        await expect(page.getByTestId('page-frame')).toBeVisible();
        await page.waitForLoadState('networkidle');
        if (open) {
          await open(page);
          await page.waitForLoadState('networkidle');
        }
        // Settled: no skeleton and no background refetch left on the page.
        await expect(page.locator('[data-slot=skeleton], [data-testid=page-skeleton], [aria-busy=true]')).toHaveCount(0);
        await expect(page).toHaveScreenshot(`${name}-${theme}-${width}.png`, { fullPage: !viewportOnly, animations: 'disabled', caret: 'hide' });
      });
    }
  }
}
