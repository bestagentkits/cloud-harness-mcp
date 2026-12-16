/**
 * The terminal dock's open state and its pending requests, shared by the shell's header button,
 * keyboard shortcut and command palette, the Terminal Hub and the cockpit Terminal tab. It lives
 * in the initial chunk and stays tiny: the dock UI, the terminal controller and xterm load only
 * when the dock first opens. Nothing here reaches browser storage, and a request carries only
 * the ids the server listed; the dock still asks the server before it attaches or opens.
 */
export type DockRequest = { workspaceId: string; terminalId?: string };

/** `requests` counts the requests made so far, so an open dock notices a new one. */
type DockState = { open: boolean; loaded: boolean; requests: number };

let state: DockState = { open: false, loaded: false, requests: 0 };
let pending: DockRequest[] = [];
const listeners = new Set<() => void>();

function publish(next: Partial<DockState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export const dockSnapshot = (): DockState => state;

export function subscribeDock(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Show the dock; with a request, the dock opens or shows that workspace terminal once it is loaded. */
export function openTerminalDock(request?: DockRequest): void {
  if (request) pending = [...pending, request];
  publish({ open: true, loaded: true, requests: state.requests + (request ? 1 : 0) });
}

/** Hide the dock. Hiding never ends a shell: the tabs and their shells stay as they were. */
export function hideTerminalDock(): void {
  if (state.open) publish({ open: false });
}

export function toggleTerminalDock(): void {
  if (state.open) hideTerminalDock();
  else openTerminalDock();
}

/** The dock takes the requests made before (or since) it loaded, oldest first. */
export function takeDockRequests(): DockRequest[] {
  const taken = pending;
  pending = [];
  return taken;
}

/** Ctrl+Shift+Backquote (the Classic dock's chord), by key position so the shifted character does not matter. */
export function isDockShortcut(event: KeyboardEvent): boolean {
  return event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.code === 'Backquote';
}

export const DOCK_SHORTCUT_LABEL = 'Ctrl+Shift+`';

/** Test seam. */
export function resetTerminalDockForTests(): void {
  pending = [];
  publish({ open: false, loaded: false, requests: 0 });
}
