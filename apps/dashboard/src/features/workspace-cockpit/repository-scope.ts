/**
 * Repository scope of a multi-repository workspace (`GET /workspaces/:id/repositories`, projected by
 * `buildRepositoryExplorerProjection` in `apps/api/src/dashboard-response.ts`).
 *
 * The Terminal, Files and Git tabs act on one checkout, named by `?repository=` (an alias or a
 * stable `repo_` id). Reads carry it as the `repositoryId` query parameter and writes as a
 * `repositoryId` body member, exactly as the classic shell's `withRepository` and `inRepository`
 * do. A single-repository workspace, or a failed registry read, has no repositories, so its tabs
 * keep their workspace-root behaviour and send nothing extra.
 */
import { useQuery } from '@tanstack/react-query';
import { bffPath, bffQuery } from '@/lib/bff-query';
import { arr, text } from '@/lib/format';

export type RepositoryEntry = {
  repositoryId: string;
  alias: string;
  repositoryUrl: string;
  path: string;
  ref?: string;
  readOnly: boolean;
  primary: boolean;
  /** Status fields, present only on a `status=true` read that succeeded for this checkout. */
  branch?: string;
  upstream?: string;
  dirty?: boolean;
  changedFiles?: number;
  ahead?: number;
  behind?: number;
  statusError?: boolean;
};

export type RepositoryRegistry = { multiRepository: boolean; statusAvailable: boolean; repositories: RepositoryEntry[] };

/** The cockpit tabs a multi-repository workspace scopes to one checkout. */
export const REPOSITORY_SCOPED_TABS = ['terminal', 'files', 'git'] as const;
export type RepositoryScopedTab = (typeof REPOSITORY_SCOPED_TABS)[number];

/** The `?repository=` value: a `repo_` id or an alias (`RepositorySelectorSchema` in the contracts). */
export const REPOSITORY_SELECTOR_PATTERN = /^(?:repo_[A-Za-z0-9_-]{20,80}|[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)$/;

const optionalText = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const optionalCount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export function repositoryRegistryOf(data: unknown): RepositoryRegistry {
  const record = (data ?? {}) as Record<string, unknown>;
  const repositories = arr(record.repositories)
    .map((entry): RepositoryEntry => {
      const ref = optionalText(entry.ref); const branch = optionalText(entry.branch); const upstream = optionalText(entry.upstream);
      const changedFiles = optionalCount(entry.changedFiles); const ahead = optionalCount(entry.ahead); const behind = optionalCount(entry.behind);
      return {
        repositoryId: text(entry.repositoryId),
        alias: text(entry.alias),
        repositoryUrl: text(entry.repositoryUrl),
        path: text(entry.path),
        readOnly: entry.access === 'read-only',
        primary: entry.primary === true,
        ...(ref ? { ref } : {}),
        ...(branch ? { branch } : {}),
        ...(upstream ? { upstream } : {}),
        ...(typeof entry.dirty === 'boolean' ? { dirty: entry.dirty } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(ahead !== undefined ? { ahead } : {}),
        ...(behind !== undefined ? { behind } : {}),
        ...(entry.statusError === true ? { statusError: true } : {})
      };
    })
    .filter((entry) => entry.alias !== '' && entry.repositoryId !== '');
  const multiRepository = record.multiRepository === true && repositories.length > 0;
  return { multiRepository, statusAvailable: record.statusAvailable === true, repositories: multiRepository ? repositories : [] };
}

/** The checkout a selector value names, by alias or stable `repo_` id; anything else names none. */
export function selectedRepository(repositories: readonly RepositoryEntry[], value: string | undefined): RepositoryEntry | undefined {
  if (!value) return undefined;
  return repositories.find((entry) => entry.alias === value || entry.repositoryId === value);
}

/** Read parameters for the selected checkout; unchanged without one. */
export function withRepository<T extends Record<string, unknown>>(query: T, repository: string): T & { repositoryId?: string } {
  return repository ? { ...query, repositoryId: repository } : query;
}

/** A mutation body for the selected checkout; unchanged without one. */
export function inRepository<T extends Record<string, unknown>>(body: T, repository: string): T & { repositoryId?: string } {
  return repository ? { ...body, repositoryId: repository } : body;
}

export function repositoriesPath(workspaceId: string): string {
  return `${bffPath('workspaces', workspaceId)}/repositories`;
}

/** The registry read. `status=false` is metadata only; `true` also runs one Git read per checkout. */
export function repositoriesQuery(workspaceId: string, status: boolean) {
  // The registry changes only when a repository is added or removed, and a status read runs one
  // executor Git read per checkout, so neither is re-read on every window focus.
  return { ...bffQuery<unknown>(repositoriesPath(workspaceId), { status: status ? 'true' : 'false' }), retry: false, staleTime: 60_000, refetchOnWindowFocus: false };
}

export type RepositoryScope = {
  /** The registry read has not answered yet: nothing repository-scoped may be fetched or sent. */
  pending: boolean;
  repositories: RepositoryEntry[];
  /** The selected checkout's alias, or `''` for the workspace root (or a single-repository workspace). */
  repository: string;
  selected: RepositoryEntry | undefined;
  /** `?repository=` named a checkout this workspace does not hold (removed, or a stale link). */
  stale: string | undefined;
  /** The registry could not be read and none was read before: `?repository=` cannot be honoured. */
  unavailable: boolean;
};

/**
 * The tab's repository scope from the registry and `?repository=`. A first read that fails degrades
 * to the single-repository behaviour, as the classic shell's `repositoryScope` does; a failed
 * refetch keeps the registry already read, so the scope never moves to the root mid-session.
 */
export function useRepositoryScope(workspaceId: string, requested: string | undefined): RepositoryScope {
  const read = useQuery(repositoriesQuery(workspaceId, false));
  const registry = repositoryRegistryOf(read.data?.data);
  const selected = selectedRepository(registry.repositories, requested);
  const pending = read.isPending;
  const unavailable = read.isError && read.data === undefined;
  return {
    pending,
    repositories: registry.repositories,
    repository: selected?.alias ?? '',
    selected,
    stale: !pending && !unavailable && requested && !selected ? requested : undefined,
    unavailable
  };
}

/** The Summary explorer's posture cells, in the classic explorer's words. */
export function repositoryBranchLabel(entry: RepositoryEntry, statusAvailable: boolean): string {
  return !statusAvailable || entry.statusError ? 'Not reported' : entry.branch ?? 'Not reported';
}

export function repositoryChangesLabel(entry: RepositoryEntry, statusAvailable: boolean): string {
  if (!statusAvailable) return 'Not reported';
  if (entry.statusError) return 'Status unavailable';
  if (entry.dirty) return `Uncommitted changes (${entry.changedFiles ?? 0} file(s))`;
  return 'Clean';
}

export function repositoryUnpushedLabel(entry: RepositoryEntry, statusAvailable: boolean): string {
  if (!statusAvailable || entry.statusError) return 'Not reported';
  if (!entry.upstream) return 'No upstream branch';
  const ahead = entry.ahead ?? 0; const behind = entry.behind ?? 0;
  const pushed = ahead > 0 ? `${ahead} unpushed commit(s)` : 'Nothing unpushed';
  return behind > 0 ? `${pushed} · ${behind} behind` : pushed;
}
