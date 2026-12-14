import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/terminal/xterm', () => ({
  createEmulator: () => ({ cols: 80, rows: 24, write: vi.fn(), reset: vi.fn(), focus: vi.fn(), fit: vi.fn(() => ({ cols: 80, rows: 24 })), dispose: vi.fn() })
}));

const { resetTerminalControllersForTests, terminalController, terminalOwner } = await import('@/features/terminal/terminal-controller');
const { attachTerminal, detachDockTab, dockTabsSnapshot, openNewShell, resetDockTabsForTests, tabShowing } = await import('./dock-tabs');

const WS = 'ws_dockdockdockdockdock01';

/** The BFF as the terminal router answers it; reads park until aborted. */
function stubBff() {
  const calls = { opens: [] as unknown[], reads: [] as string[], inFlight: 0, closes: [] as string[] };
  let next = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    const path = url.pathname.replace('/dashboard/api/v1', '');
    if (path === '/session') return Response.json({ csrfToken: 'csrf-fixture' });
    if (init.method === 'POST' && path === `/workspaces/${WS}/terminals`) {
      calls.opens.push(JSON.parse(String(init.body)));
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
});
