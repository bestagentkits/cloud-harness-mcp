import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { NativeSelect } from '@/components/ui/select';
import { terminalAge, terminalSize, terminalsOf } from '@/features/terminal/terminal-model';
import type { TerminalView } from '@/features/terminal/terminal-protocol';
import { useRepositoryScope } from '@/features/workspace-cockpit/repository-scope';
import { repositoryName, type Workspace } from '@/features/workspaces/workspace-model';
import { arr } from '@/lib/format';
import { pageReadQuery } from '@/lib/page-read';
import { attachTerminal, type DockTab, openNewShell } from './dock-tabs';

/** Shared with the Workspaces page and the Terminal Hub: one cache entry each, read only while the dock is open. */
export const dockWorkspacesQuery = { ...pageReadQuery('workspaces', {}), refetchOnWindowFocus: false };
export const dockTerminalsQuery = { ...pageReadQuery('terminals', {}), refetchOnWindowFocus: false };

export function activeWorkspacesOf(body: unknown): Workspace[] {
  return arr<Workspace>((body as { data?: { workspaces?: unknown } } | undefined)?.data?.workspaces)
    .filter((workspace) => workspace.status === 'ACTIVE' && typeof workspace.workspaceId === 'string');
}

/** `repo · ws_0123456789` as the Classic dock labels a workspace. */
export function workspaceLabel(workspaceId: string, workspaces: readonly Workspace[]): string {
  const workspace = workspaces.find((entry) => entry.workspaceId === workspaceId);
  return `${workspace ? repositoryName(workspace.repositoryUrl) : 'Workspace'} · ${workspaceId.slice(0, 12)}`;
}

/** Only multi-repository workspaces read their registry; the scope comes from the server, never a guess. */
function RepositoryField({ workspaceId, value, onChange }: { workspaceId: string; value: string; onChange: (value: string) => void }) {
  const scope = useRepositoryScope(workspaceId, undefined);
  if (!scope.repositories.length) return null;
  return (
    <Field label="Repository" className="min-w-48 flex-1">
      <NativeSelect value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Workspace root</option>
        {scope.repositories.map((entry) => <option key={entry.repositoryId} value={entry.alias}>{`${entry.alias} · ${repositoryName(entry.repositoryUrl)}`}</option>)}
      </NativeSelect>
    </Field>
  );
}

/**
 * The dock's launcher: pick an ACTIVE workspace (and, in a multi-repository one, a checkout) and
 * open a new shell, or attach one the server lists as running. After a reload this list is how
 * the operator gets back to running shells; nothing about them was kept in the browser.
 */
export function DockLauncher({ tabs, onOpened }: { tabs: readonly DockTab[]; onOpened: (tab: DockTab) => void }) {
  const workspacesRead = useQuery(dockWorkspacesQuery);
  const terminalsRead = useQuery(dockTerminalsQuery);
  const queryClient = useQueryClient();
  const workspaces = activeWorkspacesOf(workspacesRead.data);
  const [chosen, setChosen] = useState('');
  const [repository, setRepository] = useState('');
  const workspaceId = workspaces.some((entry) => entry.workspaceId === chosen) ? chosen : workspaces[0]?.workspaceId ?? '';
  const shown = new Set(tabs.map((tab) => tab.controller.terminalId).filter(Boolean));
  const running = terminalsOf((terminalsRead.data as { data?: unknown } | undefined)?.data)
    .filter((terminal): terminal is TerminalView & { workspaceId: string } => terminal.status === 'running' && typeof terminal.workspaceId === 'string' && !shown.has(terminal.terminalId));

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!workspaceId) return;
    onOpened(openNewShell(workspaceId, repository));
  }

  return (
    <div className="grid content-start gap-3 overflow-y-auto" data-testid="dock-launcher">
      <form aria-label="Open a terminal" className="flex flex-wrap items-end gap-2" onSubmit={submit}>
        <Field label="Workspace" className="min-w-56 flex-1">
          <NativeSelect value={workspaceId} disabled={!workspaces.length} onChange={(event) => { setChosen(event.target.value); setRepository(''); }}>
            {workspaces.length ? null : <option value="">{workspacesRead.isPending ? 'Loading workspaces…' : 'No active workspace'}</option>}
            {workspaces.map((entry) => <option key={entry.workspaceId} value={entry.workspaceId}>{workspaceLabel(entry.workspaceId, workspaces)}</option>)}
          </NativeSelect>
        </Field>
        {workspaceId ? <RepositoryField key={workspaceId} workspaceId={workspaceId} value={repository} onChange={setRepository} /> : null}
        <Button type="submit" size="sm" disabled={!workspaceId}>Open terminal</Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={workspacesRead.isFetching || terminalsRead.isFetching}
          onClick={() => {
            void queryClient.invalidateQueries({ queryKey: dockWorkspacesQuery.queryKey });
            void queryClient.invalidateQueries({ queryKey: dockTerminalsQuery.queryKey });
          }}
        >
          Refresh
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">
        Each terminal runs inside its workspace&apos;s executor, never on the Cloud Harness host. Hiding the dock or detaching a tab keeps the shell running; Close ends it. <Link to="/terminals" className="underline underline-offset-2">Terminal Hub</Link>
      </p>
      {workspacesRead.isError ? <p role="alert" className="text-sm text-destructive">Workspaces could not be read. Refresh to try again.</p> : null}
      <section aria-labelledby="dock-running-heading" className="grid gap-2">
        <h3 id="dock-running-heading" className="text-sm font-semibold">Running terminals</h3>
        {terminalsRead.isError ? <p role="alert" className="text-sm text-destructive">Running terminals could not be read. Refresh to try again.</p> : null}
        {!terminalsRead.isError && !running.length
          ? <p className="text-sm text-muted-foreground">{terminalsRead.isPending ? 'Loading running terminals…' : 'No other terminal is running.'}</p>
          : (
            <ul aria-labelledby="dock-running-heading" className="grid gap-2">
              {running.map((terminal) => (
                <li key={terminal.terminalId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span className="min-w-0">
                    <span className="font-medium">{workspaceLabel(terminal.workspaceId, workspaces)}</span>{' '}
                    <span className="font-mono text-xs break-all">{terminal.terminalId}</span>{' '}
                    <small className="text-muted-foreground">{terminalSize(terminal)} · started {terminalAge(terminal.createdAt)} ago</small>
                  </span>
                  <Button size="sm" variant="outline" onClick={() => onOpened(attachTerminal(terminal.workspaceId, terminal))}>
                    Attach<span className="sr-only"> {terminal.terminalId}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
      </section>
    </div>
  );
}
