import { Link, useNavigate } from '@tanstack/react-router';
import { FolderGit2Icon } from 'lucide-react';
import { type FormEvent, type ReactNode, useState } from 'react';
import { EmptyState } from '@/components/feedback/empty-state';
import { PageSkeleton } from '@/components/feedback/page-skeleton';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { NativeSelect } from '@/components/ui/select';
import { Callout } from '@/features/shared/callout';
import { repositoryName } from '@/features/workspaces/workspace-model';
import { type RepositoryScope, type RepositoryScopedTab, useRepositoryScope } from './repository-scope';

/**
 * The repository scope control of a multi-repository workspace. Files and Terminal may stay at the
 * workspace root; Git has no root state, so it offers only the checkouts and starts unselected rather
 * than defaulting to the primary repository. Applying the choice is an explicit submit, never a change
 * event, so moving through the options with the keyboard does not navigate. A new choice starts the
 * tab over at that checkout's root (it drops `path`, `file` and `staged`), and is a history entry.
 */
export function RepositorySelector({ workspaceId, tab, scope }: { workspaceId: string; tab: RepositoryScopedTab; scope: RepositoryScope }) {
  const navigate = useNavigate();
  const allowRoot = tab !== 'git';
  const [value, setValue] = useState(scope.repository);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!allowRoot && !value) return;
    void navigate({ to: '/workspaces/$workspaceId/$tab', params: { workspaceId, tab }, search: value ? { repository: value } : {} });
  }
  return (
    <form aria-label="Repository scope" className="flex flex-wrap items-end gap-2 rounded-lg border bg-surface p-3" onSubmit={submit}>
      <Field label="Repository" className="min-w-64 flex-1">
        <NativeSelect required={!allowRoot} value={value} onChange={(event) => setValue(event.target.value)}>
          {allowRoot ? <option value="">Workspace root</option> : <option value="" disabled>Choose a repository</option>}
          {scope.repositories.map((entry) => (
            <option key={entry.repositoryId} value={entry.alias}>
              {`${entry.alias} · ${repositoryName(entry.repositoryUrl)}${entry.readOnly ? ' (read-only)' : ''}`}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Button type="submit" size="sm" variant="outline">Show repository</Button>
    </form>
  );
}

/**
 * Resolves the tab's repository scope before the tab reads anything, so a repository-scoped read is
 * never sent to the workspace root first. A single-repository workspace renders the tab unchanged;
 * a multi-repository one adds the selector, says when `?repository=` names a checkout the workspace
 * no longer holds or cannot be resolved because the registry read failed, warns that a read-only checkout refuses writes, and, for Git, asks for a
 * repository instead of reading the tree root.
 */
export function RepositoryScoped({ workspaceId, tab, requested, children }: {
  workspaceId: string;
  tab: RepositoryScopedTab;
  requested: string | undefined;
  children: (scope: RepositoryScope) => ReactNode;
}) {
  const scope = useRepositoryScope(workspaceId, requested);
  if (scope.pending) return <PageSkeleton label="Loading repositories" />;
  if (scope.unavailable && requested) {
    // The address names a checkout that cannot be resolved now; acting on the root instead would
    // send this tab's reads and writes somewhere the operator did not choose.
    return (
      <Callout tone="warning" title="Repositories could not be read" testId="repository-unavailable">
        This workspace&apos;s repositories could not be read, so <span className="font-mono">{requested}</span> cannot be opened now. Reload to try again, or <Link to="/workspaces/$workspaceId/$tab" params={{ workspaceId, tab }} className="underline underline-offset-2">open the workspace root</Link>.
      </Callout>
    );
  }
  if (!scope.repositories.length) return <>{children(scope)}</>;
  const required = tab === 'git' && !scope.selected;
  return (
    <div className="grid gap-(--stack-gap)">
      <RepositorySelector key={scope.repository} workspaceId={workspaceId} tab={tab} scope={scope} />
      {scope.stale ? (
        <Callout tone="warning" title="That repository is not in this workspace" testId="repository-stale">
          <span className="font-mono">{scope.stale}</span> is not one of this workspace&apos;s repositories; it may have been removed. {tab === 'git' ? 'Choose a repository above.' : 'Showing the workspace root instead.'}
        </Callout>
      ) : null}
      {scope.selected?.readOnly ? (
        <Callout tone="warning" title="Read-only repository" testId="repository-read-only">
          <span className="font-mono">{scope.selected.alias}</span> is mounted read-only in this workspace, so file writes and Git operations on it are refused.
        </Callout>
      ) : null}
      {required ? (
        <EmptyState
          icon={FolderGit2Icon}
          title="Choose a repository"
          description={`This workspace holds ${scope.repositories.length} repositories, each with its own branch, history and worktrees. Choose one above to read its Git state or to run a Git operation on it.`}
        />
      ) : children(scope)}
    </div>
  );
}
