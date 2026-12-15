import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/terminal/xterm', () => ({
  createEmulator: () => ({ cols: 80, rows: 24, write: vi.fn(), reset: vi.fn(), focus: vi.fn(), fit: vi.fn(() => ({ cols: 80, rows: 24 })), dispose: vi.fn() })
}));

const { extraTerminalController, resetTerminalControllersForTests, terminalController, terminalOwner } = await import('@/features/terminal/terminal-controller');
const { attachTerminal, detachDockTab, dockTabsSnapshot, openNewShell, resetDockTabsForTests, showDockRequest, tabShowing } = await import('./dock-tabs');
const { openTerminalDock, resetTerminalDockForTests, takeDockRequests } = await import('@/lib/terminal-dock');

const WS = 'ws_dockdockdockdockdock01';

/** The BFF as the terminal router answers it; reads park until aborted. */
function stubBff({ holdOpens = false } = {}) {
  const calls = { opens: [] as unknown[], reads: [] as string[], inFlight: 0, closes: [] as string[], releaseOpens: () => {} };
  const heldOpens: Array<() => void> = [];
  calls.releaseOpens = () => { for (const release of heldOpens.splice(0)) release(); };
  let next = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    const path = url.pathname.replace('/dashboard/api/v1', '');
    if (path === '/session') return Response.json({ csrfToken: 'csrf-fixture' });
    if (init.method === 'POST' && path === `/workspaces/${WS}/terminals`) {
      calls.opens.push(JSON.parse(String(init.body)));
      if (holdOpens) await new Promise<void>((resolve) => { heldOpens.push(resolve); });
      return Response.json({ data: { terminal: { terminalId: `term_new${++next}`, workspaceId: WS, status: 'running', cols: 80, rows: 24 } } });
    }
    if (path.endsWith('/output')) {
      calls.reads.push(path.split('/').at(-2) ?? '');
      calls.inFlight += 1;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { calls.inFlight -= 1; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
    }
    if (path.endsWith('/close')) {
      const terminalId = path.split('/').at(-2) ?? '';
      calls.closes.push(terminalId);
      return Response.json({ data: { terminal: { terminalId, workspaceId: WS, status: 'closed' } } });
    }
    return Response.json({ data: { terminal: { terminalId: path.split('/').at(-2), workspaceId: WS, status: 'running', cols: 80, rows: 24 } } });
  }));
  return calls;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Mount a tab's controller as the dock pane would. */
function show(tab: { controller: { mount: (element: HTMLElement, release: () => void, viewId: string) => () => void } }, viewId: string) {
  const element = document.createElement('div');
  document.body.append(element);
  return tab.controller.mount(element, () => {}, viewId);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  resetTerminalDockForTests();
  resetDockTabsForTests();
  resetTerminalControllersForTests();
  document.body.replaceChildren();
});

describe('dock tabs', () => {
  it('opens two tabs in one workspace: the primary controller first, then an extra one', async () => {
    const calls = stubBff();
    const first = openNewShell(WS);
    show(first, 'dock-1');
    await settle();
    expect(first.controller).toBe(terminalController(WS));
    const second = openNewShell(WS, 'api');
    show(second, 'dock-2');
    await settle();
    expect(second.controller).not.toBe(first.controller);
    expect(calls.opens).toEqual([{ cols: 80, rows: 24 }, { cols: 80, rows: 24, repositoryId: 'api' }]);
    expect(dockTabsSnapshot().tabs).toHaveLength(2);
    expect(dockTabsSnapshot().activeId).toBe(second.id);
  });

  it('attaches a terminal that another view reads by sharing its controller, never a second reader', async () => {
    const calls = stubBff();
    // The cockpit tab opened a shell on the primary controller and is showing it.
    const primary = terminalController(WS);
    const element = document.createElement('div');
    document.body.append(element);
    primary.mount(element, () => {}, 'cockpit');
    await primary.start();
    await settle();
    const terminalId = primary.terminalId!;
    expect(calls.inFlight).toBe(1);

    const tab = attachTerminal(WS, { terminalId, workspaceId: WS });
    expect(tab.controller).toBe(primary);
    show(tab, 'dock');
    await settle();
    expect(calls.inFlight).toBe(1);
    expect(calls.reads.filter((id) => id === terminalId).length).toBeGreaterThanOrEqual(1);
    // Asking again selects the same tab.
    expect(attachTerminal(WS, { terminalId, workspaceId: WS }).id).toBe(tab.id);
    expect(tabShowing(terminalId)?.id).toBe(tab.id);
  });

  it('detach keeps the shell running: no close call, the extra controller stops reading, the primary stays', async () => {
    const calls = stubBff();
    const first = openNewShell(WS);
    const leaveFirst = show(first, 'dock-1');
    const second = openNewShell(WS);
    const leaveSecond = show(second, 'dock-2');
    await settle();
    const secondId = second.controller.terminalId!;
    expect(terminalOwner(secondId)).toBe(second.controller);

    leaveSecond();
    detachDockTab(second.id);
    await settle();
    expect(calls.closes).toEqual([]);
    expect(terminalOwner(secondId)).toBeUndefined();
    expect(dockTabsSnapshot().tabs.map((tab) => tab.id)).toEqual([first.id]);
    expect(dockTabsSnapshot().activeId).toBe(first.id);

    leaveFirst();
    detachDockTab(first.id);
    await settle();
    expect(calls.closes).toEqual([]);
    // The primary controller keeps its paused shell for the cockpit tab: no reader, still owned.
    expect(terminalOwner(first.controller.terminalId!)).toBe(terminalController(WS));
    expect(calls.inFlight).toBe(0);
    expect(dockTabsSnapshot()).toEqual({ tabs: [], activeId: undefined });

    // After the dock let go of an extra shell, attaching it again re-attaches (replay from 0).
    const again = attachTerminal(WS, { terminalId: secondId, workspaceId: WS });
    show(again, 'dock-3');
    await settle();
    expect(again.controller).not.toBe(terminalController(WS));
    expect(again.controller.terminalId).toBe(secondId);
  });

  it('attaches one shell once when two requests arrive before its emulator loads: one tab, one reader', async () => {
    const calls = stubBff();
    const terminal = { terminalId: 'term_x', workspaceId: WS };
    const first = attachTerminal(WS, terminal);
    // The first attach claims the shell at once, before any view mounted.
    expect(terminalOwner('term_x')).toBe(first.controller);
    expect(tabShowing('term_x')?.id).toBe(first.id);
    const second = attachTerminal(WS, terminal);
    expect(second.id).toBe(first.id);
    show(first, 'dock-1');
    await settle();
    expect(dockTabsSnapshot().tabs).toHaveLength(1);
    expect(calls.reads).toEqual(['term_x']);
    expect(calls.inFlight).toBe(1);
  });

  it('turns two queued Open in dock requests for one shell into one tab before the dock loads', async () => {
    const calls = stubBff();
    openTerminalDock({ workspaceId: WS, terminalId: 'term_x' });
    openTerminalDock({ workspaceId: WS, terminalId: 'term_x' });
    for (const request of takeDockRequests()) showDockRequest(request);
    const [tab] = dockTabsSnapshot().tabs;
    expect(dockTabsSnapshot().tabs).toHaveLength(1);
    show(tab!, 'dock-1');
    await settle();
    expect(calls.reads).toEqual(['term_x']);
    expect(calls.inFlight).toBe(1);
  });

  it('turns two queued requests into one tab when the primary controller holds an ended earlier shell', async () => {
    const calls = stubBff();
    // The cockpit tab opened a shell on the primary controller, ended it, then unmounted.
    const primary = terminalController(WS);
    const element = document.createElement('div');
    document.body.append(element);
    const leaveCockpit = primary.mount(element, () => {}, 'cockpit');
    await primary.start();
    await settle();
    const oldId = primary.terminalId!;
    await primary.close();
    leaveCockpit();
    await settle();

    // Two Open in dock requests for another shell arrive before the dock pane mounts.
    showDockRequest({ workspaceId: WS, terminalId: 'term_x' });
    showDockRequest({ workspaceId: WS, terminalId: 'term_x' });
    expect(dockTabsSnapshot().tabs).toHaveLength(1);
    const [tab] = dockTabsSnapshot().tabs;
    show(tab!, 'dock-1');
    await settle();
    expect(calls.reads.filter((id) => id !== oldId)).toEqual(['term_x']);
    expect(calls.inFlight).toBe(1);
  });

  it('refuses a second controller attaching a shell another one is attaching, so the cockpit cannot add a reader', async () => {
    const calls = stubBff();
    const tab = attachTerminal(WS, { terminalId: 'term_x', workspaceId: WS });
    // The cockpit tab's Re-attach on another controller is a no-op while the dock owns the shell.
    const other = extraTerminalController(WS);
    show({ controller: other }, 'cockpit');
    await other.start({ terminalId: 'term_x', workspaceId: WS });
    expect(other.getSnapshot().phase).toBe('idle');
    expect(other.terminalId).toBeUndefined();
    show(tab, 'dock-1');
    await settle();
    expect(terminalOwner('term_x')).toBe(tab.controller);
    expect(calls.reads).toEqual(['term_x']);
  });

  it('detaching a new shell while its open is in flight keeps the shell running and attachable', async () => {
    const calls = stubBff({ holdOpens: true });
    const first = openNewShell(WS);
    show(first, 'dock-1');
    const second = openNewShell(WS);
    const leaveSecond = show(second, 'dock-2');
    await settle();
    expect(calls.opens).toHaveLength(2);
    leaveSecond();
    let released = false;
    const detached = detachDockTab(second.id).then(() => { released = true; });
    await settle();
    expect(released).toBe(false);
    expect(dockTabsSnapshot().tabs.map((tab) => tab.id)).toEqual([first.id]);

    calls.releaseOpens();
    await detached;
    // The shell was never ended, and the dock let go of it: the running list offers it again.
    expect(calls.closes).toEqual([]);
    const secondId = 'term_new2';
    expect(terminalOwner(secondId)).toBeUndefined();
    const again = attachTerminal(WS, { terminalId: secondId, workspaceId: WS });
    show(again, 'dock-3');
    await settle();
    expect(again.controller.terminalId).toBe(secondId);
    expect(calls.reads).toContain(secondId);
  });
});
