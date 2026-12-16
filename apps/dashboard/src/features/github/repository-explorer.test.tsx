import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ApiClientModule from '@/lib/api-client';
import { RepositoryExplorer } from './repository-explorer';
import { breadcrumb, joinedContent, promotionRequest, searchCaveat, sortEntries, unreadableReason } from './repository-explorer-model';

const api = vi.hoisted(() => ({ get: vi.fn(), request: vi.fn() }));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...await importOriginal<typeof ApiClientModule>(),
  apiClient: api
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

const SHA = 'a'.repeat(40);
const repository = { fullName: 'acme/widgets', githubRepositoryId: 4242 };

type Query = { repository?: string; sha?: string; path?: string; cursor?: string; query?: string };
function answer(path: string, { query }: { query: Query }) {
  if (path.endsWith('/info')) return { data: { repository, info: { id: 4242, fullName: 'acme/widgets', defaultBranch: 'main', visibility: 'private', headSha: SHA } } };
  if (path.endsWith('/tree')) {
    return query.path === 'src'
      ? { data: { repository, tree: { path: 'src', commitSha: SHA, exists: true, truncated: false, entries: [{ name: 'index.ts', path: 'src/index.ts', type: 'file', size: 4 }] } } }
      : { data: { repository, tree: { path: '', commitSha: SHA, exists: true, truncated: true, entries: [{ name: 'README.md', path: 'README.md', type: 'file', size: 3 }, { name: 'src', path: 'src', type: 'dir' }] } } };
  }
  if (path.endsWith('/file')) {
    return query.cursor
      ? { data: { repository, file: { path: query.path, commitSha: SHA, exists: true, type: 'file', contentStatus: 'text', offset: 6, content: 'world', nextCursor: null } } }
      : { data: { repository, file: { path: query.path, commitSha: SHA, exists: true, type: 'file', contentStatus: 'text', offset: 0, content: 'hello ', nextCursor: 'page-2' } } };
  }
  if (path.endsWith('/search')) return { data: { repository, search: { totalCount: 1, nextCursor: null, truncated: false, items: [{ path: 'src/index.ts', name: 'index.ts', fragments: ['needle here'] }] } } };
  throw new Error(`unexpected ${path}`);
}

function renderExplorer() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}><RepositoryExplorer repository="acme/widgets" onClose={() => undefined} /></QueryClientProvider>);
}

beforeEach(() => {
  api.get.mockReset();
  api.request.mockReset();
  navigate.mockReset();
  api.get.mockImplementation(async (path: string, options: { query: Query }) => answer(path, options));
});
afterEach(() => vi.restoreAllMocks());

describe('RepositoryExplorer', () => {
  it('pins every tree and file read to the commit repository info resolved', async () => {
    renderExplorer();

    expect(await screen.findByText('README.md')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/incomplete/);
    fireEvent.click(screen.getByText('src/'));
    fireEvent.click(await screen.findByText('index.ts'));
    expect(await screen.findByText('hello')).toBeTruthy();

    const reads = api.get.mock.calls.map(([path, options]) => [path, (options as { query: Query }).query]);
    expect(reads[0]).toEqual(['/repository-explorer/info', { repository: 'acme/widgets' }]);
    for (const [path, query] of reads.slice(1)) {
      expect(path).toMatch(/\/(tree|file)$/);
      expect(query).toMatchObject({ repository: 'acme/widgets', sha: SHA });
    }
    expect(reads).toContainEqual(['/repository-explorer/tree', { repository: 'acme/widgets', sha: SHA, path: 'src' }]);
  });

  it('says an incomplete root may miss top-level entries and opens a directory by path', async () => {
    renderExplorer();
    expect(await screen.findByText(/top-level entries may be missing/)).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox', { name: 'Directory path' }), { target: { value: '/src/' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));

    expect(await screen.findByText('index.ts')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/repository-explorer/tree', expect.objectContaining({ query: { repository: 'acme/widgets', sha: SHA, path: 'src' } }));
  });

  it('pages a long file with the cursor and shows the joined text', async () => {
    renderExplorer();
    fireEvent.click(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));

    await waitFor(() => expect(screen.getByTestId('repository-explorer-file').querySelector('code')?.textContent).toBe('hello world'));
    expect(api.get).toHaveBeenCalledWith('/repository-explorer/file', expect.objectContaining({ query: { repository: 'acme/widgets', sha: SHA, path: 'README.md', cursor: 'page-2' } }));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('searches only on submit and opens a hit', async () => {
    renderExplorer();
    await screen.findByText('README.md');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search code' }), { target: { value: 'needle' } });
    expect(api.get.mock.calls.some(([path]) => String(path).endsWith('/search'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    fireEvent.click(await screen.findByRole('button', { name: 'src/index.ts' }));
    expect(await screen.findByText('hello')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/repository-explorer/search', expect.objectContaining({ query: { repository: 'acme/widgets', query: 'needle' } }));
  });

  it('opens a workspace at the explored commit with promoteFrom and no secret opt-in', async () => {
    api.request.mockResolvedValue({ data: { workspaceId: `ws_${'b'.repeat(24)}` } });
    renderExplorer();
    fireEvent.click(await screen.findByRole('button', { name: 'Open workspace at this commit' }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/workspaces/$workspaceId', params: { workspaceId: `ws_${'b'.repeat(24)}` } }));
    const [path, init] = api.request.mock.calls[0]! as [string, { method: string; body: Record<string, unknown> }];
    expect(path).toBe('/workspaces');
    expect(init.method).toBe('POST');
    expect(init.body).toEqual({ promoteFrom: { repository: 'acme/widgets', githubRepositoryId: 4242, commitSha: SHA }, idempotencyKey: expect.any(String) });
    expect(init.body).not.toHaveProperty('confirmEnvironmentInjection');
  });

  it('keeps nothing in browser storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    renderExplorer();
    fireEvent.click(await screen.findByText('README.md'));
    await screen.findByText('hello');
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('repository explorer model', () => {
  it('builds breadcrumbs, sorts directories first, and joins pages', () => {
    expect(breadcrumb('a/b')).toEqual([{ label: 'root', path: '' }, { label: 'a', path: 'a' }, { label: 'b', path: 'a/b' }]);
    expect(sortEntries([{ name: 'z', path: 'z', type: 'file' }, { name: 'b', path: 'b', type: 'dir' }, { name: 'a', path: 'a', type: 'file' }]).map((entry) => entry.name)).toEqual(['b', 'a', 'z']);
    expect(joinedContent([{ content: 'a' }, { content: 'b' }])).toBe('ab');
  });

  it('explains content it does not show and search results it cannot return', () => {
    expect(unreadableReason({ contentStatus: 'binary' })).toMatch(/Binary/);
    expect(unreadableReason({ contentStatus: 'too_large' })).toMatch(/4 MiB/);
    expect(unreadableReason({ type: 'symlink', target: 'x' })).toMatch(/never followed/);
    expect(unreadableReason({ contentStatus: 'text', content: 'x' })).toBeUndefined();
    expect(searchCaveat({ items: [], truncation: { incompleteResults: true } })).toMatch(/Narrow/);
    expect(searchCaveat({ items: [] })).toBe('');
    expect(promotionRequest('acme/widgets', 1, SHA, 'k')).toEqual({ promoteFrom: { repository: 'acme/widgets', githubRepositoryId: 1, commitSha: SHA }, idempotencyKey: 'k' });
  });
});
