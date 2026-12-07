import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeWorkerRequest } from '../../../worker/harness-worker.mjs';

const temporaryDirectories: string[] = [];

afterEach(() => {
  delete process.env.CH_WORKSPACE_ROOT;
  for (const path of temporaryDirectories.splice(0)) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* cleanup ignore */ }
  }
});

/** A repo whose unstaged diff is one line of repeated multi-byte text. */
function setupMultibyteDiff(): string {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-git-diff-utf8-'));
  temporaryDirectories.push(root);
  process.env.CH_WORKSPACE_ROOT = root;
  execSync('git init && git config user.name "Tester" && git config user.email "test@example.com"', { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, 'notes.txt'), 'original\n', 'utf8');
  execSync('git add notes.txt && git commit -m "initial commit"', { cwd: root, stdio: 'ignore' });
  // Three-byte characters, so almost every byte offset lands inside a sequence.
  writeFileSync(join(root, 'notes.txt'), `${'日本語のテキスト\n'.repeat(400)}`, 'utf8');
  return root;
}

/** Pages `git_diff` to the end and returns every page plus the full reference diff. */
async function pageDiff(limit: number): Promise<{ pages: string[]; joined: string; totalBytes: number }> {
  const pages: string[] = [];
  let cursor: string | undefined;
  let totalBytes = 0;
  // A page must always advance, so this bound is a failure signal rather than a real ceiling.
  for (let page = 0; page < 5_000; page++) {
    const result = await executeWorkerRequest('git_diff', { ...(cursor === undefined ? {} : { cursor }), limit });
    expect(result.ok).toBe(true);
    const data = result.data as { output: string; totalBytes: number; eof: boolean };
    pages.push(data.output);
    totalBytes = data.totalBytes;
    if (result.truncated !== true) {
      expect(data.eof).toBe(true);
      return { pages, joined: pages.join(''), totalBytes };
    }
    const next = result.cursor as string;
    expect(Number(next.split(':')[0])).toBeGreaterThan(cursor === undefined ? -1 : Number(cursor.split(':')[0]));
    cursor = next;
  }
  throw new Error('git_diff paging did not terminate');
}

describe('git_diff UTF-8 page seams', () => {
  it('never splits a multi-byte character, so joining pages reproduces the diff', async () => {
    const root = setupMultibyteDiff();
    const reference = execSync('git diff', { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });

    const { pages, joined, totalBytes } = await pageDiff(1_000);

    expect(pages.length).toBeGreaterThan(1);
    expect(joined).toBe(reference);
    expect(joined).not.toContain('\uFFFD');
    expect(Buffer.byteLength(reference, 'utf8')).toBe(totalBytes);
    for (const page of pages) expect(page).not.toContain('\uFFFD');
  });

  it('still advances when the limit is smaller than one character', async () => {
    // A deliberately tiny diff: every page re-runs git, so a full-size diff at limit 1 would take
    // thousands of invocations. Two multi-byte lines keep the page count in the low hundreds.
    const root = mkdtempSync(join(tmpdir(), 'cloud-harness-git-diff-utf8-small-'));
    temporaryDirectories.push(root);
    process.env.CH_WORKSPACE_ROOT = root;
    execSync('git init && git config user.name "Tester" && git config user.email "test@example.com"', { cwd: root, stdio: 'ignore' });
    writeFileSync(join(root, 'notes.txt'), 'original\n', 'utf8');
    execSync('git add notes.txt && git commit -m "initial commit"', { cwd: root, stdio: 'ignore' });
    writeFileSync(join(root, 'notes.txt'), '日本語\n', 'utf8');
    const reference = execSync('git diff', { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 });

    const { pages, joined } = await pageDiff(1);

    expect(pages.length).toBeGreaterThan(1);
    expect(joined).toBe(reference);
    expect(joined).not.toContain('\uFFFD');
  }, 60_000);

  it('keeps the cursor contract and rejects a stale cursor', async () => {
    const root = setupMultibyteDiff();
    const first = await executeWorkerRequest('git_diff', { limit: 1_000 });
    expect(first.ok).toBe(true);
    expect(first.truncated).toBe(true);
    const cursor = first.cursor as string;
    expect(cursor.split(':')).toHaveLength(2);

    writeFileSync(join(root, 'notes.txt'), 'changed again\n', 'utf8');
    const stale = await executeWorkerRequest('git_diff', { cursor, limit: 1_000 });
    expect(stale.ok).toBe(false);
    expect(stale.error?.code).toBe('CONFLICT');
  });
});
