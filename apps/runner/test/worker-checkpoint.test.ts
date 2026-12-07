import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeWorkerRequest } from '../../../worker/harness-worker.mjs';
import { isWindows } from './platform-support.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  delete process.env.CH_WORKSPACE_ROOT;
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args
], { cwd, stdio: 'pipe' }).toString();

const SECRET = 'checkpoint-secret-value-0123456789';

function checkout(commit = true) {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-checkpoint-'));
  temporaryDirectories.push(root);
  git(root, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(root, 'README.md'), '# repo\n');
  writeFileSync(join(root, '.gitignore'), 'ignored.log\n');
  if (commit) {
    git(root, 'add', '.');
    git(root, 'commit', '--quiet', '-m', 'initial');
  }
  // A credential helper and an embedded token in the checkout's own Git config.
  git(root, 'config', 'credential.helper', `store --file=${join(root, '.git', 'creds')}`);
  git(root, 'config', 'remote.origin.url', `https://x-access-token:${SECRET}@example.invalid/repo.git`);
  process.env.CH_WORKSPACE_ROOT = root;
  return root;
}

type Checkpoint = { patch: string; files: number; patchBytes: number; skipped: Array<{ path: string; reason: string }>; skippedCount: number };
const checkpoint = async (input: Record<string, unknown> = {}) => {
  const result = await executeWorkerRequest('workspace_recover', { mode: 'checkpoint', ...input });
  expect(result.ok).toBe(true);
  return result.data as Checkpoint;
};

describe.skipIf(isWindows)('workspace checkpoint', () => {
  it('captures tracked changes and untracked files as one patch without changing the index', async () => {
    const root = checkout();
    writeFileSync(join(root, 'README.md'), '# changed\n');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'new.ts'), 'export const value = 1;\n');
    writeFileSync(join(root, 'ignored.log'), 'noise\n');
    const indexBefore = readFileSync(join(root, '.git', 'index'));
    const data = await checkpoint();
    expect(data.files).toBe(2);
    expect(data.patch).toContain('+# changed');
    expect(data.patch).toContain('+++ b/src/new.ts');
    expect(data.patch).not.toContain('ignored.log');
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(indexBefore);
    expect(git(root, 'status', '--porcelain')).toContain('?? src/');
    // The patch applies to a clean copy of HEAD.
    git(root, 'stash', '--include-untracked', '--quiet');
    writeFileSync(join(root, 'checkpoint.patch'), data.patch);
    git(root, 'apply', '--check', 'checkpoint.patch');
  });

  it('never includes Git metadata, credential files or environment values', async () => {
    const root = checkout();
    process.env.CHECKPOINT_TEST_ENV_SECRET = SECRET;
    try {
      writeFileSync(join(root, '.git', 'creds'), `https://user:${SECRET}@example.invalid\n`);
      writeFileSync(join(root, '.env'), `TOKEN=${SECRET}\n`);
      writeFileSync(join(root, '.git-credentials'), `https://user:${SECRET}@example.invalid\n`);
      writeFileSync(join(root, 'deploy.pem'), `-----BEGIN PRIVATE KEY-----\n${SECRET}\n`);
      mkdirSync(join(root, 'config'));
      writeFileSync(join(root, 'config', 'credentials.json'), `{"token":"${SECRET}"}\n`);
      // A link to the process environment is recorded as a link, never read through.
      symlinkSync('/proc/self/environ', join(root, 'environ-link'));
      writeFileSync(join(root, 'notes.txt'), 'safe\n');
      const data = await checkpoint();
      expect(data.patch).not.toContain(SECRET);
      expect(data.patch).not.toMatch(/a\/\.git\//);
      expect(data.patch).toContain('+++ b/notes.txt');
      expect(data.skipped).toEqual(expect.arrayContaining([
        { path: '.env', reason: 'credential-like' },
        { path: '.git-credentials', reason: 'credential-like' },
        { path: 'deploy.pem', reason: 'credential-like' },
        { path: 'config/credentials.json', reason: 'credential-like' }
      ]));
      expect(JSON.stringify(data)).not.toContain(SECRET);
    } finally {
      delete process.env.CHECKPOINT_TEST_ENV_SECRET;
    }
  });

  it('skips binary, oversized and over-budget files and records each one', async () => {
    const root = checkout();
    writeFileSync(join(root, 'image.bin'), Buffer.from([0, 1, 2, 3, 0, 255, 0]));
    writeFileSync(join(root, 'huge.txt'), 'x'.repeat(5_000));
    writeFileSync(join(root, 'a.txt'), 'a\n'.repeat(900));
    writeFileSync(join(root, 'b.txt'), 'b\n'.repeat(900));
    const data = await checkpoint({ maxFileBytes: 4_096, maxTotalBytes: 4_096 });
    expect(data.skipped).toEqual(expect.arrayContaining([
      { path: 'image.bin', reason: 'binary' },
      { path: 'huge.txt', reason: 'oversized' },
      { path: 'b.txt', reason: 'total-limit' }
    ]));
    expect(data.files).toBe(1);
    expect(data.patchBytes).toBeLessThanOrEqual(4_096);
    expect(data.skippedCount).toBe(3);
  });

  it('skips cloud, cluster and registry credential stores by name or location', async () => {
    const root = checkout();
    for (const path of ['kubeconfig', '.kube/config', 'infra/prod.tfstate', 'infra/prod.tfstate.backup', '.terraformrc', '.docker/config.json', 'keys/service-account-prod.json']) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), `token: ${SECRET}\n`);
    }
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'config.json'), '{"debug":true}\n');
    const data = await checkpoint();
    expect(data.patch).not.toContain(SECRET);
    expect(data.patch).toContain('+++ b/src/config.json');
    expect(data.skipped).toEqual(expect.arrayContaining([
      'kubeconfig', '.kube/config', 'infra/prod.tfstate', 'infra/prod.tfstate.backup', '.terraformrc', '.docker/config.json', 'keys/service-account-prod.json'
    ].map((path) => ({ path, reason: 'credential-like' }))));
  });

  it('runs no repository filter driver while it diffs the work tree', async () => {
    const root = checkout();
    writeFileSync(join(root, '.gitattributes'), '*.txt filter=probe\n');
    writeFileSync(join(root, 'notes.txt'), 'one\n');
    git(root, 'add', '.');
    git(root, 'commit', '--quiet', '-m', 'filtered');
    const marker = join(root, '..', `filter-ran-${process.pid}-${Date.now()}`);
    temporaryDirectories.push(marker);
    for (const field of ['clean', 'process', 'smudge']) git(root, 'config', `filter.probe.${field}`, `sh -c 'touch ${marker}; cat'`);
    git(root, 'config', 'filter.probe.required', 'true');
    writeFileSync(join(root, '.git', 'info', 'attributes'), '*.md filter=probe\n');
    writeFileSync(join(root, 'notes.txt'), 'two\n');
    writeFileSync(join(root, 'README.md'), '# changed\n');
    const data = await checkpoint();
    expect(existsSync(marker)).toBe(false);
    expect(data.patch).toContain('+two');
    expect(data.patch).toContain('+# changed');
  });

  it('skips a text file that is not UTF-8, whose patch would not apply after the JSON response', async () => {
    const root = checkout();
    writeFileSync(join(root, 'latin1.txt'), Buffer.from('caf\xe9 cr\xe8me\n', 'latin1'));
    writeFileSync(join(root, 'utf8.txt'), 'café crème\n');
    const data = await checkpoint();
    expect(data.skipped).toEqual([{ path: 'latin1.txt', reason: 'binary' }]);
    expect(data.patch).toContain('+café crème');
  });

  it('counts the budget as the patch adds to the JSON response, escapes included', async () => {
    const root = checkout();
    // Control characters take six bytes each once escaped: the raw diff fits the budget, the JSON does not.
    writeFileSync(join(root, 'control.txt'), '\u0001\u0002\u0003\n'.repeat(500));
    writeFileSync(join(root, 'plain.txt'), 'plain\n');
    const data = await checkpoint({ maxTotalBytes: 4_096 });
    expect(data.skipped).toEqual([{ path: 'control.txt', reason: 'total-limit' }]);
    expect(data.files).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(data.patch))).toBeLessThanOrEqual(4_096);
  });

  it('returns what it captured within its time budget and skips the rest as time-limit', async () => {
    const root = checkout();
    for (let index = 0; index < 600; index += 1) writeFileSync(join(root, `file-${String(index).padStart(3, '0')}.txt`), `${index}\n`);
    const data = await checkpoint({ timeBudgetMs: 1_000 });
    const timedOut = data.skipped.filter((entry) => entry.reason === 'time-limit');
    expect(timedOut.length).toBeGreaterThan(0);
    expect(data.files + data.skippedCount).toBe(600);
  }, 30_000);

  it('works before the first commit', async () => {
    checkout(false);
    const data = await checkpoint();
    expect(data.patch).toContain('+++ b/README.md');
    expect(data.files).toBe(2);
  });
});
