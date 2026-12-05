import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Section } from '@/components/data/section';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Callout } from '@/features/shared/callout';
import { repositoryName } from '@/features/workspaces/workspace-model';
import {
  type RepositoryEntry, type RepositoryScopedTab, repositoriesQuery, repositoryBranchLabel, repositoryChangesLabel, repositoryRegistryOf,
  repositoryUnpushedLabel
} from './repository-scope';

const TAB_LABELS = { files: 'Files', git: 'Git', terminal: 'Terminal' } as const;
const EXPLORER_TABS = ['files', 'git', 'terminal'] as const satisfies readonly RepositoryScopedTab[];

/**
 * The repository explorer on the Summary tab of a multi-repository workspace: each checkout's branch,
 * uncommitted state and unpushed commits as text, with links that open Files, Git or Terminal scoped
 * to it. The per-checkout status runs in the executor, so it is requested only while the workspace is
 * active; without it every posture cell says "Not reported" instead of looking clean. A
 * single-repository workspace, or a failed read, renders nothing.
 */
export function RepositoryExplorer({ workspaceId, live }: { workspaceId: string; live: boolean }) {
  const read = useQuery(repositoriesQuery(workspaceId, live));
  const registry = repositoryRegistryOf(read.data?.data);
  if (!registry.multiRepository) return null;
  const { statusAvailable } = registry;
  const columns: DataTableColumn<RepositoryEntry>[] = [
    {
      id: 'repository',
      header: 'Repository',
      cell: (entry) => (
        <div className="grid gap-0.5 py-1">
          <span className="flex flex-wrap items-center gap-1 font-medium">
            {entry.alias}
            {entry.readOnly ? <span className="rounded border px-1 text-xs font-normal text-muted-foreground">Read-only</span> : null}
            {entry.primary ? <span className="rounded border px-1 text-xs font-normal text-muted-foreground">Primary</span> : null}
          </span>
          <span className="font-mono text-xs break-all text-muted-foreground">{entry.path} · {repositoryName(entry.repositoryUrl)}</span>
        </div>
      )
    },
    {
      id: 'branch',
      header: 'Branch',
      cell: (entry) => (
        <div className="grid gap-0.5">
          <span>{repositoryBranchLabel(entry, statusAvailable)}</span>
          {statusAvailable && entry.upstream ? <span className="font-mono text-xs text-muted-foreground">{entry.upstream}</span> : null}
        </div>
      )
    },
    { id: 'changes', header: 'Changes', cell: (entry) => repositoryChangesLabel(entry, statusAvailable) },
    { id: 'unpushed', header: 'Unpushed', cell: (entry) => repositoryUnpushedLabel(entry, statusAvailable) },
    {
      id: 'open',
      header: 'Open',
      cell: (entry) => (
        <div className="flex flex-wrap gap-1">
          {EXPLORER_TABS.map((tab) => (
            <Button key={tab} asChild size="sm" variant="outline">
              <Link to="/workspaces/$workspaceId/$tab" params={{ workspaceId, tab }} search={{ repository: entry.alias }}>
                {TAB_LABELS[tab]}<span className="sr-only"> for {entry.alias}</span>
              </Link>
            </Button>
          ))}
        </div>
      )
    }
  ];
  return (
    <Section title="Repositories" id="repositories">
      {statusAvailable ? null : <Callout>Repository status is read only while the workspace is active; it could not be read now.</Callout>}
      <DataTable
        caption={`${registry.repositories.length} repositories`}
        columns={columns}
        rows={registry.repositories}
        rowKey={(entry) => entry.repositoryId}
      />
    </Section>
  );
}
