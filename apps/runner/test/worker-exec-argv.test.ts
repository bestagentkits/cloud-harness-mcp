import { mkdtempSync, rmSync } from 'node:fs';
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

function workspaceRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-exec-argv-'));
  temporaryDirectories.push(root);
  process.env.CH_WORKSPACE_ROOT = root;
  return root;
}

describe.skipIf(isWindows)('worker exec_run argv', () => {
  it('runs the argv as one process with literal arguments and no shell', async () => {
    workspaceRoot();
    const result = await executeWorkerRequest('exec_run', {
      argv: ['printf', '[%s]', 'a b', '"quoted"', '$(id)', '; echo injected'],
      cwd: '.', timeoutMs: 10_000, maxOutputBytes: 4_096
    });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ exitCode: 0, output: '[a b]["quoted"][$(id)][; echo injected]' });
  });

  it('reports a missing program as a failed run rather than falling back to a shell', async () => {
    workspaceRoot();
    const result = await executeWorkerRequest('exec_run', { argv: ['definitely-not-a-program-xyz', 'arg'], cwd: '.', timeoutMs: 10_000, maxOutputBytes: 4_096 });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ exitCode: 1 });
    expect(String((result.data as { output: string }).output)).toMatch(/ENOENT/);
  });

  it('keeps the shell-command form for command input', async () => {
    workspaceRoot();
    const result = await executeWorkerRequest('exec_run', { command: 'printf "%s" "$((1+2))"', cwd: '.', timeoutMs: 10_000, maxOutputBytes: 4_096 });
    expect(result.data).toMatchObject({ exitCode: 0, output: '3' });
  });

  it('layers allowlisted env over the executor environment in both forms', async () => {
    workspaceRoot();
    const argv = await executeWorkerRequest('exec_run', { argv: ['printenv', 'VITEST_MAX_THREADS'], env: { VITEST_MAX_THREADS: '3' }, cwd: '.', timeoutMs: 10_000, maxOutputBytes: 4_096 });
    expect(argv.data).toMatchObject({ exitCode: 0, output: '3\n' });
    const shell = await executeWorkerRequest('exec_run', { command: 'printf "%s" "$CI"', env: { CI: 'yes' }, cwd: '.', timeoutMs: 10_000, maxOutputBytes: 4_096 });
    expect(shell.data).toMatchObject({ exitCode: 0, output: 'yes' });
  });

  it('refuses malformed env entries without running anything', async () => {
    workspaceRoot();
    for (const env of [{ lower: '1' }, { CI: 1 }, { CI: 'a\u0000b' }, ['CI=1']]) {
      const result = await executeWorkerRequest('exec_run', { argv: ['true'], env, cwd: '.', timeoutMs: 10_000, maxOutputBytes: 4_096 });
      expect(result.ok).toBe(false);
    }
  });
});
