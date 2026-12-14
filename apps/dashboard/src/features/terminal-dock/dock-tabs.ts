/**
 * The dock's tabs: each one shows a terminal controller of one workspace. The list lives in this
 * module, outside React, so it survives the dock being hidden and every route change; a reload
 * starts empty and re-attaches from the server's list of running terminals. Nothing is stored in
 * the browser.
 *
 * Session ownership is shared with the cockpit Terminal tab and the Terminal Hub:
 *
 * - a terminal that a controller is already reading is never attached a second time: the tab
 *   shows that controller, so one shell has one reader, one input queue and one resizer;
 * - a new shell uses the workspace's primary controller (the one its cockpit tab shows) when
 *   that is free, so the cockpit tab and Full page show the same shell, and an extra controller
 *   otherwise;
 * - Detach drops the tab and, for an extra controller nothing else shows, stops its reads and
 *   releases its emulator. Neither Detach nor hiding the dock ends the shell.
 */
import {
  extraTerminalController,
  releaseController,
  type TerminalController,
  terminalController,
  terminalOwner
} from '@/features/terminal/terminal-controller';
import type { TerminalView } from '@/features/terminal/terminal-protocol';
import type { DockRequest } from '@/lib/terminal-dock';

/** `repositoryId` is the checkout a new shell in this tab starts in (`''` for the workspace root). */
export type DockTab = { id: string; workspaceId: string; repositoryId: string; controller: TerminalController };
/** `activeId` undefined shows the launcher (workspace picker and running terminals). */
export type DockTabsState = { tabs: readonly DockTab[]; activeId: string | undefined };

let state: DockTabsState = { tabs: [], activeId: undefined };
let nextTab = 0;
const listeners = new Set<() => void>();

function publish(next: Partial<DockTabsState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export const dockTabsSnapshot = (): DockTabsState => state;

export function subscribeDockTabs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function selectDockTab(id: string): void {
  if (state.tabs.some((tab) => tab.id === id)) publish({ activeId: id });
}

export function showDockLauncher(): void {
  publish({ activeId: undefined });
}

function addTab(controller: TerminalController, repositoryId = ''): DockTab {
  const existing = state.tabs.find((tab) => tab.controller === controller);
  if (existing) { publish({ activeId: existing.id }); return existing; }
  const tab: DockTab = { id: `dock-tab-${++nextTab}`, workspaceId: controller.workspaceId, repositoryId, controller };
  publish({ tabs: [...state.tabs, tab], activeId: tab.id });
  return tab;
}

/** The controller a new shell in `workspaceId` should use: the primary one while it is free. */
function controllerForNewShell(workspaceId: string): TerminalController {
  const primary = terminalController(workspaceId);
  if (!primary.live && !state.tabs.some((tab) => tab.controller === primary)) return primary;
  return extraTerminalController(workspaceId);
}

/** Open a new shell in a new tab. `repositoryId` names the checkout; the server checks it. */
export function openNewShell(workspaceId: string, repositoryId = ''): DockTab {
  const tab = addTab(controllerForNewShell(workspaceId), repositoryId);
  void tab.controller.start(undefined, repositoryId ? { repositoryId } : {});
  return tab;
}

/**
 * Show a running terminal the server listed. A terminal some controller already reads is shown
 * from that controller; otherwise a free controller re-attaches it (the runner replays the
 * output it still holds).
 */
export function attachTerminal(workspaceId: string, terminal: TerminalView): DockTab {
  const owner = terminalOwner(terminal.terminalId);
  if (owner) return addTab(owner);
  const tab = addTab(controllerForNewShell(workspaceId));
  void tab.controller.start({ ...terminal, workspaceId });
  return tab;
}

/** The tab already showing `terminalId`, if any. */
export function tabShowing(terminalId: string): DockTab | undefined {
  return state.tabs.find((tab) => tab.controller.terminalId === terminalId);
}

/**
 * A request from the Terminal Hub or the cockpit tab: show the tab already reading that shell, or
 * attach it (the server checks the workspace and terminal on the first read). A request never
 * opens a new shell by itself; one without a terminal shows the launcher.
 */
export function showDockRequest({ workspaceId, terminalId }: DockRequest): void {
  if (!terminalId) { showDockLauncher(); return; }
  const existing = tabShowing(terminalId);
  if (existing) { selectDockTab(existing.id); return; }
  attachTerminal(workspaceId, { terminalId, workspaceId });
}

const shownInTab = (controller: TerminalController) => state.tabs.some((tab) => tab.controller === controller);

/**
 * Drop a tab without ending its shell. Resolves once the tab's controller is released (or kept,
 * because a tab shows it again), so callers can refresh the running-terminal lists then.
 *
 * A new shell whose open request is still in flight is released only after the open settles:
 * releasing earlier would end the shell before anyone saw it. Until then it stays paused and
 * owned, so attaching it again from the running list reuses this controller.
 */
export async function detachDockTab(id: string): Promise<void> {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  const { controller } = state.tabs[index]!;
  const tabs = state.tabs.filter((entry) => entry.id !== id);
  const activeId = state.activeId === id ? (tabs[index] ?? tabs[index - 1])?.id : state.activeId;
  publish({ tabs, activeId });
  if (shownInTab(controller)) return;
  if (controller.opening) await controller.whenSettled();
  if (!shownInTab(controller)) releaseController(controller);
}

/** Test seam. */
export function resetDockTabsForTests(): void {
  state = { tabs: [], activeId: undefined };
  nextTab = 0;
}
