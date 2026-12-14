import { useQuery } from '@tanstack/react-query';
import { Maximize2Icon, Minimize2Icon, PlusIcon, XIcon } from 'lucide-react';
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { isInTerminal } from '@/app/use-global-shortcuts';
import { cn } from '@/lib/utils';
import { DOCK_SHORTCUT_LABEL, dockSnapshot, hideTerminalDock, subscribeDock, takeDockRequests } from '@/lib/terminal-dock';
import { activeWorkspacesOf, DockLauncher, dockWorkspacesQuery, workspaceLabel } from './dock-launcher';
import { DockPane } from './dock-pane';
import { type DockTab, dockTabsSnapshot, selectDockTab, showDockLauncher, showDockRequest, subscribeDockTabs } from './dock-tabs';

const MIN_HEIGHT = 200;
const STEP = 32;
const maxHeight = () => Math.max(MIN_HEIGHT, Math.round(window.innerHeight * 0.85));
const clamp = (height: number) => Math.min(maxHeight(), Math.max(MIN_HEIGHT, Math.round(height)));
const TRIGGER_ID = 'terminal-dock-trigger';

function focusTrigger() {
  document.getElementById(TRIGGER_ID)?.focus();
}

/** Tab names: the workspace label, numbered when one workspace has several tabs. */
function tabLabels(tabs: readonly DockTab[], name: (workspaceId: string) => string): Map<string, string> {
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const tab of tabs) {
    const count = (seen.get(tab.workspaceId) ?? 0) + 1;
    seen.set(tab.workspaceId, count);
    labels.set(tab.id, count > 1 ? `${name(tab.workspaceId)} (${count})` : name(tab.workspaceId));
  }
  return labels;
}

/**
 * The persistent terminal dock (Classic #426, React #701). The shell mounts it once, outside the
 * routed content, the first time it opens, and keeps it mounted: a route change never unmounts a
 * tab or closes a shell, and hiding only unmounts the emulator views, so their read loops pause
 * and no request runs for a hidden dock. Only the selected tab's pane is mounted, which with the
 * cockpit Terminal tab keeps this page at two terminal long-polls at most.
 */
export default function TerminalDock() {
  const dock = useSyncExternalStore(subscribeDock, dockSnapshot);
  const { tabs, activeId } = useSyncExternalStore(subscribeDockTabs, dockTabsSnapshot);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(() => clamp(Math.min(360, window.innerHeight * 0.45)));
  const drag = useRef<{ startY: number; startHeight: number } | undefined>(undefined);
  const region = useRef<HTMLElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const workspaces = activeWorkspacesOf(useQuery({ ...dockWorkspacesQuery, enabled: dock.open }).data);
  const labels = tabLabels(tabs, (workspaceId) => workspaceLabel(workspaceId, workspaces));
  const active = tabs.find((tab) => tab.id === activeId);

  // Requests from the Terminal Hub and the cockpit tab: show the tab already reading that shell,
  // or attach it (the server checks the workspace and terminal on the first read). A request
  // never opens a new shell by itself.
  useEffect(() => {
    if (!dock.open) return;
    for (const request of takeDockRequests()) showDockRequest(request);
  }, [dock.open, dock.requests]);

  // Opening moves focus into the dock. Hiding, by any route (the X button, Escape, the shortcut
  // or the command palette), leaves the full-window mode and, when focus was inside the dock or
  // fell to the page, returns it to the header button.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (dock.open && !wasOpen.current) region.current?.focus({ preventScroll: true });
    if (!dock.open && wasOpen.current) {
      setExpanded(false);
      const focused = document.activeElement;
      if (!focused || focused === document.body || region.current?.contains(focused)) focusTrigger();
    }
    wasOpen.current = dock.open;
  }, [dock.open]);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // Escape belongs to the shell inside a terminal, and to a dialog the dock opened.
    if (event.key !== 'Escape' || event.defaultPrevented || isInTerminal(event.target) || !region.current?.contains(event.target as Node)) return;
    event.preventDefault();
    hideTerminalDock();
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const keys: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 };
    if (!(event.key in keys)) return;
    event.preventDefault();
    const next = tabs[(keys[event.key]! + tabs.length) % tabs.length];
    if (!next) return;
    selectDockTab(next.id);
    tabRefs.current.get(next.id)?.focus();
  }

  function onResizeKey(event: KeyboardEvent<HTMLDivElement>) {
    const next = { ArrowUp: height + STEP, ArrowDown: height - STEP, Home: MIN_HEIGHT, End: maxHeight() }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setHeight(clamp(next));
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    drag.current = { startY: event.clientY, startHeight: height };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (drag.current) setHeight(clamp(drag.current.startHeight + drag.current.startY - event.clientY));
  }

  return (
    <section
      ref={region}
      id="terminal-dock"
      aria-labelledby="terminal-dock-heading"
      tabIndex={-1}
      hidden={!dock.open}
      data-expanded={expanded || undefined}
      data-testid="terminal-dock"
      onKeyDown={onKeyDown}
      style={expanded ? undefined : { height }}
      className={cn('flex flex-col border-t bg-background shadow-lg outline-none', expanded ? 'fixed inset-0 z-50' : 'sticky bottom-0 z-30')}
    >
      {expanded
        ? null
        : (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize terminal dock"
            aria-valuemin={MIN_HEIGHT}
            aria-valuemax={maxHeight()}
            aria-valuenow={height}
            tabIndex={0}
            onKeyDown={onResizeKey}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={() => { drag.current = undefined; }}
            onPointerCancel={() => { drag.current = undefined; }}
            className="h-2 shrink-0 cursor-row-resize touch-none bg-border/40 hover:bg-border focus-visible:bg-ring focus-visible:outline-none"
          />
        )}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5">
        <h2 id="terminal-dock-heading" className="text-sm font-semibold">Terminals</h2>
        <div role="tablist" aria-label="Open terminals" className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {tabs.map((tab, index) => (
            <button
              key={tab.id}
              ref={(element) => { if (element) tabRefs.current.set(tab.id, element); else tabRefs.current.delete(tab.id); }}
              id={`${tab.id}-tab`}
              type="button"
              role="tab"
              aria-selected={tab.id === activeId}
              aria-controls={dock.open && tab.id === activeId ? `${tab.id}-panel` : undefined}
              tabIndex={tab.id === activeId || (!active && index === 0) ? 0 : -1}
              onClick={() => selectDockTab(tab.id)}
              onKeyDown={(event) => onTabKey(event, index)}
              className={cn('shrink-0 truncate rounded-md px-2.5 py-1 text-sm max-w-56', tab.id === activeId ? 'bg-accent font-medium text-accent-foreground' : 'text-muted-foreground hover:bg-accent/60')}
            >
              {labels.get(tab.id)}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <Button size="sm" variant={active ? 'ghost' : 'secondary'} aria-pressed={!active} onClick={showDockLauncher}>
            <PlusIcon aria-hidden="true" />New or attach
          </Button>
          <Button variant="ghost" size="icon" className="size-8" aria-pressed={expanded} aria-label={expanded ? 'Restore terminal dock size' : 'Expand terminal dock to the full window'} title={expanded ? 'Restore' : 'Expand'} onClick={() => setExpanded((value) => !value)}>
            {expanded ? <Minimize2Icon aria-hidden="true" /> : <Maximize2Icon aria-hidden="true" />}
          </Button>
          <Button variant="ghost" size="icon" className="size-8" aria-label="Hide terminal dock" aria-keyshortcuts="Control+Shift+Backquote" title={`Hide (${DOCK_SHORTCUT_LABEL}); shells keep running`} onClick={hideTerminalDock}>
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col p-3">
        {dock.open
          ? active
            ? <DockPane key={active.id} tab={active} label={labels.get(active.id) ?? ''} labelledBy={`${active.id}-tab`} panelId={`${active.id}-panel`} />
            : <DockLauncher tabs={tabs} onOpened={(tab) => selectDockTab(tab.id)} />
          : null}
      </div>
    </section>
  );
}
