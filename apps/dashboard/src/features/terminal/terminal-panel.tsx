import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Section } from '@/components/data/section';
import { StatusBadge } from '@/components/data/status-badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/components/ui/toast-store';
import { bffKey, bffPath, bffQuery } from '@/lib/bff-query';
import { mutationErrorText } from '@/lib/bff-mutation';
import { openTerminalDock } from '@/lib/terminal-dock';
import { subscribeTerminalOwners, terminalController, terminalOwner, terminalOwnersVersion } from './terminal-controller';
import { PHASE_TONE, terminalAge, terminalIdleExpiry, terminalSize, terminalsOf } from './terminal-model';
import { TERMINAL_RELEASE_SHORTCUT, terminalStatusDetail, terminalStatusLabel, type TerminalView } from './terminal-protocol';

type Pending = 'close' | 'new' | undefined;

/**
 * The cockpit Terminal tab. Visiting it never starts a shell: the emulator loads only when the
 * operator opens a new session or re-attaches a running one. The session belongs to the
 * workspace's app-level controller, so leaving the tab keeps the shell running and returning
 * shows the same emulator again with output continuing where it stopped. Only Close (or New
 * session, which closes the running shell first, after a confirmation) ends a session.
 *
 * The surface carries `data-terminal`, so global shortcuts ignore keys typed into the shell;
 * Ctrl+Shift+F6 moves focus out to the New session button. In a multi-repository workspace a
 * new session starts in the selected checkout (`repositoryId`); re-attaching keeps the shell's own.
 *
 * The terminal dock can show the same controller. Only the view mounted last holds the emulator;
 * the other says where the shell is shown and offers Show here, so one shell never has two
 * readers or resizers. A running terminal that a dock tab reads is offered as Show in dock
 * instead of a second re-attach.
 */
export function TerminalPanel({ workspaceId, repositoryId = '' }: { workspaceId: string; repositoryId?: string }) {
  const controller = terminalController(workspaceId);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  // Re-render when any controller (a dock tab) starts or stops owning a shell, so each offer
  // says Show in dock or Re-attach as it is now.
  useSyncExternalStore(subscribeTerminalOwners, terminalOwnersVersion);
  const listPath = `${bffPath('workspaces', workspaceId)}/terminals`;
  const list = useQuery(bffQuery<unknown>(listPath, {}));
  const queryClient = useQueryClient();
  const surface = useRef<HTMLDivElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const viewId = useId();
  const [pending, setPending] = useState<Pending>();
  const started = state.phase !== 'idle';
  const running = state.phase === 'running';

  useEffect(() => {
    const container = surface.current;
    if (!container) return undefined;
    return controller.mount(container, () => newButton.current?.focus(), viewId);
  }, [controller, viewId]);

  const elsewhere = started && state.shownIn !== undefined && state.shownIn !== viewId;
  const offers = terminalsOf(list.data?.data).filter((terminal) => terminal.status === 'running' && terminal.terminalId !== controller.terminalId);
  const showOffers = offers.length > 0 && !running && !state.starting;
  const refreshList = () => { void queryClient.invalidateQueries({ queryKey: bffKey(listPath, {}) }); };

  /** Re-attach a listed shell, or show it in the dock when a dock tab took it since the render. */
  function reattach(terminal: TerminalView) {
    const owner = terminalOwner(terminal.terminalId);
    if (owner && owner !== controller) openTerminalDock({ workspaceId, terminalId: terminal.terminalId });
    else void start(terminal);
  }

  async function start(attachTo?: TerminalView) {
    await controller.start(attachTo, repositoryId ? { repositoryId } : {});
    refreshList();
  }

  return (
    <Section
      title="Terminal"
      description={<>An interactive shell inside this workspace&apos;s executor, with the same limits as agent commands. Keys typed in the terminal go to the shell, including Tab and Escape; press <kbd className="rounded border px-1 font-mono text-xs">{TERMINAL_RELEASE_SHORTCUT}</kbd> to move focus out of the terminal. <Link to="/terminals" className="underline underline-offset-2">All terminals</Link></>}
      actions={(
        <div className="flex gap-2">
          <Button size="sm" variant="destructive" disabled={!running} onClick={() => setPending('close')}>Close</Button>
          <Button ref={newButton} size="sm" disabled={state.starting} onClick={() => { if (running) setPending('new'); else void start(); }}>New session</Button>
        </div>
      )}
    >
      <p role="status" aria-live="polite" className="flex flex-wrap items-center gap-2 text-sm" data-testid="terminal-status">
        <StatusBadge status={state.phase} tone={PHASE_TONE[state.phase]} label={terminalStatusLabel(state)} />
        <span className="text-muted-foreground">{state.interrupted ? state.message : terminalStatusDetail(state)}</span>
      </p>
      {showOffers
        ? (
          <div className="grid gap-2 rounded-md border p-3">
            <h3 id="terminal-reattach-heading" className="text-sm font-semibold">Running terminals</h3>
            <p className="text-sm text-muted-foreground">These shells are still running in this workspace. Re-attach to continue one; recent output is replayed.</p>
            <ul aria-labelledby="terminal-reattach-heading" className="grid gap-2">
              {offers.map((terminal) => (
                <li key={terminal.terminalId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="min-w-0">
                    <span className="font-mono break-all">{terminal.terminalId}</span>{' '}
                    <small className="text-muted-foreground">{terminalSize(terminal)} · started {terminalAge(terminal.createdAt)} ago · idle expiry {terminalIdleExpiry(terminal)}{typeof terminal.cwd === 'string' && terminal.cwd !== '' && terminal.cwd !== '.' ? <> · in <span className="font-mono">{terminal.cwd}</span></> : null}</small>
                  </span>
                  {terminalOwner(terminal.terminalId)
                    ? <Button size="sm" variant="outline" onClick={() => openTerminalDock({ workspaceId, terminalId: terminal.terminalId })}>Show in dock<span className="sr-only"> {terminal.terminalId}</span></Button>
                    : <Button size="sm" variant="outline" onClick={() => reattach(terminal)}>Re-attach<span className="sr-only"> {terminal.terminalId}</span></Button>}
                </li>
              ))}
            </ul>
          </div>
        )
        : null}
      {elsewhere
        ? (
          <p className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm" data-testid="terminal-shown-elsewhere">
            <span className="text-muted-foreground">This terminal is shown in the terminal dock. Its output and keys go there.</span>
            <Button size="sm" variant="outline" onClick={() => controller.showIn(viewId)}>Show here</Button>
          </p>
        )
        : null}
      <div
        ref={surface}
        data-terminal=""
        role="group"
        aria-label="Terminal"
        hidden={!started || elsewhere}
        onClick={() => controller.focus()}
        className="h-[28rem] overflow-hidden rounded-md border bg-surface p-2"
      />
      <ConfirmDialog
        open={pending !== undefined}
        onOpenChange={(open) => { if (!open) setPending(undefined); }}
        title={pending === 'new' ? 'Close this terminal and start a new one?' : 'Close this terminal?'}
        description="The shell and every process it started end now. Unsaved work in that shell is lost; the workspace itself is unchanged."
        target={controller.terminalId ?? ''}
        confirmLabel={pending === 'new' ? 'Close and start new' : 'Close terminal'}
        pendingLabel="Closing…"
        onConfirm={async () => {
          const next = pending;
          await controller.close();
          refreshList();
          if (next === 'new') void start();
          else toast({ title: 'Terminal closed.', variant: 'success' });
        }}
        onError={(error) => toast({ title: 'The terminal was not closed', description: mutationErrorText(error), variant: 'destructive' })}
      />
    </Section>
  );
}
