import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { StatusBadge } from '@/components/data/status-badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/components/ui/toast-store';
import { isPrimaryController } from '@/features/terminal/terminal-controller';
import { PHASE_TONE } from '@/features/terminal/terminal-model';
import { terminalStatusDetail, terminalStatusLabel } from '@/features/terminal/terminal-protocol';
import { mutationErrorText } from '@/lib/bff-mutation';
import { bffKey, bffPath } from '@/lib/bff-query';
import { hideTerminalDock } from '@/lib/terminal-dock';
import { detachDockTab, type DockTab } from './dock-tabs';

/**
 * One dock tab: the shell's truthful status, its actions and the emulator. The pane mounts the
 * tab's controller while the dock shows it; hiding the dock or choosing another tab unmounts it,
 * which pauses the read loop and keeps the shell running.
 *
 * - Detach drops the tab and keeps the shell running (it is listed again under Running).
 * - Close ends the shell after the shared confirmation; only Close (or New session after an
 *   end) changes what runs.
 * - Full page opens the workspace's Terminal tab, which shows this same shell when the tab
 *   uses the workspace's primary controller; the dock hides so the shell moves there.
 */
export function DockPane({ tab, label, labelledBy, panelId }: { tab: DockTab; label: string; labelledBy: string; panelId: string }) {
  const { controller } = tab;
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const viewId = useId();
  const surface = useRef<HTMLDivElement>(null);
  const firstAction = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const running = state.phase === 'running';
  const live = running || state.phase === 'connecting' || state.starting;
  const primary = isPrimaryController(controller);
  const elsewhere = state.shownIn !== undefined && state.shownIn !== viewId;

  useEffect(() => {
    const container = surface.current;
    if (!container) return undefined;
    return controller.mount(container, () => firstAction.current?.focus(), viewId);
  }, [controller, viewId]);

  const refreshLists = () => {
    void queryClient.invalidateQueries({ queryKey: bffKey('/terminals', {}) });
    void queryClient.invalidateQueries({ queryKey: bffKey(`${bffPath('workspaces', tab.workspaceId)}/terminals`, {}) });
  };

  return (
    <div id={panelId} role="tabpanel" aria-labelledby={labelledBy} className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-2 text-sm" data-testid="dock-terminal-status">
          <StatusBadge status={state.phase} tone={PHASE_TONE[state.phase]} label={terminalStatusLabel(state)} />
          <span className="min-w-0 text-muted-foreground">{state.interrupted ? state.message : terminalStatusDetail(state)}</span>
        </p>
        <div className="flex flex-wrap gap-2">
          {primary
            ? (
              <Button
                ref={firstAction}
                size="sm"
                variant="outline"
                onClick={() => {
                  hideTerminalDock();
                  void navigate({ to: '/workspaces/$workspaceId/$tab', params: { workspaceId: tab.workspaceId, tab: 'terminal' }, search: tab.repositoryId ? { repository: tab.repositoryId } : {} });
                }}
              >
                Full page<span className="sr-only"> for {label}</span>
              </Button>
            )
            : null}
          <Button ref={primary ? undefined : firstAction} size="sm" variant="outline" onClick={() => { void detachDockTab(tab.id).then(refreshLists); }}>
            Detach<span className="sr-only"> {label}; the shell keeps running</span>
          </Button>
          {live
            ? <Button size="sm" variant="destructive" disabled={!running} onClick={() => setConfirming(true)}>Close<span className="sr-only"> {label}</span></Button>
            : <Button size="sm" onClick={() => { void controller.start(undefined, tab.repositoryId ? { repositoryId: tab.repositoryId } : {}).then(refreshLists); }}>New session</Button>}
        </div>
      </div>
      {elsewhere
        ? (
          <p className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm" data-testid="dock-shown-elsewhere">
            <span className="text-muted-foreground">This terminal is shown in the workspace&apos;s Terminal tab. Its output and keys go there.</span>
            <Button size="sm" variant="outline" onClick={() => controller.showIn(viewId)}>Show here</Button>
          </p>
        )
        : null}
      <div
        ref={surface}
        data-terminal=""
        role="group"
        aria-label={`Terminal ${label}`}
        hidden={elsewhere}
        onClick={() => controller.focus()}
        className="min-h-0 flex-1 overflow-hidden rounded-md border bg-surface p-2"
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Close this terminal?"
        description="The shell and every process it started end now. Unsaved work in that shell is lost; the workspace itself is unchanged."
        target={controller.terminalId ?? ''}
        confirmLabel="Close terminal"
        pendingLabel="Closing…"
        onConfirm={async () => {
          await controller.close();
          refreshLists();
          toast({ title: 'Terminal closed.', variant: 'success' });
        }}
        onError={(error) => toast({ title: 'The terminal was not closed', description: mutationErrorText(error), variant: 'destructive' })}
      />
    </div>
  );
}
