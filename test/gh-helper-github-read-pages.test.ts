import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runFixture } from './fixture-process.js';

const helper = resolve(import.meta.dirname, '../worker/gh-helper.sh');
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

/** Runs the real helper with a `gh` stand-in that records its argv and runs `stub` for its output. */
function run(args: string[], stub = '', env: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gh-helper-read-'));
  directories.push(directory);
  const log = join(directory, 'calls.log');
  writeFileSync(join(directory, 'gh'), `#!/bin/bash\nprintf '%s\\0' "$@" >> "${log}"\nprintf '\\n--\\n' >> "${log}"\n${stub}\n`);
  chmodSync(join(directory, 'gh'), 0o755);
  const result = runFixture('bash', [helper, ...args], {
    input: 'dummy_token\n',
    encoding: 'utf8',
    env: { PATH: `${directory}:${process.env.PATH ?? ''}`, GH_REPO: 'acme/widgets', HOME: directory, TMPDIR: directory, ...env }
  });
  let calls: string[][] = [];
  try {
    calls = readFileSync(log, 'utf8').split('\n--\n').filter(Boolean).map((chunk) => chunk.split('\0').filter((part, index, all) => part !== '' || index < all.length - 1));
  } catch { /* the helper rejected the input before calling gh */ }
  return { ...result, calls };
}

const cap = '100000';
const commit = 'c'.repeat(40);
const blob = 'f'.repeat(40);
/** A gh stand-in whose GraphQL lookup returns `file` (JSON or null) at the resolved commit. */
const graphql = (file: string, extra = '') => [
  'case "$*" in',
  `  *graphql*) echo '{"data":{"repository":{"object":{"oid":"${commit}","file":${file}}}}}';;`,
  extra,
  'esac'
].join('\n');
/** A gh stand-in answering GraphQL with file null, the given errors, and gh's exit status for a partial response. */
const graphqlErrors = (errors: unknown[]) =>
  `echo '${JSON.stringify({ data: { repository: { object: { oid: commit, file: null } } }, errors })}'; echo "gh: GraphQL error" >&2; exit 1`;

describe('gh-helper pr_diff', () => {
  it('reads the pull request around one capped files page and joins the three responses', () => {
    const stub = [
      'case "$*" in',
      '  *"pulls/12/files"*) echo \'[{"filename":"a.ts","patch":"@@","previous_filename":"old.ts","status":"renamed","additions":1,"deletions":0,"changes":1,"blob_url":"x"}]\';;',
      '  *"pulls/12"*) echo \'{"baseSha":"b","headSha":"h","changedFiles":1}\';;',
      'esac'
    ].join('\n');
    const result = run(['pr_diff', '12', '3', '30', cap], stub);
    expect(result.status).toBe(0);
    expect(result.calls.map((call) => call.slice(0, 4))).toEqual([
      ['api', 'repos/{owner}/{repo}/pulls/12', '--jq', expect.stringContaining('baseSha')],
      ['api', '-X', 'GET', 'repos/{owner}/{repo}/pulls/12/files'],
      ['api', 'repos/{owner}/{repo}/pulls/12', '--jq', expect.stringContaining('baseSha')]
    ]);
    expect(result.calls[1]).toEqual(expect.arrayContaining(['per_page=30', 'page=3']));
    expect(result.calls[1]).not.toContain('--jq');
    expect(JSON.parse(result.stdout)).toEqual({
      baseSha: 'b', headSha: 'h', changedFiles: 1, baseShaAfter: 'b', headShaAfter: 'h',
      files: [{ filename: 'a.ts', previousFilename: 'old.ts', status: 'renamed', additions: 1, deletions: 0, changes: 1, patch: '@@' }]
    });
  });

  it('stops at the download cap with its marker instead of parsing a partial response', () => {
    const stub = 'case "$*" in *"pulls/12/files"*) head -c 5000 /dev/zero | tr "\\0" x;; *) echo \'{"baseSha":"b","headSha":"h","changedFiles":1}\';; esac';
    const result = run(['pr_diff', '12', '1', '30', '1000'], stub);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('GITHUB_READ_DOWNLOAD_CAP_EXCEEDED');
    expect(result.stdout).toBe('');
  });

  it('fails with GitHub\'s error when any read is refused', () => {
    const result = run(['pr_diff', '12', '1', '30', cap], 'case "$*" in *files*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;; *) echo "{}";; esac');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('HTTP 404');
  });

  it('refuses non-numeric arguments before calling GitHub', () => {
    const result = run(['pr_diff', '12', '1;rm', '30', cap]);
    expect(result.stderr).toContain('Page must be a positive integer');
    expect(result.calls).toHaveLength(0);
  });
});

describe('gh-helper file_read', () => {
  const max = '4194304';

  it('resolves the revision to a commit, passes the path as a GraphQL variable, and reads a file blob by ID', () => {
    const stub = graphql(`{"mode":33188,"oid":"${blob}","object":{"byteSize":3}}`, `  *"git/blobs/${blob}"*) echo '{"content":"aGkK\\n","encoding":"base64","size":3}';;`);
    const result = run(['file_read', 'docs/a b?#.md', 'feature/x', max, cap], stub);
    expect(result.status).toBe(0);
    expect(result.calls[0]).toEqual(expect.arrayContaining(['graphql', 'owner=acme', 'repo=widgets', 'expression=feature/x^{commit}', 'path=docs/a b?#.md']));
    expect(result.calls[1]!.slice(0, 2)).toEqual(['api', `repos/{owner}/{repo}/git/blobs/${blob}`]);
    expect(JSON.parse(result.stdout)).toEqual({ commitSha: commit, exists: true, type: 'file', sha: blob, size: 3, encoding: 'base64', content: 'aGkK\n' });
  });

  it('returns a symlink\'s own blob, never the content of the file it points to', () => {
    const target = Buffer.from('../README.md').toString('base64');
    const stub = graphql(`{"mode":40960,"oid":"${blob}","object":{"byteSize":12}}`, `  *"git/blobs/${blob}"*) echo '{"content":"${target}","encoding":"base64"}';;`);
    const result = run(['file_read', 'AGENTS.md', 'main', max, cap], stub);
    expect(JSON.parse(result.stdout)).toEqual({ commitSha: commit, exists: true, type: 'symlink', sha: blob, encoding: 'base64', content: target });
  });

  it('lists a directory from its tree with each entry typed by mode', () => {
    const tree = 'd'.repeat(40);
    const entries = JSON.stringify({ truncated: false, tree: [
      { path: 'a.ts', mode: '100644', type: 'blob', size: 4, sha: blob },
      { path: 'link', mode: '120000', type: 'blob', size: 7, sha: blob },
      { path: 'lib', mode: '040000', type: 'tree', sha: tree },
      { path: 'vendor', mode: '160000', type: 'commit', sha: commit }
    ] });
    const stub = graphql(`{"mode":16384,"oid":"${tree}","object":{}}`, `  *"git/trees/${tree}"*) echo '${entries}';;`);
    const result = run(['file_read', 'src', 'main', max, cap], stub);
    const page = JSON.parse(result.stdout);
    expect(page).toMatchObject({ type: 'dir', sha: tree, entriesTruncatedUpstream: false });
    expect(page.entries.map((entry: { path: string; type: string }) => [entry.path, entry.type])).toEqual([
      ['src/a.ts', 'file'], ['src/link', 'symlink'], ['src/lib', 'dir'], ['src/vendor', 'submodule']
    ]);
  });

  it('reports a submodule commit without reading anything else', () => {
    const result = run(['file_read', 'vendor', 'main', max, cap], graphql(`{"mode":57344,"oid":"${blob}","object":null}`));
    expect(result.calls).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({ commitSha: commit, exists: true, type: 'submodule', sha: blob });
  });

  it('does not download a file above the size cap', () => {
    const result = run(['file_read', 'huge.bin', 'main', max, cap], graphql(`{"mode":33188,"oid":"${blob}","object":{"byteSize":50000000}}`));
    expect(result.calls).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({ commitSha: commit, exists: true, type: 'file', sha: blob, size: 50_000_000 });
  });

  it('reports a path absent at the commit only for GitHub\'s NOT_FOUND on the file field', () => {
    const missing = run(['file_read', 'nope.txt', 'main', max, cap], graphqlErrors([{ type: 'NOT_FOUND', path: ['repository', 'object', 'file'], message: 'Could not resolve file' }]));
    expect(missing.status).toBe(0);
    expect(JSON.parse(missing.stdout)).toEqual({ commitSha: commit, exists: false });
  });

  it.each([
    ['a permission refusal', [{ type: 'FORBIDDEN', path: ['repository', 'object', 'file'], message: 'Resource not accessible by integration' }]],
    ['an upstream failure', [{ type: 'INTERNAL', path: ['repository', 'object', 'file'], message: 'Something went wrong' }]],
    ['NOT_FOUND on another field', [{ type: 'NOT_FOUND', path: ['repository'], message: 'Could not resolve to a Repository' }]],
    ['NOT_FOUND beside another error', [
      { type: 'NOT_FOUND', path: ['repository', 'object', 'file'], message: 'Could not resolve file' },
      { type: 'FORBIDDEN', path: ['repository', 'object', 'file'], message: 'Resource not accessible by integration' }
    ]]
  ])('fails with gh\'s status on %s instead of reporting the path absent', (_name, errors) => {
    const result = run(['file_read', 'a.ts', 'main', max, cap], graphqlErrors(errors));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  });

  it('fails for an unknown revision', () => {
    const unknown = run(['file_read', 'a.ts', 'deadbeef', max, cap], 'echo \'{"data":{"repository":{"object":null}}}\'');
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain('HTTP 404');
  });

  it.each(['../secret', 'a//b', './a', 'a/', '/etc/passwd'])('refuses the path %s before calling GitHub', (path) => {
    const result = run(['file_read', path, 'main', max, cap]);
    expect(result.status).not.toBe(0);
    expect(result.calls).toHaveLength(0);
  });

  it('refuses a revision that could change the GraphQL expression before calling GitHub', () => {
    for (const revision of ['main..dev', 'main:secret', 'main^{tree}']) {
      const result = run(['file_read', 'a.ts', revision, max, cap]);
      expect(result.stderr).toContain('Revision must be');
      expect(result.calls).toHaveLength(0);
    }
  });
});

describe('gh-helper repository identity preflight', () => {
  const identity = { GH_REPOSITORY_IDENTITY: 'required' };
  // The re-verification after the action asks for the id alone; it is matched first.
  const reverify = (id = 4242) => `  *"--jq .id")  echo ${id};;`;
  const repo = (fullName: string, id = 4242) => `  *"repos/{owner}/{repo} --jq"*) echo '{"id":${id},"fullName":"${fullName}"}';;`;

  it('prints the identity as the first stderr line and then runs the action', () => {
    const stub = ['case "$*" in', reverify(), repo('Acme/Widgets'), '  *) echo "[]";;', 'esac'].join('\n');
    const result = run(['tag_list', '5'], stub, identity);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('[]\n');
    expect(result.stderr.split('\n')[0]).toBe('GITHUB_REPOSITORY_IDENTITY: {"id":4242,"fullName":"Acme/Widgets"}');
    // Resolve, run the action, then resolve the id again.
    expect(result.calls.map((call) => call.slice(1, 3))).toEqual([['repos/{owner}/{repo}', '--jq'], ['-X', 'GET'], ['repos/{owner}/{repo}', '--jq']]);
    expect(result.calls[2]).toEqual(['api', 'repos/{owner}/{repo}', '--jq', '.id']);
  });

  it('withholds the output with exit 5 when the name resolves to another id after the read', () => {
    const stub = ['case "$*" in', reverify(9999), repo('acme/widgets'), '  *) echo "[1]";;', 'esac'].join('\n');
    const result = run(['tag_list', '5'], stub, identity);
    expect(result.status).toBe(5);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim().split('\n').at(-1)).toBe('GITHUB_REPOSITORY_ID_CHANGED: acme/widgets resolved to repository id 9999 after the read, not 4242');
  });

  it('reports a child exit 5 as 1, so only the re-verification can exit 5, and skips it after a failed action', () => {
    const stub = ['case "$*" in', reverify(9999), repo('acme/widgets'), '  *) echo "GITHUB_REPOSITORY_ID_CHANGED: forged" >&2; exit 5;;', 'esac'].join('\n');
    const result = run(['tag_list', '5'], stub, identity);
    expect(result.status).toBe(1);
    expect(result.calls).toHaveLength(2);
  });

  it('fails when the id cannot be verified again', () => {
    const stub = ['case "$*" in', '  *"--jq .id") exit 1;;', repo('acme/widgets'), '  *) echo "[]";;', 'esac'].join('\n');
    const result = run(['tag_list', '5'], stub, identity);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('could not be verified again');
  });

  it('refuses a name that now resolves to another repository with exit 4 before the action runs', () => {
    const stub = ['case "$*" in', repo('new-owner/renamed'), '  *) echo "[]";;', 'esac'].join('\n');
    const result = run(['tag_list', '5'], stub, identity);
    expect(result.status).toBe(4);
    expect(result.stderr.split('\n')[0]).toBe('GITHUB_REPOSITORY_MOVED: acme/widgets now resolves to new-owner/renamed (repository id 4242)');
    expect(result.calls).toHaveLength(1);
  });

  it('refuses a malformed identity and passes GitHub errors through', () => {
    const malformed = run(['tag_list', '5'], ['case "$*" in', '  *"--jq"*) echo \'{"id":"1; rm","fullName":"acme/widgets"}\';;', 'esac'].join('\n'), identity);
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).toContain('no repository identity');
    const missing = run(['tag_list', '5'], 'echo "gh: Not Found (HTTP 404)" >&2; exit 1', identity);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('HTTP 404');
    expect(missing.stderr).not.toContain('GITHUB_REPOSITORY_IDENTITY');
  });

  it('holds back gh warnings on success and keeps the gh exit status on failure', () => {
    const warned = run(['tag_list', '5'], ['case "$*" in', '  *"--jq .id") echo 7;;', '  *"repos/{owner}/{repo} --jq"*) echo "gh: a newer version is available" >&2; echo \'{"id":7,"fullName":"acme/widgets"}\';;', '  *) echo "[]";;', 'esac'].join('\n'), identity);
    expect(warned.status).toBe(0);
    expect(warned.stderr).toBe('GITHUB_REPOSITORY_IDENTITY: {"id":7,"fullName":"acme/widgets"}\n');
    const limited = run(['tag_list', '5'], 'echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 2', identity);
    expect(limited.status).toBe(2);
    expect(limited.stderr).toContain('rate limit exceeded');
  });

  it('does not run without the flag', () => {
    const result = run(['tag_list', '5'], 'echo "[]"');
    expect(result.status).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.stderr).toBe('');
  });
});

describe('gh-helper repository_info', () => {
  const repository = '{"id":4242,"fullName":"acme/widgets","defaultBranch":"main","visibility":"private"}';

  it('returns selected fields and the head SHA of the default branch', () => {
    const stub = [
      'case "$*" in',
      `  *"commits/main"*) echo "${commit}";;`,
      `  *"repos/{owner}/{repo} --jq"*) echo '${repository}';;`,
      'esac'
    ].join('\n');
    const result = run(['repository_info'], stub);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ...JSON.parse(repository), revision: 'main', headSha: commit });
    expect(result.calls[0]).toEqual(['api', 'repos/{owner}/{repo}', '--jq', expect.stringContaining('defaultBranch: .default_branch')]);
    expect(result.calls[1]).toEqual(['api', '-H', 'Accept: application/vnd.github.sha', 'repos/{owner}/{repo}/commits/main']);
  });

  it('resolves a requested revision and reports an empty repository as headSha null', () => {
    const atTag = run(['repository_info', 'v1.0.0'], [
      'case "$*" in', `  *"commits/v1.0.0"*) echo "${commit}";;`, `  *) echo '${repository}';;`, 'esac'
    ].join('\n'));
    expect(JSON.parse(atTag.stdout)).toMatchObject({ revision: 'v1.0.0', headSha: commit });
    const empty = run(['repository_info'], [
      'case "$*" in', '  *"commits/"*) echo "gh: Git Repository is empty. (HTTP 409)" >&2; exit 1;;', `  *) echo '${repository}';;`, 'esac'
    ].join('\n'));
    expect(empty.status).toBe(0);
    expect(JSON.parse(empty.stdout)).toMatchObject({ headSha: null });
  });

  it('refuses an option-like or traversing revision before calling gh, and fails on other errors', () => {
    for (const revision of ['--jq=.', 'a/../b']) {
      const result = run(['repository_info', revision]);
      expect(result.status).toBe(1);
      expect(result.calls).toHaveLength(0);
    }
    const denied = run(['repository_info'], [
      'case "$*" in', '  *"commits/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;', `  *) echo '${repository}';;`, 'esac'
    ].join('\n'));
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain('HTTP 404');
  });
});

describe('gh-helper tree_list', () => {
  const tree = '{"sha":"t","truncated":false,"tree":[{"path":"a.ts","mode":"100644","type":"blob","sha":"1","size":3},{"path":"lib","mode":"040000","type":"tree","sha":"2"},{"path":"lib/l","mode":"120000","type":"blob","sha":"3","size":1},{"path":"vendor","mode":"160000","type":"commit","sha":"4"}]}';
  const rootGraphql = `  *graphql*) echo '{"data":{"repository":{"object":{"oid":"${commit}","tree":{"oid":"${blob}"}}}}}';;`;

  it('walks the root tree recursively through the download cap and cuts at the entry limit', () => {
    const stub = ['case "$*" in', rootGraphql, `  *"git/trees/"*) echo '${tree}';;`, 'esac'].join('\n');
    const result = run(['tree_list', '', 'HEAD', '3', cap], stub);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      commitSha: commit, exists: true, type: 'dir', treeSha: blob, truncatedUpstream: false, entriesListed: 4,
      entries: [
        { path: 'a.ts', sha: '1', size: 3, type: 'file' },
        { path: 'lib', sha: '2', size: null, type: 'dir' },
        { path: 'lib/l', sha: '3', size: 1, type: 'symlink' }
      ]
    });
    expect(result.calls[1]).toEqual(['api', `repos/{owner}/{repo}/git/trees/${blob}?recursive=1`]);
    expect(result.calls[0]).toEqual(expect.arrayContaining(['expression=HEAD^{commit}']));
  });

  it('prefixes entries with the requested directory and reports a non-directory or absent path', () => {
    const dir = run(['tree_list', 'src', 'main', '10', cap], graphql('{"mode":16384,"oid":"' + blob + '"}', `  *"git/trees/"*) echo '${tree}';;`));
    expect(JSON.parse(dir.stdout).entries[0]).toMatchObject({ path: 'src/a.ts' });
    expect(dir.calls[0]).toEqual(expect.arrayContaining(['path=src']));
    const file = run(['tree_list', 'README.md', 'main', '10', cap], graphql('{"mode":33188,"oid":"' + blob + '"}'));
    expect(JSON.parse(file.stdout)).toEqual({ commitSha: commit, exists: true, type: 'not_directory' });
    const absent = run(['tree_list', 'gone', 'main', '10', cap], graphqlErrors([{ type: 'NOT_FOUND', path: ['repository', 'object', 'file'] }]));
    expect(JSON.parse(absent.stdout)).toEqual({ commitSha: commit, exists: false });
  });

  it('reports a tree over the download cap with the cap marker and refuses bad input before calling gh', () => {
    const big = run(['tree_list', '', 'HEAD', '10', '10'], ['case "$*" in', rootGraphql, `  *"git/trees/"*) echo '${tree}';;`, 'esac'].join('\n'));
    expect(big.status).toBe(3);
    expect(big.stderr).toContain('GITHUB_READ_DOWNLOAD_CAP_EXCEEDED: a GitHub response exceeded 10 bytes');
    for (const args of [['../x', 'main', '10', cap], ['src', '--x', '10', cap], ['src', 'main', 'many', cap]]) {
      const refused = run(['tree_list', ...args]);
      expect(refused.status).toBe(1);
      expect(refused.calls).toHaveLength(0);
    }
  });
});

describe('gh-helper code_search', () => {
  const hit = (fullName = 'acme/widgets', id = 4242) => ({
    name: 'a.ts', path: 'src/a.ts', sha: blob, html_url: 'https://github.com/acme/widgets/blob/main/src/a.ts', score: 1,
    repository: { id, full_name: fullName, private: true, owner: { login: 'acme' } },
    text_matches: [{ property: 'content', fragment: 'const needle = 1;' }, { property: 'path', fragment: 'src/a.ts' }]
  });
  const respond = (body: unknown) => `echo '${JSON.stringify(body)}'`;

  it('searches only the bound repository through the download cap and returns selected fields', () => {
    const result = run(['code_search', 'needle path:src', '2', '20', cap], respond({ total_count: 21, incomplete_results: false, items: [hit()] }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      totalCount: 21, incompleteResults: false,
      items: [{ path: 'src/a.ts', name: 'a.ts', sha: blob, url: 'https://github.com/acme/widgets/blob/main/src/a.ts', repositoryId: 4242, fragments: ['const needle = 1;'] }]
    });
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toEqual([
      'api', '-X', 'GET', '-H', 'Accept: application/vnd.github.text-match+json', 'search/code',
      '-f', 'q=repo:acme/widgets needle path:src', '-f', 'per_page=20', '-f', 'page=2'
    ]);
  });

  it('refuses a result from any other repository instead of filtering it', () => {
    const result = run(['code_search', 'needle', '1', '20', cap], respond({ total_count: 2, incomplete_results: false, items: [hit(), hit('evil/x', 1)] }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('outside acme/widgets');
  });

  it('refuses widening qualifiers and out-of-range pages before calling gh', () => {
    for (const query of ['needle repo:evil/x', 'needle OR x', '(needle)', 'needle "open', 'path:src', 'needle org:evil', 'x'.repeat(201), 'needle\u0001', 'foo \\" repo:evil/x "', 'foo \\"" repo:evil/x', 'needle\\']) {
      const refused = run(['code_search', query, '1', '20', cap]);
      expect(refused.status, query).toBe(1);
      expect(refused.calls).toHaveLength(0);
    }
    for (const [page, perPage] of [['0', '20'], ['1', '101'], ['51', '20'], ['x', '20']] as const) {
      const refused = run(['code_search', 'needle', page, perPage, cap]);
      expect(refused.status).toBe(1);
      expect(refused.calls).toHaveLength(0);
    }
    const literal = run(['code_search', '"repo:evil/x" -path:test language:c++', '50', '20', cap], respond({ total_count: 0, incomplete_results: false, items: [] }));
    expect(literal.status).toBe(0);
  });

  it('reports a response over the download cap and passes GitHub errors through', () => {
    const big = run(['code_search', 'needle', '1', '20', '10'], respond({ total_count: 1, incomplete_results: false, items: [hit()] }));
    expect(big.status).toBe(3);
    expect(big.stderr).toContain('GITHUB_READ_DOWNLOAD_CAP_EXCEEDED');
    const limited = run(['code_search', 'needle', '1', '20', cap], 'echo "gh: You have exceeded a secondary rate limit (HTTP 403)" >&2; exit 1');
    expect(limited.status).toBe(1);
    expect(limited.stderr).toContain('secondary rate limit');
  });
});

describe('gh-helper batch_read', () => {
  const max = '4194304';
  const repositoryJson = '{"id":4242,"fullName":"acme/widgets","defaultBranch":"main","visibility":"private"}';
  /** A gh stand-in: repository metadata, the revision resolving to `commit`, and one GraphQL answer per path. */
  const stub = (files: Record<string, string>, extra = '') => [
    'case "$*" in',
    `  *"repos/{owner}/{repo}/commits/"*) echo '${commit}';;`,
    `  *"repos/{owner}/{repo} --jq"*) echo '${repositoryJson}';;`,
    ...Object.entries(files).map(([path, answer]) => `  *graphql*"path=${path} "*) ${answer};;`),
    `  *"git/blobs/${blob}"*) echo '{"content":"aGkK\\n","encoding":"base64","size":3}';;`,
    extra,
    'esac'
  ].join('\n');
  const fileAt = `echo '{"data":{"repository":{"object":{"oid":"${commit}","file":{"mode":33188,"oid":"${blob}","object":{"byteSize":3}}}}}}'`;
  const items = (...paths: string[]) => JSON.stringify(paths.map((path) => ({ action: 'file_read', path })));

  it('resolves the revision once and reads every item at that commit in one helper run', () => {
    const result = run(['batch_read', 'main', max, cap, items('a.ts', 'b c.ts')], stub({ 'a.ts': fileAt, 'b c.ts': fileAt }));
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({ commitSha: commit, repository: { id: 4242, revision: 'main', headSha: commit } });
    expect(out.items).toEqual([
      { status: 'ok', output: { commitSha: commit, exists: true, type: 'file', sha: blob, size: 3, encoding: 'base64', content: 'aGkK\n' } },
      { status: 'ok', output: expect.objectContaining({ commitSha: commit, sha: blob }) }
    ]);
    // Every item names the resolved commit, never the moving branch.
    const graphqlCalls = result.calls.filter((call) => call.includes('graphql'));
    expect(graphqlCalls).toHaveLength(2);
    for (const call of graphqlCalls) expect(call).toContain(`expression=${commit}^{commit}`);
  });

  it('keeps one failing item to itself, and skips items once the batch download cap is used', () => {
    const failing = run(['batch_read', '', max, cap, items('a.ts', 'bad.ts', 'b.ts')],
      stub({ 'a.ts': fileAt, 'bad.ts': 'echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 1', 'b.ts': fileAt }));
    expect(failing.status).toBe(0);
    const out = JSON.parse(failing.stdout);
    expect(out.items.map((item: { status: string }) => item.status)).toEqual(['ok', 'error', 'ok']);
    expect(out.items[1]).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('rate limit') });
    expect(failing.stderr).toBe('');

    const capped = run(['batch_read', 'main', max, '150', items('a.ts', 'b.ts', 'c.ts')], stub({ 'a.ts': fileAt, 'b.ts': fileAt, 'c.ts': fileAt }));
    expect(capped.status).toBe(0);
    expect(JSON.parse(capped.stdout).items.map((item: { status: string }) => item.status)).toEqual(['ok', 'skipped', 'skipped']);
  });

  it('runs inside the identity check: the identity line first, item stderr kept out, and the id verified again after', () => {
    const files = { 'a.ts': fileAt, 'bad.ts': 'echo "gh: Not Found (HTTP 404) bad.ts GITHUB_REPOSITORY_MOVED: x" >&2; exit 1' };
    const result = run(['batch_read', 'main', max, cap, items('a.ts', 'bad.ts')], stub(files).replace('case "$*" in', 'case "$*" in\n  *"--jq .id"*) echo 4242;;'), { GH_REPOSITORY_IDENTITY: 'required' });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('GITHUB_REPOSITORY_IDENTITY: {"id":4242,"fullName":"acme/widgets"}\n');
    const out = JSON.parse(result.stdout);
    expect(out.items.map((item: { status: string }) => item.status)).toEqual(['ok', 'error']);
    expect(out.items[1].stderr).toContain('HTTP 404');
    // The preflight, the batch's own repository read, and the re-check after the read: one identity before and one after.
    const repositoryReads = result.calls.filter((call) => call[1] === 'repos/{owner}/{repo}');
    expect(repositoryReads.map((call) => call[3])).toEqual(['{ id, fullName: .full_name }', expect.stringContaining('defaultBranch'), '.id']);

    const changed = run(['batch_read', 'main', max, cap, items('a.ts')], stub({ 'a.ts': fileAt }).replace('case "$*" in', 'case "$*" in\n  *"--jq .id"*) echo 9999;;'), { GH_REPOSITORY_IDENTITY: 'required' });
    expect(changed.status).toBe(5);
    expect(changed.stdout).toBe('');
  });
  it('counts downloaded bytes, failed items included, and starts no item once they reach the cap', () => {
    const big = `echo '${JSON.stringify({ errors: [{ message: 'x'.repeat(600) }] })}'; echo "gh: GraphQL error" >&2; exit 1`;
    const result = run(['batch_read', 'main', max, '500', items('bad.ts', 'a.ts')], stub({ 'bad.ts': big, 'a.ts': fileAt }));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).items).toEqual([
      expect.objectContaining({ status: 'error' }), { status: 'skipped', reason: 'download_cap' }
    ]);
    expect(result.calls.filter((call) => call.includes('path=a.ts'))).toHaveLength(0);
  });

  const startedAgo = (seconds: number) => ({ CHM_HELPER_STARTED: String(Math.floor(Date.now() / 1000) - seconds) });

  it('starts no item 40 seconds after the helper started, and fails retryably when the re-check has no time left', () => {
    const late = run(['batch_read', 'main', max, cap, items('a.ts')], stub({ 'a.ts': fileAt }), startedAgo(45));
    expect(late.status).toBe(0);
    expect(JSON.parse(late.stdout).items).toEqual([{ status: 'skipped', reason: 'time' }]);

    // Too late to even resolve the revision: the batch fails retryably before reading anything.
    const resolve = run(['batch_read', 'main', max, cap, items('a.ts')], stub({ 'a.ts': fileAt }), startedAgo(55));
    expect(resolve.status).toBe(1);
    expect(resolve.stdout).toBe('');
    expect(resolve.stderr).toContain('ran out of time; temporary failure');
  });

  it('withholds the batch when the identity re-check cannot finish before its deadline', () => {
    const recheck = run(['batch_read', 'main', max, cap, items('a.ts')], stub({ 'a.ts': fileAt }).replace('case "$*" in', 'case "$*" in\n  *"--jq .id"*) sleep 30;;'),
      { GH_REPOSITORY_IDENTITY: 'required', ...startedAgo(47) });
    expect(recheck.status).toBe(1);
    expect(recheck.stdout).toBe('');
    expect(recheck.stderr).toContain('ran out of time; temporary failure');
  }, 25_000);

  it('stops an item still running at the item deadline with timeout\'s exit 124', () => {
    // Leaves about 5 seconds before the 40-second start limit, so a loaded machine still starts the item.
    const result = run(['batch_read', 'main', max, cap, items('slow.ts')], stub({ 'slow.ts': 'sleep 30' }), startedAgo(35));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).items).toEqual([expect.objectContaining({ status: 'error', exitCode: 124 })]);
  }, 40_000);
  it('fails the whole batch with GitHub\'s error when the revision does not resolve', () => {
    const result = run(['batch_read', 'nope', max, cap, items('a.ts')],
      ['case "$*" in', '  *"commits/"*) echo "gh: No commit found for SHA: nope (HTTP 422)" >&2; exit 1;;', `  *) echo '${repositoryJson}';;`, 'esac'].join('\n'));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('HTTP 422');
    expect(result.stdout).toBe('');
  });

  it('refuses malformed batches before calling gh', () => {
    const many = JSON.stringify(Array.from({ length: 21 }, () => ({ action: 'file_read', path: 'a' })));
    for (const batch of ['[]', 'not json', many, '[{"action":"code_search","query":"x"}]', '[{"action":"file_read"}]', '[{"action":"tree_list","maxEntries":"x"}]']) {
      const refused = run(['batch_read', 'main', max, cap, batch]);
      expect(refused.status, batch).toBe(1);
      expect(refused.calls).toHaveLength(0);
    }
    expect(run(['batch_read', '--x', max, cap, items('a')]).calls).toHaveLength(0);
  });
});
