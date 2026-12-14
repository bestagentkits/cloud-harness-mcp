/**
 * App-level terminal controllers, one per workspace, that outlive the Terminal tab's view.
 *
 * A route change unmounts the tab, but the shell keeps running in the runner until it is
 * closed, exits or reaches its idle expiry. The controller keeps the session, its output
 * cursor and the emulator (with its scrollback) in memory, so returning to the tab
 * re-attaches the same emulator and continues reading from where it stopped: nothing is
 * replayed, nothing is skipped and the operator does nothing. While no view shows a
 * terminal its read loop is paused, so a hidden terminal costs no requests.
 *
 * Several views can show one controller (the cockpit Terminal tab and the dock); only the
 * newest mounted view holds the emulator, reads and resizes, so a shell never has two
 * readers, writers or resizers.
 *
 * Only an explicit Close (or New session, which closes the running shell first) ends a
 * session. Nothing here touches browser storage: output and input live only in this
 * module's memory and in the emulator's buffer, and a reload starts from the re-attach list.
 *
 * The emulator module is a dynamic import, so this file (and the tab) stay out of the heavy
 * `xterm` chunk until a session starts.
 */
import { apiClient } from '@/lib/api-client';
import { bffPath } from '@/lib/bff-query';
import {
  createTerminalSession,
  encodeTerminalBinary,
  encodeTerminalText,
  type TerminalClient,
  type TerminalSession,
  type TerminalState,
  type TerminalView,
  TERMINAL_WAIT_MS
} from './terminal-protocol';
import type { Emulator, createEmulator } from './xterm';

const RESIZE_DEBOUNCE_MS = 150;

/** The BFF terminal calls for one workspace; every path segment is encoded. */
export function terminalClient(workspaceId: string): TerminalClient {
  const base = `${bffPath('workspaces', workspaceId)}/terminals`;
  const scoped = (terminalId: string) => `${base}/${encodeURIComponent(terminalId)}`;
  return {
    open: (body) => apiClient.request(base, { method: 'POST', body }),
    read: (terminalId, cursor, waitMs, signal) => apiClient.get(`${scoped(terminalId)}/output`, { query: { cursor, waitMs }, signal }),
    input: (terminalId, data) => apiClient.request(`${scoped(terminalId)}/input`, { method: 'POST', body: { data } }),
    resize: (terminalId, cols, rows) => apiClient.request(`${scoped(terminalId)}/resize`, { method: 'POST', body: { cols, rows } }),
    close: (terminalId) => apiClient.request(`${scoped(terminalId)}/close`, { method: 'POST', body: {} })
  };
}

export type TerminalSnapshot = TerminalState & {
  /** A start or re-attach is in progress. */
  starting: boolean;
  /** The view that shows the emulator now (`mount`'s `viewId`); undefined while no view is mounted. */
  shownIn?: string | undefined;
};

let emulatorModule: Promise<{ createEmulator: typeof createEmulator }> | undefined;
function loadEmulator() {
  emulatorModule ??= import('./xterm').catch((error: unknown) => { emulatorModule = undefined; throw error; });
  return emulatorModule;
}

type Mount = { container: HTMLElement; onRelease: () => void; viewId: string };
let anonymousViews = 0;

/** A shell is live while it runs or is being opened; only a live shell has an owner. */
export const isLivePhase = (phase: TerminalSnapshot['phase']) => phase === 'running' || phase === 'connecting';

export class TerminalController {
  readonly workspaceId: string;
  /** The emulator's own element. It moves into whichever view is mounted and out again. */
  readonly host: HTMLDivElement;
  private readonly client: TerminalClient;
  private readonly listeners = new Set<() => void>();
  private snapshot: TerminalSnapshot = { phase: 'idle', starting: false };
  private session: TerminalSession | undefined;
  private emulator: Emulator | undefined;
  /**
   * Every view that mounted this terminal, oldest first. Only the newest shows the emulator,
   * reads output and resizes the PTY, so the cockpit tab and the dock never both write or
   * resize one shell; when it unmounts, the previous view takes the emulator back.
   */
  private readonly mounts: Mount[] = [];
  /** `start` calls waiting for a view: the emulator opens only in an element on the page. */
  private mountWaiters: Array<() => void> = [];
  private disposed = false;
  private pendingTerminalId: string | undefined;
  private openingShell = false;
  private running: Promise<void> | undefined;

  constructor(workspaceId: string, client: TerminalClient = terminalClient(workspaceId), private readonly waitMs = TERMINAL_WAIT_MS) {
    this.workspaceId = workspaceId;
    this.client = client;
    this.host = document.createElement('div');
    this.host.className = 'h-full w-full';
  }

  getSnapshot = (): TerminalSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(next: Partial<TerminalSnapshot>) {
    const owned = this.ownership();
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) listener();
    if (this.ownership() !== owned) notifyOwners();
  }

  private ownership(): string {
    return this.live ? (this.terminalId ?? '') : '-';
  }

  /**
   * The shell this controller reads, or is attaching to: an attach claims its terminal from the
   * moment it is asked for, before the emulator loads, so a second request finds this owner.
   */
  get terminalId(): string | undefined {
    return this.session?.terminalId ?? this.pendingTerminalId;
  }

  /** True while a new shell's open request may be in flight: releasing now would end it unseen. */
  get opening(): boolean {
    return this.openingShell;
  }

  /** Resolves once no start is running. */
  whenSettled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** True while this controller's shell is running or opening, so no other view may read it. */
  get live(): boolean {
    return !this.disposed && isLivePhase(this.snapshot.phase);
  }

  private get top(): Mount | undefined {
    return this.mounts.at(-1);
  }

  /**
   * Show the terminal in `container`. Returns the unmount: the emulator returns to the view
   * that showed it before, or, with no view left, leaves the page, the read loop pauses and
   * the shell keeps running.
   */
  mount(container: HTMLElement, onRelease: () => void, viewId = `view-${++anonymousViews}`): () => void {
    const entry: Mount = { container, onRelease, viewId };
    this.mounts.push(entry);
    this.show(entry);
    for (const resolve of this.mountWaiters.splice(0)) resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (this.top === entry) this.fitAndResize(); }, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(container);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      const index = this.mounts.indexOf(entry);
      if (index < 0) return;
      const wasTop = index === this.mounts.length - 1;
      this.mounts.splice(index, 1);
      if (!wasTop) return;
      const previous = this.top;
      if (previous) { this.show(previous); return; }
      this.session?.pause();
      this.host.remove();
      this.publish({ shownIn: undefined });
    };
  }

  /** Move the emulator into a view that is mounted but shows a note that it is shown elsewhere. */
  showIn(viewId: string): void {
    const index = this.mounts.findIndex((entry) => entry.viewId === viewId);
    if (index < 0 || index === this.mounts.length - 1) return;
    const [entry] = this.mounts.splice(index, 1);
    this.mounts.push(entry!);
    this.show(entry!);
  }

  private show(entry: Mount) {
    entry.container.append(this.host);
    this.publish({ shownIn: entry.viewId });
    this.fitAndResize();
    this.session?.resume();
  }

  private whenMounted(): Promise<void> {
    if (this.top || this.disposed) return Promise.resolve();
    return new Promise((resolve) => { this.mountWaiters.push(resolve); });
  }

  private fitAndResize() {
    if (!this.emulator || !this.top) return;
    const { cols, rows } = this.emulator.fit();
    void this.session?.resize(cols, rows);
  }

  focus() {
    this.emulator?.focus();
  }

  private async ensureEmulator(): Promise<Emulator> {
    if (this.emulator) return this.emulator;
    const { createEmulator } = await loadEmulator();
    this.emulator ??= createEmulator(this.host, {
      onData: (text) => { this.session?.send(encodeTerminalText(text)); },
      onBinary: (binary) => { this.session?.send(encodeTerminalBinary(binary)); },
      onRelease: () => this.top?.onRelease()
    });
    return this.emulator;
  }

  private freshSession(emulator: Emulator): TerminalSession {
    this.session?.dispose();
    const session = createTerminalSession({
      client: this.client,
      sink: { write: (data) => emulator.write(data) },
      onChange: (state) => { if (this.session === session) this.publish(state); },
      waitMs: this.waitMs
    });
    this.session = session;
    emulator.reset();
    return session;
  }

  /**
   * Open a new shell, or re-attach to `attachTo`, which is still running. A new shell in a
   * multi-repository workspace starts in the checkout `repositoryId` names. Attaching a terminal
   * that another controller reads or is attaching does nothing: callers show that owner instead.
   */
  start(attachTo?: TerminalView, { repositoryId }: { repositoryId?: string } = {}): Promise<void> {
    if (this.snapshot.starting || this.disposed) return this.whenSettled();
    // One shell, one reader: never attach a terminal another controller reads or is attaching.
    const owner = attachTo ? terminalOwner(attachTo.terminalId) : undefined;
    if (owner && owner !== this) return Promise.resolve();
    this.pendingTerminalId = attachTo?.terminalId;
    this.publish({ phase: 'connecting', starting: true, message: undefined, interrupted: false, terminal: attachTo, exitCode: undefined });
    const run = this.run(attachTo, repositoryId).finally(() => {
      this.pendingTerminalId = undefined;
      this.openingShell = false;
      this.running = undefined;
      this.publish({ starting: false });
    });
    this.running = run;
    return run;
  }

  private async run(attachTo: TerminalView | undefined, repositoryId: string | undefined): Promise<void> {
    try {
      await this.whenMounted();
      if (this.disposed) return;
      if (!attachTo) this.openingShell = true;
      const emulator = await this.ensureEmulator();
      if (this.disposed) return;
      const session = this.freshSession(emulator);
      if (!this.top) session.pause();
      if (attachTo) session.attach(attachTo);
      else {
        const { cols, rows } = emulator.fit();
        await session.open({ cols, rows, ...(repositoryId ? { repositoryId } : {}) });
      }
      this.fitAndResize();
      if (this.top) emulator.focus();
    } catch (error) {
      this.publish({ phase: 'error', message: error instanceof Error && error.message ? error.message : 'The terminal could not be opened.' });
    }
  }

  /** End the running shell. Throws when the close request failed, so the caller can say so. */
  async close(): Promise<void> {
    await this.session?.close();
  }

  /**
   * Let go of the shell without ending it: the read loop stops for good, the emulator is
   * released, and the shell stays running in the runner until it is closed, exits or expires,
   * so it can be re-attached later. A disposed controller is never reused.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.session?.dispose();
    this.session = undefined;
    this.emulator?.dispose();
    this.emulator = undefined;
    this.host.remove();
    this.mounts.length = 0;
    for (const resolve of this.mountWaiters.splice(0)) resolve();
    this.listeners.clear();
    notifyOwners();
  }
}

/**
 * Every controller of this page, by key. `ws:<workspaceId>` is the workspace's primary
 * controller, the one its cockpit Terminal tab shows; the dock adds `dock:<n>` controllers for
 * further shells. Keys never reach browser storage.
 */
const controllers = new Map<string, TerminalController>();
let extraControllers = 0;

/** Bumped whenever a controller starts or stops owning a shell, so views can re-check the owner. */
let ownersVersion = 0;
const ownerListeners = new Set<() => void>();
function notifyOwners() {
  ownersVersion += 1;
  for (const listener of ownerListeners) listener();
}

/** For `useSyncExternalStore`: re-render when any shell's owner changes. */
export function subscribeTerminalOwners(listener: () => void): () => void {
  ownerListeners.add(listener);
  return () => { ownerListeners.delete(listener); };
}

export const terminalOwnersVersion = (): number => ownersVersion;

const primaryKey = (workspaceId: string) => `ws:${workspaceId}`;

/** The workspace's primary controller, created on first use and kept for the life of the page. */
export function terminalController(workspaceId: string): TerminalController {
  const key = primaryKey(workspaceId);
  let controller = controllers.get(key);
  if (!controller) {
    controller = new TerminalController(workspaceId);
    controllers.set(key, controller);
  }
  return controller;
}

/** True for the controller the workspace's cockpit Terminal tab shows. */
export function isPrimaryController(controller: TerminalController): boolean {
  return controllers.get(primaryKey(controller.workspaceId)) === controller;
}

/** One more controller for the workspace, for a second shell beside the primary one. */
export function extraTerminalController(workspaceId: string, factory = (id: string) => new TerminalController(id)): TerminalController {
  const controller = factory(workspaceId);
  controllers.set(`dock:${++extraControllers}`, controller);
  return controller;
}

/**
 * The controller that is reading `terminalId` now, if any. A shell has at most one owner, so a
 * second view shows the owner's emulator instead of starting a second reader and writer.
 */
export function terminalOwner(terminalId: string): TerminalController | undefined {
  for (const controller of controllers.values()) if (controller.live && controller.terminalId === terminalId) return controller;
  return undefined;
}

/** Dispose an extra controller and forget it; the primary one stays for the cockpit tab. */
export function releaseController(controller: TerminalController): void {
  if (isPrimaryController(controller)) return;
  for (const [key, entry] of controllers) if (entry === controller) controllers.delete(key);
  controller.dispose();
}

/** Test seam: forget every controller. */
export function resetTerminalControllersForTests(): void {
  for (const controller of controllers.values()) controller.dispose();
  controllers.clear();
}
