import { useRouterState } from '@tanstack/react-router';
import { BotMessageSquareIcon, CommandIcon, LogOutIcon, MenuIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, PictureInPicture2Icon, SquareTerminalIcon, XIcon } from 'lucide-react';
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ClassicDashboardLink } from '@/components/feedback/classic-dashboard-link';
import { NavProgress } from '@/components/feedback/nav-progress';
import { DisplayNameChip } from '@/components/layouts/display-name-chip';
import { DisplayPreferencesButton } from '@/components/layouts/display-preferences-button';
import { PageHeader } from '@/components/layouts/page-header';
import { SessionEndedBanner } from '@/components/layouts/session-ended-banner';
import { SidebarNav } from '@/components/layouts/sidebar-nav';
import { SidebarVersion } from '@/components/layouts/sidebar-version';
import { ThemeToggle } from '@/components/layouts/theme-toggle';
import { WorkspaceFilter } from '@/components/layouts/workspace-filter';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { usePreferences } from '@/lib/preferences';
import { rememberWorkspace } from '@/lib/recent-workspaces';
import { DOCK_SHORTCUT_LABEL, dockSnapshot, subscribeDock, toggleTerminalDock } from '@/lib/terminal-dock';
import { useOpenedOnce } from '@/lib/use-opened-once';
import { cn } from '@/lib/utils';
import { documentTitle, PRODUCT_NAME } from './page-registry';
import { useCurrentPage } from './route-identity';
import { useGlobalShortcuts } from './use-global-shortcuts';

const CommandPalette = lazy(() => import('@/components/layouts/command-palette'));
const loadDrawer = () => import('@/components/layouts/mobile-nav-drawer');
const MobileNavDrawer = lazy(loadDrawer);
const loadAssistant = () => import('@/features/assistant/dewee-webchat');
const DeweeAssistant = lazy(loadAssistant);
// The dock, its terminal controller and xterm load on first use; the shell keeps only the button.
const loadDock = () => import('@/features/terminal-dock/terminal-dock');
const TerminalDock = lazy(loadDock);

/**
 * Persistent frame: skip link, collapsible sidebar (a drawer on small screens), top bar,
 * page header, routed content and footer. Every piece of page identity — `aria-current`,
 * breadcrumb, `<h1>`, primary action, `document.title` and the content frame's
 * `data-page-id` — comes from one `useCurrentPage()` read of the committed route match.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const current = useCurrentPage();
  const { page, navId, detail } = current;
  const [preferences, updatePreferences] = usePreferences();
  const collapsed = preferences.sidebar === 'collapsed';
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerMounted = useOpenedOnce(drawerOpen);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteLoaded, setPaletteLoaded] = useState(false);
  // Each click toggles the assistant; the widget and its chunk load on the first one only.
  // Docked, the click also shows or hides the pane, which stays mounted while hidden so the
  // conversation survives; floating, the widget toggles its own popup.
  const docked = preferences.assistantLayout === 'docked';
  const [assistantSignal, setAssistantSignal] = useState(0);
  const [paneOpen, setPaneOpen] = useState(false);
  const [paneHost, setPaneHost] = useState<HTMLDivElement | null>(null);
  const toggleAssistant = useCallback(() => {
    setAssistantSignal((count) => count + 1);
    if (docked) setPaneOpen((open) => !open);
  }, [docked]);
  // Docking from the preferences dialog shows the pane at once if the assistant is in use.
  const [dockedSeen, setDockedSeen] = useState(docked);
  if (dockedSeen !== docked) {
    setDockedSeen(docked);
    setPaneOpen(docked && assistantSignal > 0);
  }
  const dock = useSyncExternalStore(subscribeDock, dockSnapshot);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pathname = useRouterState({ select: (state) => state.matches[state.matches.length - 1]?.pathname ?? '' });

  useLayoutEffect(() => { document.title = documentTitle(page, detail); }, [page, detail]);
  useEffect(() => { if (page?.id === 'workspace' && detail) rememberWorkspace(detail); }, [page?.id, detail]);

  // Move focus to the new page's heading after an in-app navigation (not on first load and
  // not for search-param-only changes such as typing in a filter).
  const previousPath = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousPath.current;
    previousPath.current = pathname;
    if (previous === undefined || previous === pathname) return;
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.closest('[role="dialog"]')) return;
    (headingRef.current ?? document.getElementById('main-content'))?.focus({ preventScroll: true });
  }, [pathname]);

  const toggleSidebar = useCallback(() => updatePreferences({ sidebar: collapsed ? 'expanded' : 'collapsed' }), [collapsed, updatePreferences]);
  const openPalette = useCallback((open: boolean) => { if (open) setPaletteLoaded(true); setPaletteOpen(open); }, []);
  const shortcuts = useMemo(() => ({
    togglePalette: () => { setPaletteLoaded(true); setPaletteOpen((open) => !open); },
    toggleDock: toggleTerminalDock,
    toggleSidebar,
    // The search box is hidden on small screens; then `/` stays an ordinary key.
    focusSearch: () => {
      const input = searchRef.current;
      if (!input || input.getClientRects().length === 0) return false;
      input.focus();
      return true;
    }
  }), [toggleSidebar]);
  useGlobalShortcuts(shortcuts);

  return (
    <div className="flex min-h-dvh bg-background">
      <a
        href="#main-content"
        className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <aside
        aria-label="Sidebar"
        data-collapsed={collapsed || undefined}
        className={cn('sticky top-0 hidden h-dvh shrink-0 border-r bg-surface transition-[width] duration-(--motion-base) md:flex md:flex-col', collapsed ? 'w-14' : 'w-60')}
      >
        <div className={cn('flex h-14 items-center gap-2 border-b px-4', collapsed && 'justify-center px-0')}>
          <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-md bg-primary text-xs font-bold text-primary-foreground">CH</span>
          <span className={cn('text-sm font-semibold tracking-tight', collapsed && 'sr-only')}>{PRODUCT_NAME}</span>
        </div>
        <SidebarNav currentId={navId} pageId={page?.id} collapsed={collapsed} />
        <div className={cn('flex items-center gap-2 border-t p-2', collapsed ? 'justify-center' : 'justify-between')}>
          <SidebarVersion collapsed={collapsed} />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="size-8" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-keyshortcuts="[" aria-expanded={!collapsed} onClick={toggleSidebar}>
                {collapsed ? <PanelLeftOpenIcon aria-hidden="true" /> : <PanelLeftCloseIcon aria-hidden="true" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">{collapsed ? 'Expand sidebar' : 'Collapse sidebar'} ([)</TooltipContent>
          </Tooltip>
        </div>
      </aside>
      {drawerMounted ? (
        <Suspense fallback={null}><MobileNavDrawer open={drawerOpen} onOpenChange={setDrawerOpen} currentId={navId} pageId={page?.id} /></Suspense>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex h-14 items-center justify-between gap-2 border-b bg-background/95 px-gutter backdrop-blur">
          <div className="flex min-w-0 items-center gap-2">
            <Button variant="ghost" size="icon" className="size-8 md:hidden" aria-label="Open navigation" aria-haspopup="dialog" aria-expanded={drawerOpen} onPointerEnter={() => { void loadDrawer(); }} onClick={() => setDrawerOpen(true)}>
              <MenuIcon aria-hidden="true" />
            </Button>
            <span className="truncate text-sm font-semibold md:hidden">{PRODUCT_NAME}</span>
            <WorkspaceFilter inputRef={searchRef} />
          </div>
          <div className="flex items-center gap-1">
            <Button variant="outline" size="sm" className="gap-1.5 text-muted-foreground" aria-keyshortcuts="Control+K Meta+K" aria-haspopup="dialog" onClick={() => openPalette(true)}>
              <CommandIcon aria-hidden="true" />
              <span className="sr-only lg:not-sr-only">Search</span><span className="sr-only"> pages and commands</span>
              <kbd aria-hidden="true" className="hidden rounded border px-1 font-mono text-[0.625rem] lg:inline">Ctrl K</kbd>
            </Button>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label="Assistant"
                  {...(docked ? { 'aria-expanded': paneOpen, 'aria-controls': 'assistant-pane' } : { 'aria-haspopup': 'dialog' as const })}
                  data-testid="assistant-trigger"
                  onPointerEnter={() => { void loadAssistant(); }}
                  onClick={toggleAssistant}
                >
                  <BotMessageSquareIcon aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Assistant: ask, navigate, prepare changes you confirm</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  id="terminal-dock-trigger"
                  variant="ghost"
                  size="icon"
                  className="size-8"
                  aria-label="Terminal dock"
                  aria-expanded={dock.open}
                  {...(dock.loaded ? { 'aria-controls': 'terminal-dock' } : {})}
                  aria-keyshortcuts="Control+Shift+Backquote"
                  onPointerEnter={() => { void loadDock(); }}
                  onClick={toggleTerminalDock}
                >
                  <SquareTerminalIcon aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Workspace terminals ({DOCK_SHORTCUT_LABEL}); hiding keeps them running</TooltipContent>
            </Tooltip>
            {/* On phones the theme control moves into the navigation drawer, so the header keeps room for the product name. */}
            <div className="hidden sm:contents"><ThemeToggle /></div>
            <DisplayPreferencesButton />
            <DisplayNameChip current={page?.id === 'profile'} />
          </div>
          <NavProgress />
        </header>
        <SessionEndedBanner />
        <main id="main-content" tabIndex={-1} className="flex-1 px-gutter py-6 outline-none">
          <div className="mx-auto grid max-w-6xl gap-(--stack-gap)" data-page-id={page?.id ?? 'not-found'} data-testid="page-frame">
            {page ? <PageHeader current={{ ...current, page }} headingRef={headingRef} /> : null}
            {children}
          </div>
        </main>
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t px-gutter py-3 text-xs text-muted-foreground">
          <ClassicDashboardLink className="underline-offset-4 hover:text-foreground hover:underline">Use classic Dashboard</ClassicDashboardLink>
          <a href="/cdn-cgi/access/logout" className="inline-flex items-center gap-1 underline-offset-4 hover:text-foreground hover:underline">
            <LogOutIcon className="size-3.5" aria-hidden="true" />Sign out
          </a>
        </footer>
        {dock.loaded ? <Suspense fallback={null}><TerminalDock /></Suspense> : null}
      </div>
      {paletteLoaded ? (
        <Suspense fallback={null}>
          <CommandPalette open={paletteOpen} onOpenChange={openPalette} onToggleSidebar={toggleSidebar} onOpenAssistant={toggleAssistant} />
        </Suspense>
      ) : null}
      {docked ? (
        <aside
          id="assistant-pane"
          aria-label="Assistant"
          hidden={!paneOpen}
          data-testid="assistant-pane"
          onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) setPaneOpen(false); }}
          className="fixed inset-0 z-50 flex flex-col bg-background lg:sticky lg:top-0 lg:z-auto lg:h-dvh lg:w-[min(28rem,38vw)] lg:shrink-0 lg:border-l"
        >
          <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b px-3">
            <h2 className="text-sm font-semibold">Assistant</h2>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="icon" className="size-8" aria-label="Undock assistant" title="Undock assistant" onClick={() => updatePreferences({ assistantLayout: 'floating' })}>
                <PictureInPicture2Icon aria-hidden="true" />
              </Button>
              <Button variant="ghost" size="icon" className="size-8" aria-label="Close assistant pane" title="Close assistant pane" onClick={() => setPaneOpen(false)}>
                <XIcon aria-hidden="true" />
              </Button>
            </div>
          </div>
          <div ref={setPaneHost} className="flex min-h-0 flex-1 flex-col" />
        </aside>
      ) : null}
      {assistantSignal > 0 ? (
        <Suspense fallback={null}><DeweeAssistant openSignal={assistantSignal} layout={preferences.assistantLayout} paneHost={docked ? paneHost : null} paneOpen={docked && paneOpen} /></Suspense>
      ) : null}
    </div>
  );
}
