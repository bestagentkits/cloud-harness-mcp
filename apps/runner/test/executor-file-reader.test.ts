import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXECUTOR_FILE_READ_SCRIPT,
  ExecutorFileReader,
  executorFileReadContainerArgs,
  executorFileReadError,
  type ExecutorFileStatus
} from '../src/executor-file-reader.js';
import { isWindows, symlinksSupported } from './platform-support.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A workspace job directory with a checkout, canonicalized as the runner verifies it. */
function job(): { workspacePath: string; checkout: string } {
  const workspacePath = realpathSync(mkdtempSync(join(tmpdir(), 'cloud-harness-executor-read-')));
  roots.push(workspacePath);
  const checkout = join(workspacePath, 'repo');
  mkdirSync(checkout);
  return { workspacePath, checkout };
}

const spec = (overrides: Partial<Parameters<typeof executorFileReadContainerArgs>[0]> = {}) => ({
  name: 'chm-read-0123456789abcdef', image: 'executor:test', instanceId: 'instance-1', workspaceId: 'ws_abc',
  checkoutPath: '/jobs/ws_abc/repo', stagePath: '/jobs/ws_abc/read-stage-0123456789abcdef', maxBytes: 1024, paths: ['package.json'],
  ...overrides
});

describe('executor file read container', () => {
  it('runs the fixed copy script as the executor user with no network, a read-only checkout and a private stage', () => {
    const args = executorFileReadContainerArgs(spec({ paths: ['package.json', 'dist/out.txt'] }));
    expect(args.slice(0, 6)).toEqual(['run', '--rm', '--pull', 'never', '--name', 'chm-read-0123456789abcdef']);
    const pairs = (flag: string) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
    expect(pairs('--user')).toEqual(['10001:10001']);
    expect(pairs('--network')).toEqual(['none']);
    expect(pairs('--cap-drop')).toEqual(['ALL']);
    expect(pairs('--security-opt')).toEqual(['no-new-privileges']);
    expect(args).toContain('--read-only');
    expect(pairs('--mount')).toEqual([
      'type=bind,source=/jobs/ws_abc/repo,target=/checkout,readonly',
      'type=bind,source=/jobs/ws_abc/read-stage-0123456789abcdef,target=/stage'
    ]);
    expect(pairs('--workdir')).toEqual(['/checkout']);
    expect(pairs('--label')).toEqual(expect.arrayContaining(['cloud-harness.managed=true', 'cloud-harness.instance=instance-1', 'cloud-harness.workspace=ws_abc', 'cloud-harness.ephemeral=true']));
    // No environment beyond HOME: no secret, token or proxy setting reaches the helper.
    expect(pairs('--env')).toEqual(['HOME=/tmp']);
    expect(args.slice(args.indexOf('executor:test'))).toEqual([
      'executor:test', '-c', EXECUTOR_FILE_READ_SCRIPT, 'executor-file-read', '/stage', '1024', 'package.json', 'dist/out.txt'
    ]);
  });

  it('mounts a multi-repository checkout below the tree root and nothing above it', () => {
    const args = executorFileReadContainerArgs(spec({ checkoutPath: '/jobs/ws_abc/repo/repos/web' }));
    expect(args).toContain('type=bind,source=/jobs/ws_abc/repo/repos/web,target=/checkout,readonly');
  });

  it('rejects identities, mounts, sizes and paths that could inject an option or reach anything else', () => {
    for (const overrides of [
      { name: 'chm-read-x' }, { name: '--privileged' }, { instanceId: 'a b' }, { workspaceId: 'ws_a,b' },
      { checkoutPath: '/jobs/ws_abc' }, { checkoutPath: '/jobs/other/repo' }, { checkoutPath: '/jobs/ws_abc/repo/../x' },
      { checkoutPath: '/jobs/ws_abc/repo,readonly=false' }, { stagePath: '/jobs/ws_abc/stage' },
      { stagePath: '/jobs/ws_abc/repo/read-stage-0123456789abcdef' }, { maxBytes: 0 }, { maxBytes: 1.5 }
    ]) {
      expect(() => executorFileReadContainerArgs(spec(overrides)), JSON.stringify(overrides)).toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }));
    }
    for (const paths of [[], ['/etc/passwd'], ['../secret'], ['a/../../secret'], ['.'], [''], ['a\0b'], Array.from({ length: 17 }, (_, index) => `f${index}`)]) {
      expect(() => executorFileReadContainerArgs(spec({ paths })), JSON.stringify(paths)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
  });
});

describe('ExecutorFileReader', () => {
  /** A Docker double that plays the helper: writes `files` into the stage and prints `statuses`. */
  function reader(statuses: unknown, files: Record<string, string> = {}, exitCode = 0) {
    const run = vi.fn(async (args: string[]) => {
      const stage = args.find((arg) => arg.endsWith(',target=/stage'))!.split(',')[1]!.slice('source='.length);
      for (const [name, content] of Object.entries(files)) writeFileSync(join(stage, name), content);
      return { stdout: typeof statuses === 'string' ? statuses : JSON.stringify(statuses), stderr: '', exitCode, truncated: false };
    });
    const remove = vi.fn(async () => undefined);
    return { run, remove, reader: new ExecutorFileReader({ image: 'executor:test', instanceId: 'i', run, remove }) };
  }

  it('returns each admitted file from the stage, reports the rest by status, and removes the helper and the stage', async () => {
    const { workspacePath, checkout } = job();
    const { run, remove, reader: files } = reader(['ok', 'missing', 'denied'], { 0: '{"scripts":{}}' });
    const reads = await files.read({ workspaceId: 'ws_abc', workspacePath, checkoutPath: checkout, paths: ['package.json', '.npmrc', 'Makefile'], maxBytes: 64 });
    expect(reads).toEqual([
      { path: 'package.json', status: 'ok', content: Buffer.from('{"scripts":{}}') },
      { path: '.npmrc', status: 'missing' },
      { path: 'Makefile', status: 'denied' }
    ]);
    const args = run.mock.calls[0]![0];
    expect(remove).toHaveBeenCalledWith(args[args.indexOf('--name') + 1]);
    expect(readdirSync(workspacePath)).toEqual(['repo']);
  });

  it('enforces the size cap again on the staged copy', async () => {
    const { workspacePath, checkout } = job();
    const { reader: files } = reader(['ok'], { 0: '123456789' });
    await expect(files.read({ workspaceId: 'ws_abc', workspacePath, checkoutPath: checkout, paths: ['big'], maxBytes: 8 })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(readdirSync(workspacePath)).toEqual(['repo']);
  });

  it('is UNAVAILABLE when the helper fails or reports anything malformed, and still cleans up', async () => {
    const { workspacePath, checkout } = job();
    const target = { workspaceId: 'ws_abc', workspacePath, checkoutPath: checkout, paths: ['a', 'b'], maxBytes: 8 };
    for (const [statuses, exitCode] of [[['ok', 'ok'], 1], ['not json', 0], [['ok'], 0], [['ok', 'surprise'], 0], [{ a: 'ok' }, 0]] as const) {
      const { remove, reader: files } = reader(statuses, {}, exitCode);
      await expect(files.read(target), JSON.stringify(statuses)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      expect(remove).toHaveBeenCalledTimes(1);
      expect(readdirSync(workspacePath)).toEqual(['repo']);
    }
  });

  it('maps each refusal to the error the runner reader gives, and an unreadable file to FORBIDDEN rather than NOT_FOUND', () => {
    const codes = (['missing', 'link', 'outside', 'not-regular', 'too-large', 'changed', 'denied'] as const)
      .map((status) => [status, executorFileReadError(status).code]);
    expect(codes).toEqual([
      ['missing', 'NOT_FOUND'], ['link', 'NOT_FOUND'], ['outside', 'NOT_FOUND'], ['not-regular', 'INVALID_INPUT'],
      ['too-large', 'LIMIT_EXCEEDED'], ['changed', 'INVALID_INPUT'], ['denied', 'FORBIDDEN']
    ]);
  });
});

/** The copy script itself, run with the host's sh and node in a checkout, as the helper runs it. */
describe.skipIf(isWindows)('the executor file read script', () => {
  function run(paths: string[], max = 16): { statuses: ExecutorFileStatus[]; stage: string; checkout: string; status: number | null; stderr: string } {
    const { workspacePath, checkout } = job();
    return { ...exec(workspacePath, checkout, paths, max), checkout };
  }

  function exec(workspacePath: string, checkout: string, paths: string[], max = 16) {
    const stage = join(workspacePath, 'read-stage-0123456789abcdef');
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage);
    const result = spawnSync('sh', ['-c', EXECUTOR_FILE_READ_SCRIPT, 'executor-file-read', stage, String(max), ...paths], { cwd: checkout, encoding: 'utf8', timeout: 30_000 });
    return { statuses: result.status === 0 ? JSON.parse(result.stdout) as ExecutorFileStatus[] : [], stage, status: result.status, stderr: result.stderr };
  }

  it('copies regular files within the cap, including owner-only ones, under their request index', () => {
    const { workspacePath, checkout } = job();
    mkdirSync(join(checkout, 'dist'));
    writeFileSync(join(checkout, 'package.json'), '{}');
    writeFileSync(join(checkout, 'dist', 'out.txt'), 'artifact', { mode: 0o600 });
    chmodSync(join(checkout, 'dist', 'out.txt'), 0o600);
    const { statuses, stage, status, stderr } = exec(workspacePath, checkout, ['package.json', 'dist/out.txt', 'absent.txt', 'absent-dir/file']);
    expect(status, stderr).toBe(0);
    expect(statuses).toEqual(['ok', 'ok', 'missing', 'missing']);
    expect(readFileSync(join(stage, '0'), 'utf8')).toBe('{}');
    expect(readFileSync(join(stage, '1'), 'utf8')).toBe('artifact');
    expect(readdirSync(stage).sort()).toEqual(['0', '1']);
  });

  it('refuses a directory, a FIFO and a file over the size cap, copying nothing for them', () => {
    const { workspacePath, checkout } = job();
    mkdirSync(join(checkout, 'folder'));
    writeFileSync(join(checkout, 'big.txt'), 'x'.repeat(17));
    expect(spawnSync('mkfifo', [join(checkout, 'pipe')]).status).toBe(0);
    const { statuses, stage, status, stderr } = exec(workspacePath, checkout, ['folder', 'pipe', 'big.txt']);
    expect(status, stderr).toBe(0);
    expect(statuses).toEqual(['not-regular', 'not-regular', 'too-large']);
    expect(readdirSync(stage)).toEqual([]);
  });

  it.skipIf(!symlinksSupported)('refuses a symlink and a path that resolves outside the checkout', () => {
    const { workspacePath, checkout } = job();
    writeFileSync(join(workspacePath, 'secret.txt'), 'secret');
    writeFileSync(join(checkout, 'inside.txt'), 'inside');
    symlinkSync(join(workspacePath, 'secret.txt'), join(checkout, 'link-out.txt'));
    symlinkSync('inside.txt', join(checkout, 'link-in.txt'));
    symlinkSync(workspacePath, join(checkout, 'escape'));
    const { statuses, stage, status, stderr } = exec(workspacePath, checkout, ['link-out.txt', 'link-in.txt', 'escape/secret.txt', '../secret.txt']);
    expect(status, stderr).toBe(0);
    expect(statuses).toEqual(['link', 'link', 'outside', 'outside']);
    expect(readdirSync(stage)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('reports a file the copying user cannot read as denied', () => {
    const { workspacePath, checkout } = job();
    writeFileSync(join(checkout, 'locked.txt'), 'locked');
    chmodSync(join(checkout, 'locked.txt'), 0o000);
    const { statuses, status, stderr } = exec(workspacePath, checkout, ['locked.txt']);
    expect(status, stderr).toBe(0);
    expect(statuses).toEqual(['denied']);
  });

  it('fails rather than overwrite anything already in the stage', () => {
    const { workspacePath, checkout } = job();
    writeFileSync(join(checkout, 'a.txt'), 'a');
    const stage = join(workspacePath, 'read-stage-0123456789abcdef');
    mkdirSync(stage);
    writeFileSync(join(stage, '0'), 'planted');
    const result = spawnSync('sh', ['-c', EXECUTOR_FILE_READ_SCRIPT, 'executor-file-read', stage, '16', 'a.txt'], { cwd: checkout, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(readFileSync(join(stage, '0'), 'utf8')).toBe('planted');
    expect(existsSync(join(checkout, 'a.txt'))).toBe(true);
  });

  it('treats an option-like path as a file name', () => {
    const { statuses, status, stderr } = run(['--inspect', '-e']);
    expect(status, stderr).toBe(0);
    expect(statuses).toEqual(['missing', 'missing']);
  });
});
