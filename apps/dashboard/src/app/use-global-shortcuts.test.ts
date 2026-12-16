import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { type ShortcutHandlers, useGlobalShortcuts } from './use-global-shortcuts';

function press(key: string, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function handlers(searchVisible: boolean): ShortcutHandlers {
  return { togglePalette: vi.fn(), toggleDock: vi.fn(), toggleSidebar: vi.fn(), focusSearch: vi.fn(() => searchVisible) };
}

describe('useGlobalShortcuts', () => {
  it('consumes `/` only when a search box took focus', () => {
    const visible = handlers(true);
    const { unmount } = renderHook(() => useGlobalShortcuts(visible));
    expect(press('/').defaultPrevented).toBe(true);
    unmount();

    const hidden = handlers(false);
    renderHook(() => useGlobalShortcuts(hidden));
    const event = press('/');
    expect(hidden.focusSearch).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(false);
  });

  it('ignores every shortcut inside a terminal', () => {
    const all = handlers(true);
    renderHook(() => useGlobalShortcuts(all));
    const terminal = document.createElement('div');
    terminal.setAttribute('data-terminal', '');
    const input = document.createElement('textarea');
    terminal.append(input);
    document.body.append(terminal);
    press('/', input);
    press('[', input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(all.toggleDock).not.toHaveBeenCalled();
    expect(all.focusSearch).not.toHaveBeenCalled();
    expect(all.toggleSidebar).not.toHaveBeenCalled();
    expect(all.togglePalette).not.toHaveBeenCalled();
    terminal.remove();
  });

  it('toggles the terminal dock with Ctrl+Shift+Backquote, also from a text field, and no near-miss chord', () => {
    const all = handlers(true);
    renderHook(() => useGlobalShortcuts(all));
    const input = document.createElement('input');
    document.body.append(input);
    const chord = (init: KeyboardEventInit, target: EventTarget = document.body) => {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event;
    };
    // The shifted character differs by layout; the key position decides.
    expect(chord({ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(chord({ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }, input).defaultPrevented).toBe(true);
    expect(all.toggleDock).toHaveBeenCalledTimes(2);
    // Ctrl+` (no Shift), Cmd+Shift+` (window cycling on macOS), Ctrl+Alt+Shift+`, and a plain backtick stay with the browser or the page.
    chord({ key: '`', code: 'Backquote', ctrlKey: true });
    chord({ key: '~', code: 'Backquote', metaKey: true, shiftKey: true });
    chord({ key: '~', code: 'Backquote', ctrlKey: true, altKey: true, shiftKey: true });
    chord({ key: '`', code: 'Backquote' });
    expect(all.toggleDock).toHaveBeenCalledTimes(2);
    // Neither the palette nor the sidebar shortcut reacts to the dock chord.
    expect(all.togglePalette).not.toHaveBeenCalled();
    expect(all.toggleSidebar).not.toHaveBeenCalled();
    input.remove();
  });
});
