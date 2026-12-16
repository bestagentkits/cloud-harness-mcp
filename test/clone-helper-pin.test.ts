import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runFixture } from './fixture-process.js';

const helper = resolve(import.meta.dirname, '../worker/clone-helper.sh');
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A source repository with two commits on `main`; returns its file URL and both commit SHAs. */
function sourceRepository() {
  const directory = mkdtempSync(join(tmpdir(), 'clone-helper-pin-'));
  directories.push(directory);
  const source = join(directory, 'source');
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', source]);
  git(source, 'config', 'user.email', 'pin@example.test');
  git(source, 'config', 'user.name', 'Pin Test');
  // GitHub serves any reachable commit by SHA; a local upload-pack needs this to do the same.
  git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(source, 'file.txt'), 'first\n');
  git(source, 'add', 'file.txt');
  git(source, 'commit', '--quiet', '-m', 'first');
  const first = git(source, 'rev-parse', 'HEAD');
  writeFileSync(join(source, 'file.txt'), 'second\n');
  git(source, 'commit', '--quiet', '-am', 'second');
  const second = git(source, 'rev-parse', 'HEAD');
  return { directory, url: pathToFileURL(source).href, first, second };
}

function clone(url: string, destination: string, env: Record<string, string>, ref = '') {
  return runFixture('bash', [helper, url, destination, ref, '', ''], {
    input: '\n',
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: join(destination, '..'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...env }
  });
}

// The helper is a POSIX shell script run through `bash` with a POSIX `PATH`; Linux CI runs this suite.
describe.skipIf(process.platform === 'win32')('clone-helper commit pin', () => {
  it('moves the cloned branch to the pinned commit and keeps the branch checked out', () => {
    const { directory, url, first, second } = sourceRepository();
    const destination = join(directory, 'checkout');

    const result = clone(url, destination, { CLOUD_HARNESS_PIN_COMMIT: first }, 'main');

    expect(result.status, result.stderr).toBe(0);
    expect(git(destination, 'rev-parse', 'HEAD')).toBe(first);
    expect(git(destination, 'branch', '--show-current')).toBe('main');
    expect(git(destination, 'status', '--porcelain')).toBe('');
    // The remote-tracking branch still names the remote's real tip, so status does not claim the branch is current.
    expect(git(destination, 'rev-parse', 'origin/main')).toBe(second);
    expect(git(destination, 'status', '-sb')).toMatch(/^## main\.\.\.origin\/main \[(?:behind 1|ahead 1, behind 1)\]$/);
  });

  it('leaves a clone already at the pinned commit unchanged', () => {
    const { directory, url, second } = sourceRepository();
    const destination = join(directory, 'checkout');

    const result = clone(url, destination, { CLOUD_HARNESS_PIN_COMMIT: second });

    expect(result.status, result.stderr).toBe(0);
    expect(git(destination, 'rev-parse', 'HEAD')).toBe(second);
  });

  it('refuses a pin that is not a full commit SHA', () => {
    const { directory, url } = sourceRepository();

    const result = clone(url, join(directory, 'checkout'), { CLOUD_HARNESS_PIN_COMMIT: 'main' });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('invalid pinned commit');
  });

  it('fails when the pinned commit is not in the repository', () => {
    const { directory, url } = sourceRepository();

    const result = clone(url, join(directory, 'checkout'), { CLOUD_HARNESS_PIN_COMMIT: 'e'.repeat(40) });

    expect(result.status).not.toBe(0);
  });
});
