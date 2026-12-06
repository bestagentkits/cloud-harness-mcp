import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-mission-git-'));
  temporaryDirectories.push(root);
  git(root, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  writeFileSync(join(root, 'b.txt'), 'b\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'initial');
  process.env.CH_WORKSPACE_ROOT = root;
  return root;
}

type Result = { ok: boolean; data?: Record<string, unknown>; error?: { code: string } };
const missionGit = async (input: Record<string, unknown>) => await executeWorkerRequest('mission_git', input) as Result;
const ONE = 'mission-aaaaaaaa-11111111';
const TWO = 'mission-aaaaaaaa-22222222';

describe.skipIf(isWindows)('mission git worker steps', () => {
  it('reconciles two worktrees edited in parallel with no-ff merges in order', async () => {
    const root = checkout();
    const one = await missionGit({ action: 'prepare', name: ONE });
    const two = await missionGit({ action: 'prepare', name: TWO });
    expect(one.ok && two.ok).toBe(true);
    expect(readFileSync(join(root, '.git/info/exclude'), 'utf8')).toContain('/.worktrees/');
    writeFileSync(join(root, '.worktrees', ONE, 'a.txt'), 'a from one\n');
    writeFileSync(join(root, '.worktrees', TWO, 'b.txt'), 'b from two\n');
    // The checkout itself stays clean: linked worktrees are excluded from its status.
    const rootCommit = await missionGit({ action: 'commit', worktree: null, message: 'root' });
    expect(rootCommit.data).toMatchObject({ committed: false });
    for (const name of [ONE, TWO]) {
      const committed = await missionGit({ action: 'commit', worktree: name, message: `commit ${name}` });
      expect(committed.data).toMatchObject({ committed: true });
    }
    const base = one.data?.baseSha as string;
    for (const name of [ONE, TWO]) {
      const merged = await missionGit({ action: 'merge', branch: name, message: `merge ${name}` });
      expect(merged.data).toMatchObject({ merged: true, conflicts: [] });
    }
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a from one\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b from two\n');
    const changed = await missionGit({ action: 'changed_paths', base });
    expect((changed.data?.paths as string[]).sort()).toEqual(['a.txt', 'b.txt']);
    expect(git(root, 'log', '-1', '--format=%an <%ae>').trim()).toBe('Cloud Harness Mission <mission@cloud-harness.invalid>');
  });

  it('reports a conflict, aborts, and resets instead of overwriting', async () => {
    const root = checkout();
    await missionGit({ action: 'prepare', name: ONE });
    await missionGit({ action: 'prepare', name: TWO });
    writeFileSync(join(root, '.worktrees', ONE, 'a.txt'), 'one\n');
    writeFileSync(join(root, '.worktrees', TWO, 'a.txt'), 'two\n');
    await missionGit({ action: 'commit', worktree: ONE, message: 'one' });
    await missionGit({ action: 'commit', worktree: TWO, message: 'two' });
    const first = await missionGit({ action: 'merge', branch: ONE, message: 'merge one' });
    expect(first.data).toMatchObject({ merged: true });
    const afterFirst = first.data?.sha;
    const second = await missionGit({ action: 'merge', branch: TWO, message: 'merge two' });
    expect(second.data).toMatchObject({ merged: false, sha: afterFirst, conflicts: ['a.txt'] });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('one\n');
    expect(git(root, 'status', '--porcelain').trim()).toBe('');
  });

  it('ignores a .git file an agent rewrote inside its worktree', async () => {
    const root = checkout();
    await missionGit({ action: 'prepare', name: ONE });
    const decoy = mkdtempSync(join(tmpdir(), 'cloud-harness-mission-decoy-'));
    temporaryDirectories.push(decoy);
    git(decoy, 'init', '--quiet');
    writeFileSync(join(root, '.worktrees', ONE, '.git'), `gitdir: ${join(decoy, '.git')}\n`);
    writeFileSync(join(root, '.worktrees', ONE, 'a.txt'), 'changed\n');
    const committed = await missionGit({ action: 'commit', worktree: ONE, message: 'one' });
    expect(committed.ok).toBe(true);
    expect(git(root, 'log', '-1', '--format=%s', ONE).trim()).toBe('one');
    expect(() => git(decoy, 'rev-parse', 'HEAD')).toThrow();
  });

  it('lists pending paths of the checkout and of a worktree, including its branch commits', async () => {
    const root = checkout();
    await missionGit({ action: 'prepare', name: ONE });
    writeFileSync(join(root, 'a.txt'), 'root edit\n');
    writeFileSync(join(root, '.env'), 'TOKEN=synthetic\n');
    const rootPending = await missionGit({ action: 'pending_paths', worktree: null });
    expect((rootPending.data?.paths as string[]).sort()).toEqual(['.env', 'a.txt']);
    writeFileSync(join(root, '.worktrees', ONE, 'committed.txt'), 'x\n');
    git(join(root, '.worktrees', ONE), 'add', 'committed.txt');
    git(join(root, '.worktrees', ONE), 'commit', '--quiet', '-m', 'agent commit');
    writeFileSync(join(root, '.worktrees', ONE, 'id_rsa'), 'synthetic\n');
    const treePending = await missionGit({ action: 'pending_paths', worktree: ONE });
    expect((treePending.data?.paths as string[]).sort()).toEqual(['committed.txt', 'id_rsa']);
    expect(treePending.data?.truncated).toBe(false);
  });

  it('resets mixed, keeping every file of the working tree', async () => {
    const root = checkout();
    const base = git(root, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'a.txt'), 'kept\n');
    writeFileSync(join(root, 'new.txt'), 'new\n');
    const committed = await missionGit({ action: 'commit', worktree: null, message: 'root' });
    expect(committed.data).toMatchObject({ committed: true });
    const reset = await missionGit({ action: 'reset', sha: base, mode: 'mixed' });
    expect(reset.ok).toBe(true);
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(base);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('kept\n');
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('new\n');
    expect((await missionGit({ action: 'reset', sha: base, mode: 'soft' })).error?.code).toBe('INVALID_INPUT');
  });

  it('refuses to commit worktree metadata even when it was force-added', async () => {
    const root = checkout();
    mkdirSync(join(root, '.worktrees'), { recursive: true });
    writeFileSync(join(root, '.worktrees', 'stray.txt'), 'x\n');
    git(root, 'add', '-f', '.worktrees/stray.txt');
    const before = git(root, 'rev-parse', 'HEAD').trim();
    const committed = await missionGit({ action: 'commit', worktree: null, message: 'root' });
    expect(committed.ok).toBe(false);
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(before);
  });

  it('removes only clean worktrees whose branch the checkout contains', async () => {
    const root = checkout();
    const THREE = 'mission-aaaaaaaa-33333333';
    for (const name of [ONE, TWO, THREE]) await missionGit({ action: 'prepare', name });
    writeFileSync(join(root, '.worktrees', ONE, 'a.txt'), 'merged\n');
    await missionGit({ action: 'commit', worktree: ONE, message: 'one' });
    await missionGit({ action: 'merge', branch: ONE, message: 'merge one' });
    // TWO has a commit the checkout lacks; THREE has uncommitted work.
    writeFileSync(join(root, '.worktrees', TWO, 'b.txt'), 'unmerged\n');
    await missionGit({ action: 'commit', worktree: TWO, message: 'two' });
    writeFileSync(join(root, '.worktrees', THREE, 'c.txt'), 'dirty\n');
    const result = await missionGit({ action: 'remove_worktrees', names: [ONE, TWO, THREE] });
    expect(result.data).toEqual({ removed: [ONE], kept: [TWO, THREE] });
    expect(existsSync(join(root, '.worktrees', ONE))).toBe(false);
    expect(() => git(root, 'rev-parse', '--verify', `refs/heads/${ONE}`)).toThrow();
    expect(existsSync(join(root, '.worktrees', TWO, 'b.txt'))).toBe(true);
    expect(readFileSync(join(root, '.worktrees', THREE, 'c.txt'), 'utf8')).toBe('dirty\n');
    expect((await missionGit({ action: 'remove_worktrees', names: ['main'] })).error?.code).toBe('INVALID_INPUT');
  });

  it('refuses names, branches, and commits outside the mission grammar', async () => {
    checkout();
    expect((await missionGit({ action: 'prepare', name: '../escape' })).error?.code).toBe('INVALID_INPUT');
    expect((await missionGit({ action: 'merge', branch: 'main', message: 'x' })).error?.code).toBe('INVALID_INPUT');
    expect((await missionGit({ action: 'reset', sha: 'HEAD~1' })).error?.code).toBe('INVALID_INPUT');
    expect((await missionGit({ action: 'push' })).error?.code).toBe('INVALID_INPUT');
  });
});
