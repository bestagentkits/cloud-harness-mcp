/** The BFF repository explorer (`apps/api/src/dashboard-repository-explorer-router.ts`). */
export const EXPLORER_PATH = '/repository-explorer';

export type ExplorerRepository = { fullName?: string; githubRepositoryId?: number };
export type ExplorerInfo = {
  id?: number; fullName?: string; defaultBranch?: string; visibility?: string; private?: boolean; archived?: boolean;
  fork?: boolean; language?: string | null; sizeKb?: number; pushedAt?: string; revision?: string | null; headSha?: string | null;
};
export type ExplorerEntry = { name: string; path: string; type: 'file' | 'dir' | 'symlink' | 'submodule'; size?: number | null };
export type ExplorerTree = { path: string; commitSha?: string; exists: boolean; notDirectory?: boolean; entries: ExplorerEntry[]; truncated: boolean };
export type ExplorerFile = {
  path?: string; commitSha?: string; exists?: boolean; type?: ExplorerEntry['type']; size?: number;
  contentStatus?: 'text' | 'binary' | 'too_large'; offset?: number; content?: string; nextCursor?: string | null; target?: string;
};
export type ExplorerSearch = {
  totalCount?: number; resultsReturned?: number; nextCursor?: string | null; truncated?: boolean;
  truncation?: { incompleteResults?: boolean; resultLimit?: boolean; byteLimit?: boolean };
  items: Array<{ path?: string; name?: string; fragments: string[]; fragmentsTruncated?: boolean }>;
};

/** The breadcrumb of a repository-relative directory: the root, then each ancestor. */
export function breadcrumb(path: string): Array<{ label: string; path: string }> {
  const segments = path === '' ? [] : path.split('/');
  return [{ label: 'root', path: '' }, ...segments.map((segment, index) => ({ label: segment, path: segments.slice(0, index + 1).join('/') }))];
}

/** Directories first, then by name, as a file browser lists them. */
export function sortEntries(entries: readonly ExplorerEntry[]): ExplorerEntry[] {
  return [...entries].sort((a, b) => (a.type === 'dir') === (b.type === 'dir') ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);
}

/** The text of every page read so far, in order. */
export function joinedContent(pages: readonly ExplorerFile[]): string {
  return pages.map((page) => page.content ?? '').join('');
}

/** Why a file has no text to show, or undefined when it has. */
export function unreadableReason(file: ExplorerFile): string | undefined {
  if (file.exists === false) return 'This path does not exist at the pinned commit.';
  if (file.type === 'symlink') return `Symbolic link to ${file.target ?? 'an unknown target'}. Its target is never followed.`;
  if (file.type === 'submodule') return 'Submodule. Its repository is not followed.';
  if (file.contentStatus === 'binary') return 'Binary file. Its content is not shown.';
  if (file.contentStatus === 'too_large') return 'This file is larger than 4 MiB. Open a workspace to read it.';
  return undefined;
}

/** The `workspace_open` body that promotes what the explorer read into a workspace at that commit. */
export function promotionRequest(repository: string, githubRepositoryId: number, commitSha: string, idempotencyKey: string) {
  return { promoteFrom: { repository, githubRepositoryId, commitSha }, idempotencyKey };
}

/** What a code search result set leaves out, in words; empty when it is complete. */
export function searchCaveat(search: ExplorerSearch): string {
  if (search.truncation?.incompleteResults) return 'GitHub stopped searching before finding every match. Narrow the query.';
  if (search.truncation?.resultLimit) return 'More than the 1,000 results GitHub returns for one query. Narrow the query.';
  return '';
}
