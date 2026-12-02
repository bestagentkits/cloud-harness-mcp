import { type ComponentType, lazy, type LazyExoticComponent } from 'react';
import type { WorkspaceTab } from '@/app/page-registry';
import type { Workspace } from '@/features/workspaces/workspace-model';
import { exact, flag, matching, text } from '@/lib/search-params';
import { REPOSITORY_SELECTOR_PATTERN } from './repository-scope';
import { RUNTIME_ID_PATTERN } from './runtime-model';

type RawSearch = Record<string, unknown>;

/**
 * Each tab's own search params. A validator names every key it owns (`exact`), so an invalid
 * raw value never survives the router's merge. A new tab with deep-link params adds one line
 * here and passes it to its entry below; the `$tab` route and `CockpitSearch` follow.
 */
/** `repository`: the checkout of a multi-repository workspace that Terminal, Files and Git act on. */
const repository = (raw: RawSearch) => matching(raw, 'repository', REPOSITORY_SELECTOR_PATTERN);

const TAB_SEARCH = {
  /** Files: `path` (directory), `file` (open file) and `repository`. */
  files: (raw: RawSearch) => exact({ path: text(raw, 'path', 1_024), file: text(raw, 'file', 1_024), repository: repository(raw) }),
  /** Git: `staged` (show the staged diff) and `repository`. */
  git: (raw: RawSearch) => exact({ staged: flag(raw, 'staged'), repository: repository(raw) }),
  /** Terminal: `repository` (where a new shell starts). */
  terminal: (raw: RawSearch) => exact({ repository: repository(raw) }),
  /** Runtime: `task` (the task whose output is open). */
  runtime: (raw: RawSearch) => exact({ task: matching(raw, 'task', RUNTIME_ID_PATTERN) })
} satisfies Partial<Record<WorkspaceTab, (raw: RawSearch) => Record<string, unknown>>>;

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

/** Search params of every cockpit tab, as the `$tab` route validates them. */
export type CockpitSearch = UnionToIntersection<ReturnType<(typeof TAB_SEARCH)[keyof typeof TAB_SEARCH]>>;

/** The `$tab` route's validator: every tab's declared params, merged. */
export function validateCockpitSearch(raw: RawSearch): CockpitSearch {
  return Object.assign({}, ...Object.values(COCKPIT_TABS).map((entry) => entry.validateSearch?.(raw) ?? {})) as CockpitSearch;
}

/** What every cockpit tab receives. The workspace record is the shell's read, already loaded. */
export type CockpitTabProps = {
  workspaceId: string;
  workspace: Workspace;
  search: CockpitSearch;
  onSearch: (next: CockpitSearch) => void;
};

type TabModule = { default: ComponentType<CockpitTabProps> };

export type CockpitTabEntry = {
  id: WorkspaceTab;
  label: string;
  /** Backed by executor or filesystem operations: only meaningful while the workspace is ACTIVE. */
  live: boolean;
  /** Loads the tab's chunk; also called on hover/focus of its link so the click renders at once. */
  load: () => Promise<TabModule>;
  component: LazyExoticComponent<ComponentType<CockpitTabProps>>;
  /** The tab's own deep-link params, if any. */
  validateSearch?: ((raw: RawSearch) => Record<string, unknown>) | undefined;
};

function tab(id: WorkspaceTab, label: string, live: boolean, load: () => Promise<TabModule>, validateSearch?: (raw: RawSearch) => Record<string, unknown>): CockpitTabEntry {
  return { id, label, live, load, component: lazy(load), validateSearch };
}

/**
 * The cockpit's tabs, in display order. Each tab is its own lazy chunk under its feature
 * folder; moving a tab to React is one `load` line here. The record is keyed by
 * `WorkspaceTab`, so a tab id added to `WORKSPACE_TABS` without an entry fails typecheck.
 */
export const COCKPIT_TABS: Record<WorkspaceTab, CockpitTabEntry> = {
  summary: tab('summary', 'Summary', false, () => import('./tabs/summary-tab')),
  agents: tab('agents', 'Agents', false, () => import('./tabs/agents-tab')),
  runtime: tab('runtime', 'Runtime', true, () => import('./tabs/runtime-tab'), TAB_SEARCH.runtime),
  terminal: tab('terminal', 'Terminal', true, () => import('./tabs/terminal-tab'), TAB_SEARCH.terminal),
  files: tab('files', 'Files', true, () => import('./tabs/files-tab'), TAB_SEARCH.files),
  git: tab('git', 'Git', true, () => import('./tabs/git-tab'), TAB_SEARCH.git),
  automation: tab('automation', 'Automation', true, () => import('./tabs/automation-tab')),
  deploy: tab('deploy', 'Deploy', true, () => import('./tabs/deploy-tab')),
  artifacts: tab('artifacts', 'Artifacts', false, () => import('./tabs/artifacts-tab')),
  activity: tab('activity', 'Activity', false, () => import('./tabs/activity-tab'))
};
