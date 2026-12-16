import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { AsyncStatus } from '@/components/feedback/async-status';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiClient, ConflictError } from '@/lib/api-client';
import { type BffEnvelope, bffQuery } from '@/lib/bff-query';
import { mutationErrorText, useBffMutation } from '@/lib/bff-mutation';
import { openedWorkspaceId } from '../workspaces/open-workspace-model';
import { Section } from '../shared/section';
import { StatusBadge } from '../shared/status-badge';
import {
  breadcrumb, EXPLORER_PATH, type ExplorerFile, type ExplorerInfo, type ExplorerRepository, type ExplorerSearch, type ExplorerTree,
  joinedContent, promotionRequest, searchCaveat, sortEntries, unreadableReason
} from './repository-explorer-model';

type Read<T> = { repository?: ExplorerRepository } & T;

/**
 * A read-only view of one repository the signed-in identity can read, served by the runner's
 * repository-context reads with no workspace, clone, or executor. Every read after the first is
 * pinned to the commit `repository_info` resolved, so the tree, the files, and "Open workspace"
 * all refer to the same commit. Reads live only in the in-memory query cache.
 */
export function RepositoryExplorer({ repository, onClose }: { repository: string; onClose: () => void }) {
  const info = useQuery({
    ...bffQuery<Read<{ info: ExplorerInfo }>>(`${EXPLORER_PATH}/info`, { repository }),
    select: (body) => body.data
  });
  return (
    <Section
      title={`Explore ${repository}`}
      description="Read-only, straight from GitHub at one commit. No workspace or container is started for browsing."
      testId="repository-explorer"
      actions={<Button size="sm" variant="outline" onClick={onClose}>Close explorer</Button>}
    >
      <AsyncStatus query={info} label="repository">
        {(data) => data.info.headSha
          ? <PinnedExplorer repository={repository} info={data.info} commitSha={data.info.headSha} githubRepositoryId={data.repository?.githubRepositoryId} />
          : <p className="text-sm text-muted-foreground">This repository has no commits yet.</p>}
      </AsyncStatus>
    </Section>
  );
}

function PinnedExplorer({ repository, info, commitSha, githubRepositoryId }: { repository: string; info: ExplorerInfo; commitSha: string; githubRepositoryId: number | undefined }) {
  const [directory, setDirectory] = useState('');
  const [filePath, setFilePath] = useState<string>();
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="repository-explorer-summary">
        <StatusBadge tone="neutral">{info.visibility ?? (info.private ? 'private' : 'public')}</StatusBadge>
        {info.archived ? <StatusBadge tone="warning">archived</StatusBadge> : null}
        <span className="text-muted-foreground">{info.defaultBranch ?? 'default branch'} at <code>{commitSha.slice(0, 12)}</code>{info.language ? ` · ${info.language}` : ''}</span>
        <PromoteButton repository={repository} commitSha={commitSha} githubRepositoryId={githubRepositoryId} />
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <TreePanel repository={repository} commitSha={commitSha} directory={directory} onDirectory={(path) => { setDirectory(path); }} onFile={setFilePath} selected={filePath} />
        {filePath ? <FilePanel key={filePath} repository={repository} commitSha={commitSha} path={filePath} /> : <p className="text-sm text-muted-foreground">Select a file to read it.</p>}
      </div>
      <SearchPanel repository={repository} onFile={setFilePath} />
    </div>
  );
}

function TreePanel({ repository, commitSha, directory, onDirectory, onFile, selected }: {
  repository: string; commitSha: string; directory: string; onDirectory: (path: string) => void; onFile: (path: string) => void; selected: string | undefined;
}) {
  const [pathDraft, setPathDraft] = useState('');
  const tree = useQuery({
    ...bffQuery<Read<{ tree: ExplorerTree }>>(`${EXPLORER_PATH}/tree`, { repository, sha: commitSha, path: directory || undefined }),
    select: (body) => body.data.tree
  });
  return (
    <nav aria-label="Repository files" className="grid content-start gap-2 text-sm" data-testid="repository-explorer-tree">
      <ol className="flex flex-wrap gap-1 text-muted-foreground">
        {breadcrumb(directory).map((crumb) => (
          <li key={crumb.path}>/ <button type="button" className="underline" onClick={() => onDirectory(crumb.path)}>{crumb.label}</button></li>
        ))}
      </ol>
      <AsyncStatus query={tree} label="files">
        {(listing) => (
          <div className="grid gap-1">
            {!listing.exists ? <p className="text-muted-foreground">This directory does not exist at the pinned commit.</p> : null}
            {listing.truncated ? (
              <p className="rounded-md border border-warning/60 bg-warning/10 p-2" role="status">
                {listing.path === ''
                  ? 'This listing is incomplete: GitHub lists the whole tree and it stopped early, so some top-level entries may be missing. Open a directory by its path below.'
                  : 'This listing is incomplete. Open a subdirectory, or a directory by its path below.'}
              </p>
            ) : null}
            <ul className="grid gap-0.5">
              {sortEntries(listing.entries).map((entry) => (
                <li key={entry.path}>
                  {entry.type === 'dir'
                    ? <button type="button" className="w-full truncate text-left font-medium hover:underline" onClick={() => onDirectory(entry.path)}>{entry.name}/</button>
                    : <button type="button" aria-current={entry.path === selected ? 'true' : undefined} className="w-full truncate text-left hover:underline aria-[current=true]:font-semibold" onClick={() => onFile(entry.path)}>
                        {entry.name}{entry.type === 'symlink' ? ' (link)' : entry.type === 'submodule' ? ' (submodule)' : ''}
                      </button>}
                </li>
              ))}
            </ul>
            {listing.exists && listing.entries.length === 0 ? <p className="text-muted-foreground">Empty directory.</p> : null}
            {listing.notDirectory ? <p className="text-muted-foreground">This path is a file, not a directory.</p> : null}
          </div>
        )}
      </AsyncStatus>
      <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); onDirectory(pathDraft.trim().replace(/^\/+|\/+$/g, '')); }}>
        <Input className="max-w-xs" aria-label="Directory path" placeholder="path/to/directory" maxLength={4_096} value={pathDraft} onChange={(event) => setPathDraft(event.target.value)} />
        <Button size="sm" type="submit" variant="outline">Open</Button>
      </form>
    </nav>
  );
}

function FilePanel({ repository, commitSha, path }: { repository: string; commitSha: string; path: string }) {
  const file = useInfiniteQuery({
    queryKey: ['bff', `${EXPLORER_PATH}/file`, { repository, sha: commitSha, path }],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => (await apiClient.get<BffEnvelope<Read<{ file: ExplorerFile }>>>(`${EXPLORER_PATH}/file`, {
      query: { repository, sha: commitSha, path, ...(pageParam ? { cursor: pageParam } : {}) }, signal
    })).data.file,
    getNextPageParam: (last) => last.nextCursor ?? undefined
  });
  return (
    <section aria-label={`File ${path}`} className="grid content-start gap-2 text-sm" data-testid="repository-explorer-file">
      <h3 className="break-all font-medium">{path}</h3>
      <AsyncStatus query={file} label="file">
        {(data) => {
          const first = data.pages[0]!;
          const reason = unreadableReason(first);
          if (reason) return <p className="text-muted-foreground">{reason}</p>;
          return (
            <div className="grid gap-2">
              <pre className="max-h-[32rem] overflow-auto rounded-md border bg-muted/40 p-3 text-xs"><code>{joinedContent(data.pages)}</code></pre>
              {file.hasNextPage ? (
                <Button size="sm" variant="outline" className="justify-self-start" disabled={file.isFetchingNextPage} onClick={() => { void file.fetchNextPage(); }}>
                  {file.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </Button>
              ) : null}
            </div>
          );
        }}
      </AsyncStatus>
    </section>
  );
}

function SearchPanel({ repository, onFile }: { repository: string; onFile: (path: string) => void }) {
  const [draft, setDraft] = useState('');
  const [submitted, setSubmitted] = useState('');
  // Code search is rate limited to a few calls a minute, so it runs only when submitted.
  const search = useInfiniteQuery({
    queryKey: ['bff', `${EXPLORER_PATH}/search`, { repository, query: submitted }],
    enabled: submitted !== '',
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => (await apiClient.get<BffEnvelope<Read<{ search: ExplorerSearch }>>>(`${EXPLORER_PATH}/search`, {
      query: { repository, query: submitted, ...(pageParam ? { cursor: pageParam } : {}) }, signal
    })).data.search,
    getNextPageParam: (last) => last.nextCursor ?? undefined
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(draft.trim().slice(0, 200));
  }
  return (
    <section aria-label="Code search" className="grid gap-2 text-sm" data-testid="repository-explorer-search">
      <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
        <Input className="max-w-sm" aria-label="Search code" placeholder="Search code on the default branch" maxLength={200} value={draft} onChange={(event) => setDraft(event.target.value)} />
        <Button size="sm" type="submit" disabled={draft.trim() === ''}>Search</Button>
      </form>
      <p className="text-muted-foreground">GitHub searches the default branch only and skips some files, so results are not pinned to the commit above and a miss is not proof of absence.</p>
      {submitted !== '' ? (
        <AsyncStatus query={search} label="search results">
          {(data) => {
            const items = data.pages.flatMap((page) => page.items);
            const caveat = searchCaveat(data.pages.at(-1) ?? { items: [] });
            return (
              <div className="grid gap-2">
                <p className="text-muted-foreground">{data.pages[0]?.totalCount ?? items.length} matches{caveat ? `. ${caveat}` : ''}</p>
                <ul className="grid gap-1">
                  {items.map((item, index) => (
                    <li key={`${index}-${item.path ?? ''}`} className="rounded-md border px-2 py-1">
                      <button type="button" className="break-all font-medium underline" onClick={() => item.path && onFile(item.path)}>{item.path}</button>
                      {item.fragments.map((fragment, fragmentIndex) => <pre key={fragmentIndex} className="mt-1 overflow-auto text-xs text-muted-foreground">{fragment}</pre>)}
                    </li>
                  ))}
                </ul>
                {search.hasNextPage ? (
                  <Button size="sm" variant="outline" className="justify-self-start" disabled={search.isFetchingNextPage} onClick={() => { void search.fetchNextPage(); }}>More results</Button>
                ) : null}
              </div>
            );
          }}
        </AsyncStatus>
      ) : null}
    </section>
  );
}

/**
 * Opens a workspace at exactly the commit being browsed (`workspace_open` `promoteFrom`). It injects no
 * secrets: the runner gives a promoted workspace none unless injection is confirmed, which this button
 * never does. One key per explorer commit, so a retry after a lost answer opens one workspace.
 */
function PromoteButton({ repository, commitSha, githubRepositoryId }: { repository: string; commitSha: string; githubRepositoryId: number | undefined }) {
  const navigate = useNavigate();
  const [key] = useState(() => globalThis.crypto.randomUUID());
  const [error, setError] = useState('');
  const open = useBffMutation<{ body: Record<string, unknown> }, BffEnvelope<unknown>>({
    mutationFn: ({ body }) => apiClient.request<BffEnvelope<unknown>>('/workspaces', { method: 'POST', body }),
    invalidate: ['/workspaces'],
    successToast: 'Workspace opened at the explored commit.'
  });
  if (githubRepositoryId === undefined) return null;
  async function promote() {
    setError('');
    try {
      const result = await open.mutateAsync({ body: promotionRequest(repository, githubRepositoryId!, commitSha, key) });
      const workspaceId = openedWorkspaceId(result.data);
      if (workspaceId) void navigate({ to: '/workspaces/$workspaceId', params: { workspaceId } });
    } catch (failure) {
      setError(failure instanceof ConflictError
        ? 'The repository changed since it was read (renamed, transferred, or replaced). Close and reopen the explorer.'
        : mutationErrorText(failure));
    }
  }
  return (
    <span className="ml-auto flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={open.isPending} aria-busy={open.isPending || undefined} onClick={() => { void promote(); }}>
        {open.isPending ? 'Opening…' : 'Open workspace at this commit'}
      </Button>
      {error ? <span role="alert" className="text-destructive">{error}</span> : null}
    </span>
  );
}
