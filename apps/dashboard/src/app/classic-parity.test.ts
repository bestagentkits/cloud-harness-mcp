// @vitest-environment node
// Node, not jsdom: the classic shell's route list is imported from its API owner, which
// resolves its own files from `import.meta.url`.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory, isNotFound, isRedirect } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import { DASHBOARD_COMPAT_REDIRECTS, DASHBOARD_SHELL_PATHS } from '../../../api/src/dashboard-assets';
import { DASHBOARD_PAGES, RESOURCE_ID_PATTERNS } from './page-registry';
import { createAppRouter } from './router';

/**
 * React is the maintained Dashboard and the classic shell is frozen (ADR 0005, React-first
 * addendum). Every path the classic shell serves, every legacy redirect target and every
 * server-produced Dashboard link must open a React page, unless it is listed here with the
 * open issue that ports it. That issue must have a row in section 12.5 of the parity matrix
 * that is not `done`. A port deletes its entries in the same change: an entry that React
 * already serves fails this test, so the list cannot go stale.
 */
const CLASSIC_ONLY_ROUTES: Readonly<Record<string, number>> = {
  '/inbox': 554,
  '/traces': 555,
  '/traces/:traceId': 555,
  '/automations': 556,
  '/automations/rules': 556,
  '/automations/connections': 556,
  '/automations/deliveries': 556,
  '/automations/metrics': 556,
  '/automations/runs/:workflowId': 556
};

/**
 * Dashboard links that something other than a React page produces: runner notifications
 * (`apps/runner/src/notifications/notification-emitter.ts`), Overview attention items
 * (`apps/api/src/dashboard-response.ts`), the MCP OAuth callback's 303
 * (`apps/api/src/dashboard-gateway-router.ts`) and the GitHub App setup and user
 * authorization callback (`GITHUB_AUTHORIZATION_CALLBACK_PATH` in `packages/contracts`).
 * A new producer adds its path here so a React gap is caught before the link ships.
 */
const SERVER_DEEP_LINKS = [
  '/agents/:agentId',
  '/approvals',
  '/automations/runs/:workflowId',
  '/traces/:traceId',
  '/workspaces/:workspaceId/summary',
  // agent_result knowledge suggestion cards (knowledgeSuggestionCard in the runner workspace service).
  '/projects/:projectId',
  '/mcp-servers',
  '/mcp-servers/:serverId',
  '/integrations/github',
  // Error remediation links (REMEDIATION_DASHBOARD_PATHS in the contracts package).
  '/models',
  // Approval feed item links (APPROVAL_DASHBOARD_PATHS in the contracts package); the rest are listed above.
  '/automations'
];

const SAMPLE_PARAMS: Record<string, string> = {
  workspaceId: `ws_${'a'.repeat(24)}`,
  agentId: `agent_${'a'.repeat(24)}`,
  projectId: `prj_${'a'.repeat(24)}`,
  serverId: `mcps_${'a'.repeat(24)}`,
  id: `kn_${'a'.repeat(12)}`,
  knowledgeId: `kn_${'a'.repeat(12)}`,
  traceId: `trc_${'a'.repeat(24)}`,
  workflowId: `wfl_${'a'.repeat(32)}`
};

const here = dirname(fileURLToPath(import.meta.url));
const apiAssetsSource = readFileSync(join(here, '../../../api/src/dashboard-react-assets.ts'), 'utf8');
const matrix = readFileSync(join(here, '../../../../docs/dashboard-parity-matrix.md'), 'utf8');

// Same reading as `server-route-allowlist.test.ts`: the API module cannot load here
// without building `@cloud-harness/contracts`.
const reactAllowlist = [...(/DASHBOARD_REACT_ROUTES: readonly string\[\] = \[([^\]]*)\]/.exec(apiAssetsSource)?.[1] ?? '')
  .matchAll(/'([^']*)'/g)].map((match) => match[1]);

const router = createAppRouter(new QueryClient(), createMemoryHistory({ initialEntries: ['/dashboard/'] }));

function concrete(path: string): string {
  return path.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const sample = SAMPLE_PARAMS[name];
    if (!sample) throw new Error(`No sample value for :${name} in ${path}`);
    return sample;
  });
}

function serverAllows(path: string): boolean {
  return reactAllowlist.some((route) => route === '/' ? path === '/' : path === route || path.startsWith(`${route}/`));
}

/** Matrix statuses that mean a port is still owed. */
const OPEN_STATUSES = new Set(['open', 'partial', 'blocked']);

/**
 * Whether React renders a page at `path` (relative to `/dashboard`): the server must
 * answer it with the shell, a route must match the whole path (a partial match renders
 * the not-found page), the route must name a registry page, and no matched route's
 * `beforeLoad` may reject the params or 404. A redirect is followed to its target, which
 * must itself be served (the legacy `/summary` tab lands on the workspace page).
 */
function reactServes(path: string, depth = 0): boolean {
  if (depth > 3) throw new Error(`Redirect loop at ${path}`);
  const target = path.includes(':') ? concrete(path) : path;
  if (!serverAllows(target)) return false;
  const matches = router.matchRoutes(target, {});
  const leaf = matches.at(-1);
  if (!leaf || leaf.routeId === '__root__') return false;
  if (leaf.pathname.replace(/\/$/, '') !== target.replace(/\/$/, '')) return false;
  const leafRoute = router.routesById[leaf.routeId as keyof typeof router.routesById];
  if (!leafRoute.options.staticData?.pageId) return false;
  for (const match of matches) {
    const route = router.routesById[match.routeId as keyof typeof router.routesById];
    const beforeLoad = route.options.beforeLoad as ((context: unknown) => unknown) | undefined;
    try {
      beforeLoad?.({ params: leaf.params, search: {}, context: {}, location: {} });
    } catch (error) {
      if (isRedirect(error)) {
        const { to, params } = error.options as unknown as { to?: string; params?: Record<string, string> };
        if (!to) return false;
        const next = to.replace(/\$([A-Za-z]+)/g, (_match, name: string) => params?.[name] ?? `$${name}`);
        return reactServes(next, depth + 1);
      }
      if (isNotFound(error)) return false;
      throw error;
    }
  }
  return true;
}

/** Section 12.5 rows as `issue number -> status cell`; one row per issue. */
function classicOnlyLedger(): Map<number, string> {
  const start = matrix.indexOf('### 12.5');
  expect(start, 'parity matrix section 12.5').toBeGreaterThan(-1);
  const end = matrix.indexOf('\n## ', start);
  const rows = new Map<number, string>();
  for (const line of matrix.slice(start, end === -1 ? undefined : end).split('\n')) {
    const cells = line.split('|').map((cell) => cell.trim());
    const issue = /issues\/(\d+)\)\s*$/.exec(cells.at(-2) ?? '');
    if (!issue) continue;
    expect(rows.has(Number(issue[1])), `#${issue[1]} has more than one row in section 12.5`).toBe(false);
    rows.set(Number(issue[1]), cells.at(-3) ?? '');
  }
  return rows;
}

describe('React-first route parity with the frozen classic shell', () => {
  it('detects served and unserved paths (guard self-check)', () => {
    expect(reactServes('/')).toBe(true);
    expect(reactServes('/workspaces/:workspaceId/files')).toBe(true);
    expect(reactServes('/workspaces/:workspaceId/summary')).toBe(true);
    expect(reactServes('/workspaces/:workspaceId/not-a-tab')).toBe(false);
    expect(reactServes('/not-a-page')).toBe(false);
    // `/settings` matches as a prefix only: React shows its not-found page there.
    expect(reactServes('/settings/not-a-page')).toBe(false);
    expect(Object.keys(SAMPLE_PARAMS).filter((name) => name in RESOURCE_ID_PATTERNS).every((name) =>
      RESOURCE_ID_PATTERNS[name as keyof typeof RESOURCE_ID_PATTERNS].test(SAMPLE_PARAMS[name] ?? ''))).toBe(true);
  });

  it('serves every classic shell path in React or names the open issue that ports it', () => {
    for (const path of DASHBOARD_SHELL_PATHS) {
      if (path in CLASSIC_ONLY_ROUTES) continue;
      expect(reactServes(path), `${path} is served only by the classic shell; port it or list it in CLASSIC_ONLY_ROUTES with its issue`).toBe(true);
    }
  });

  it('serves every legacy redirect target and server-produced link', () => {
    for (const target of Object.values(DASHBOARD_COMPAT_REDIRECTS)) {
      expect(reactServes(target.slice('/dashboard'.length) || '/'), target).toBe(true);
    }
    for (const path of SERVER_DEEP_LINKS) {
      if (path in CLASSIC_ONLY_ROUTES) continue;
      expect(reactServes(path), `${path} is linked by the server but React does not serve it`).toBe(true);
    }
  });

  it('keeps the classic-only list exact and owned by an open matrix row', () => {
    const ledger = classicOnlyLedger();
    for (const [path, issue] of Object.entries(CLASSIC_ONLY_ROUTES)) {
      expect(DASHBOARD_SHELL_PATHS, `${path} is not a classic path any more`).toContain(path);
      expect(reactServes(path), `${path} is served by React now; remove it from CLASSIC_ONLY_ROUTES`).toBe(false);
      expect(ledger.has(issue), `#${issue} needs a row in parity matrix section 12.5`).toBe(true);
      expect(OPEN_STATUSES.has(ledger.get(issue) ?? ''), `#${issue} must be open, partial or blocked in section 12.5 while ${path} is classic-only`).toBe(true);
    }
  });

  it('gives every React page a route React serves', () => {
    for (const page of DASHBOARD_PAGES) {
      const path = page.path.replace(/\$([A-Za-z]+)/g, ':$1');
      expect(reactServes(path), page.id).toBe(true);
    }
  });

  it('gives every React feature folder its own unit test', () => {
    const features = join(here, '../features');
    const hasTest = (directory: string): boolean => readdirSync(directory, { withFileTypes: true }).some((entry) =>
      entry.isDirectory() ? hasTest(join(directory, entry.name)) : /\.test\.tsx?$/.test(entry.name));
    for (const entry of readdirSync(features, { withFileTypes: true })) {
      // `shared` holds building blocks that each page's tests exercise.
      if (!entry.isDirectory() || entry.name === 'shared') continue;
      expect(hasTest(join(features, entry.name)), `features/${entry.name} has no unit test`).toBe(true);
    }
  });
});
