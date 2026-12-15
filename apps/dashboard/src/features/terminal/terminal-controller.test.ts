import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalClient, TerminalView } from './terminal-protocol';

// The emulator is a fake: these tests are about which view holds it, who reads and who resizes.
const emulators: Array<{ fit: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> }> = [];
vi.mock('./xterm', () => ({
  createEmulator: () => {
    const emulator = { cols: 80, rows: 24, write: vi.fn(), reset: vi.fn(), focus: vi.fn(), fit: vi.fn(() => ({ cols: 80, rows: 24 })), dispose: vi.fn() };
    emulators.push(emulator);
    return emulator;
  }
}));

const {
  extraTerminalController, isPrimaryController, releaseController, resetTerminalControllersForTests, TerminalController, terminalController, terminalOwner
} = await import('./terminal-controller');

const view = (terminalId: string, status = 'running'): TerminalView => ({ terminalId, workspaceId: 'ws_1', status, cols: 80, rows: 24 });

/** A runner whose reads park until aborted, so the number in flight is the number of readers. */
function fakeClient(terminalId = 'term_1') {
  const calls = { open: 0, reads: 0, inFlight: 0, resize: [] as string[], close: [] as string[] };
  const client: TerminalClient = {
    open: async () => { calls.open += 1; return { data: { terminal: view(terminalId) } }; },
    read: (_id, _cursor, _wait, signal) => {
      calls.reads += 1;
      calls.inFlight += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { calls.inFlight -= 1; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
    },
    input: async () => ({ data: { terminal: view(terminalId) } }),
    resize: async (id, cols, rows) => { calls.resize.push(`${id}:${cols}x${rows}`); return { data: { terminal: view(terminalId) } }; },
    close: async (id) => { calls.close.push(id); return { data: { terminal: view(id, 'closed') } }; }
  };
  return { client, calls };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function container() {
  const element = document.createElement('div');
  document.body.append(element);
  return element;
}

beforeEach(() => {
  emulators.length = 0;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  resetTerminalControllersForTests();
  document.body.replaceChildren();
});

describe('TerminalController views', () => {
  it('shows the emulator in the newest view only, and hands it back when that view leaves', async () => {
    const { client, calls } = fakeClient();
    const controller = new TerminalController('ws_1', client, 1_000);
    const cockpit = container();
    const dock = container();
    const leaveCockpit = controller.mount(cockpit, () => {}, 'cockpit');
    await controller.start();
    await flush();
    expect(controller.getSnapshot()).toMatchObject({ phase: 'running', shownIn: 'cockpit' });
    expect(calls.inFlight).toBe(1);

    const leaveDock = controller.mount(dock, () => {}, 'dock');
    await flush();
    expect(controller.host.parentElement).toBe(dock);
    expect(controller.getSnapshot().shownIn).toBe('dock');
    // One shell, one reader: moving between views never starts a second long-poll.
    expect(calls.inFlight).toBeLessThanOrEqual(1);

    controller.showIn('cockpit');
    expect(controller.host.parentElement).toBe(cockpit);
    controller.showIn('dock');

    leaveDock();
    await flush();
    expect(controller.host.parentElement).toBe(cockpit);
    expect(controller.getSnapshot().shownIn).toBe('cockpit');
    expect(calls.inFlight).toBe(1);

    leaveCockpit();
    await flush();
    // No view left: the read loop pauses, the shell keeps running, nothing was closed.
    expect(controller.host.isConnected).toBe(false);
    expect(controller.getSnapshot()).toMatchObject({ phase: 'running', shownIn: undefined });
    expect(calls.inFlight).toBe(0);
    expect(calls.close).toEqual([]);
    expect(calls.open).toBe(1);
  });

  it('waits for a view before it opens the emulator, so a shell started from a hidden dock opens once shown', async () => {
    const { client, calls } = fakeClient();
    const controller = new TerminalController('ws_1', client, 1_000);
    const started = controller.start();
    await flush();
    expect(emulators).toHaveLength(0);
    expect(calls.open).toBe(0);
    controller.mount(container(), () => {}, 'dock');
    await started;
    expect(emulators).toHaveLength(1);
    expect(calls.open).toBe(1);
  });

  it('dispose stops reading and releases the emulator without ending the shell', async () => {
    const { client, calls } = fakeClient();
    const controller = new TerminalController('ws_1', client, 1_000);
    controller.mount(container(), () => {}, 'dock');
    await controller.start();
    await flush();
    expect(calls.inFlight).toBe(1);
    controller.dispose();
    await flush();
    expect(calls.inFlight).toBe(0);
    expect(calls.close).toEqual([]);
    expect(emulators[0]!.dispose).toHaveBeenCalledOnce();
    expect(controller.live).toBe(false);
  });
});

describe('controller registry', () => {
  it('keeps one primary controller per workspace and never releases it', () => {
    const primary = terminalController('ws_1');
    expect(terminalController('ws_1')).toBe(primary);
    expect(isPrimaryController(primary)).toBe(true);
    releaseController(primary);
    expect(terminalController('ws_1')).toBe(primary);
  });

  it('names the live owner of a terminal, and forgets a released extra controller', async () => {
    const { client } = fakeClient('term_extra');
    const extra = extraTerminalController('ws_1', (id) => new TerminalController(id, client, 1_000));
    expect(isPrimaryController(extra)).toBe(false);
    extra.mount(container(), () => {}, 'dock');
    await extra.start();
    await flush();
    expect(terminalOwner('term_extra')).toBe(extra);
    expect(terminalOwner('term_other')).toBeUndefined();
    releaseController(extra);
    expect(terminalOwner('term_extra')).toBeUndefined();
  });

  it('does not count an ended shell as owned', async () => {
    const { client } = fakeClient('term_done');
    const extra = extraTerminalController('ws_1', (id) => new TerminalController(id, client, 1_000));
    extra.mount(container(), () => {}, 'dock');
    await extra.start();
    await flush();
    await extra.close();
    expect(extra.getSnapshot().phase).toBe('closed');
    expect(terminalOwner('term_done')).toBeUndefined();
  });
});
