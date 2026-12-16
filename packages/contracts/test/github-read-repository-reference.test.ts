import { describe, expect, it } from 'vitest';
import { BATCH_READ_MAX_ITEMS, codeSearchQueryProblem, GITHUB_READ_ACTIONS, GitHubListedRepositorySchema, parseGitHubRepositoryReference, TOOL_SCHEMA_BY_NAME } from '../src/index.js';

const required: Record<string, Record<string, unknown>> = {
  pr_view: { prNumber: 1 }, pr_reviews: { prNumber: 1 }, pr_review_threads: { prNumber: 1 }, pr_diff: { prNumber: 1 },
  issue_view: { issueNumber: 1 }, compare: { base: 'main', head: 'dev' }, ref_get: { ref: 'refs/heads/main' },
  commit_status_get: { sha: 'main' }, check_runs_list: { sha: 'main' }, workflow_run_view: { runId: 1 },
  file_read: { path: 'README.md', sha: 'main' }, code_search: { query: 'needle' }, batch_read: { items: [{ action: 'file_read', path: 'README.md' }] }
};

describe('github_read repository reference', () => {
  it('canonicalizes owner/name and github.com URLs', () => {
    const canonical = { owner: 'acme', name: 'widgets.js', fullName: 'acme/widgets.js', repositoryUrl: 'https://github.com/acme/widgets.js.git' };
    expect(parseGitHubRepositoryReference('acme/widgets.js')).toEqual(canonical);
    expect(parseGitHubRepositoryReference('https://github.com/acme/widgets.js')).toEqual(canonical);
    expect(parseGitHubRepositoryReference('https://github.com/acme/widgets.js.git')).toEqual(canonical);
  });

  it('accepts every repositoryUrl shape github_repositories_list can return', () => {
    for (const url of ['https://github.com/a/b.git', 'https://github.com/Org_1/repo.name-x.git', `https://github.com/${'o'.repeat(39)}/${'r'.repeat(100)}.git`]) {
      expect(GitHubListedRepositorySchema.shape.repositoryUrl.safeParse(url).success, url).toBe(true);
      expect(parseGitHubRepositoryReference(url)?.repositoryUrl, url).toBe(url);
    }
  });

  it.each([
    'acme', 'acme/..', 'acme/.', 'acme/widgets/extra', '../acme/widgets', '-acme/widgets', 'acme-/widgets', 'acme/wid gets',
    'http://github.com/acme/widgets', 'https://gitlab.com/acme/widgets', 'https://token@github.com/acme/widgets', 'https://github.com/acme/widgets?x=1'
  ])('refuses %s', (value) => {
    expect(parseGitHubRepositoryReference(value)).toBeUndefined();
    expect(TOOL_SCHEMA_BY_NAME.github_read.safeParse({ repository: value, action: 'issue_list' }).success).toBe(false);
  });

  it('keeps the reference through every read action, so the discriminated union never strips it', () => {
    for (const action of GITHUB_READ_ACTIONS) {
      const parsed = TOOL_SCHEMA_BY_NAME.github_read.parse({ repository: 'acme/widgets', action, ...required[action] }) as Record<string, unknown>;
      expect(parsed, action).toMatchObject({ repository: 'acme/widgets', action });
    }
  });

  it('is mutually exclusive with workspace selectors', () => {
    expect(TOOL_SCHEMA_BY_NAME.github_read.safeParse({ repository: 'acme/widgets', workspaceId: `ws_${'a'.repeat(24)}`, action: 'issue_list' }).success).toBe(false);
    expect(TOOL_SCHEMA_BY_NAME.github_read.safeParse({ repository: 'acme/widgets', repositoryId: 'app', action: 'issue_list' }).success).toBe(false);
  });

  it('leaves workspace-bound calls and github_action unchanged', () => {
    const workspaceRead = TOOL_SCHEMA_BY_NAME.github_read.parse({ workspaceId: `ws_${'a'.repeat(24)}`, action: 'issue_list' }) as Record<string, unknown>;
    expect(workspaceRead.repository).toBeUndefined();
    // github_action never gains a workspace-free path: the field is dropped and the call stays workspace-bound.
    const action = TOOL_SCHEMA_BY_NAME.github_action.parse({ repository: 'acme/widgets', action: 'issue_list' }) as Record<string, unknown>;
    expect(action.repository).toBeUndefined();
  });

  describe('tree_list and repository_info', () => {
    const read = () => TOOL_SCHEMA_BY_NAME.github_read;

    it('are github_read-only actions that accept a repository reference', () => {
      expect(GITHUB_READ_ACTIONS).toEqual(expect.arrayContaining(['tree_list', 'repository_info']));
      for (const action of ['tree_list', 'repository_info']) {
        expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse({ workspaceId: `ws_${'a'.repeat(24)}`, action })).toThrow();
      }
      expect(read().parse({ repository: 'acme/widgets', action: 'repository_info' })).toEqual({ repository: 'acme/widgets', action: 'repository_info' });
      expect(read().parse({ repository: 'acme/widgets', action: 'repository_info', sha: 'v1.0.0' })).toMatchObject({ sha: 'v1.0.0' });
    });

    it('defaults tree_list to the whole tree at HEAD with 1,000 entries and bounds maxEntries', () => {
      expect(read().parse({ repository: 'acme/widgets', action: 'tree_list' })).toEqual({ repository: 'acme/widgets', action: 'tree_list', sha: 'HEAD', maxEntries: 1_000 });
      expect(read().parse({ repository: 'acme/widgets', action: 'tree_list', path: 'src/lib', sha: 'main', maxEntries: 10_000 })).toMatchObject({ path: 'src/lib', maxEntries: 10_000 });
      for (const maxEntries of [0, 10_001, 1.5]) {
        expect(() => read().parse({ repository: 'acme/widgets', action: 'tree_list', maxEntries })).toThrow();
      }
    });

    it('refuses traversal, option-like revisions, and revision ranges', () => {
      for (const input of [{ path: '../x' }, { path: 'a/./b' }, { sha: '--output=x' }, { sha: 'main..dev' }]) {
        expect(() => read().parse({ repository: 'acme/widgets', action: 'tree_list', ...input })).toThrow();
      }
      expect(() => read().parse({ repository: 'acme/widgets', action: 'repository_info', sha: '-x' })).toThrow();
    });
  });

  describe('code_search', () => {
    const read = () => TOOL_SCHEMA_BY_NAME.github_read;
    const search = (query: string, extra: Record<string, unknown> = {}) => read().parse({ repository: 'acme/widgets', action: 'code_search', query, ...extra });

    it('is a github_read-only action with a bounded page size', () => {
      expect(GITHUB_READ_ACTIONS).toContain('code_search');
      expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse({ workspaceId: `ws_${'a'.repeat(24)}`, action: 'code_search', query: 'x' })).toThrow();
      expect(search('needle')).toEqual({ repository: 'acme/widgets', action: 'code_search', query: 'needle', limit: 20 });
      expect(search('needle', { limit: 100 })).toMatchObject({ limit: 100 });
      for (const limit of [0, 101, 2.5]) expect(() => search('needle', { limit })).toThrow();
    });

    it('accepts search text narrowed by the allowlisted qualifiers and quoted text', () => {
      for (const query of [
        'needle', 'useState path:src/app language:typescript', 'needle -path:test extension:ts filename:index.ts',
        '"repo:evil/x is literal text"', '"a OR (b)"', 'c++ language:c#'
      ]) {
        expect(codeSearchQueryProblem(query), query).toBeUndefined();
        expect(search(query)).toMatchObject({ query });
      }
    });

    it('refuses qualifiers, operators, and grouping that could widen the search past the repository', () => {
      for (const query of [
        '', '   ', 'needle repo:evil/x', 'needle REPO:evil/x', 'needle -repo:acme/widgets', 'needle org:evil', 'needle user:evil',
        'needle fork:true', 'needle in:file', 'needle OR repo', 'needle AND x', 'NOT needle', '(needle)', 'needle path:', 'needle path:"a b"',
        'needle "unbalanced', 'path:src language:go', '""', 'needle\nrepo:x', 'needle\trepo:x', 'x'.repeat(201),
        'foo \\" repo:evil/x "', 'foo \\"" repo:evil/x', 'needle\\', 'path:src\\x needle'
      ]) {
        expect(() => search(query), JSON.stringify(query)).toThrow();
      }
    });
  });
  describe('batch_read', () => {
    const read = () => TOOL_SCHEMA_BY_NAME.github_read;
    const batch = (items: unknown[], extra: Record<string, unknown> = {}) => read().parse({ repository: 'acme/widgets', action: 'batch_read', items, ...extra });
    const file = { action: 'file_read', path: 'src/a.ts' };

    it('is a github_read-only action taking 1 to 20 file_read and tree_list items at one optional sha', () => {
      expect(GITHUB_READ_ACTIONS).toContain('batch_read');
      expect(BATCH_READ_MAX_ITEMS).toBe(20);
      expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse({ workspaceId: `ws_${'a'.repeat(24)}`, action: 'batch_read', items: [file] })).toThrow();
      expect(batch([file, { action: 'tree_list' }], { sha: 'v1.0.0' })).toEqual({
        repository: 'acme/widgets', action: 'batch_read', sha: 'v1.0.0', items: [file, { action: 'tree_list', maxEntries: 1_000 }]
      });
      expect(batch(Array.from({ length: 20 }, () => file)).items).toHaveLength(20);
      expect(read().parse({ workspaceId: `ws_${'a'.repeat(24)}`, action: 'batch_read', items: [file] })).toMatchObject({ action: 'batch_read' });
    });

    it('refuses empty or oversized batches, other actions, per-item revisions or cursors, and traversal', () => {
      for (const items of [
        [], Array.from({ length: 21 }, () => file), [{ action: 'code_search', query: 'x' }], [{ action: 'pr_diff', prNumber: 1 }],
        [{ action: 'repository_info' }], [{ ...file, sha: 'main' }], [{ ...file, cursor: 'abc' }], [{ action: 'file_read' }],
        [{ action: 'file_read', path: '../x' }], [{ action: 'tree_list', path: 'a/./b' }], [{ action: 'tree_list', maxEntries: 10_001 }]
      ]) {
        expect(() => batch(items), JSON.stringify(items)).toThrow();
      }
      expect(() => batch([file], { sha: 'main..dev' })).toThrow();
      expect(() => read().parse({ repository: 'acme/widgets', action: 'batch_read' })).toThrow();
    });
  });
});