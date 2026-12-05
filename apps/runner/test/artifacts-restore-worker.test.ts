import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

// A concurrent writer is simulated by creating the destination right after the worker
// writes its temporary file, which is after its existence check and before placement.
const race = vi.hoisted(() => ({ destination: undefined as string | undefined, content: '', linkError: undefined as string | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (race.linkError) throw Object.assign(new Error(`${race.linkError}: link refused`), { code: race.linkError });
      return actual.link(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args);
      if (race.destination && String(args[0]).endsWith('.tmp')) {
        await actual.writeFile(race.destination, race.content);
      }
    }
  };
});

const { executeWorkerRequest, sha256 } = await import('../../../worker/harness-worker.mjs');

const temporaryDirectories: string[] = [];

afterEach(() => {
  delete process.env.CH_WORKSPACE_ROOT;
  race.destination = undefined;
  race.linkError = undefined;
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-artifact-restore-'));
  temporaryDirectories.push(directory);
  process.env.CH_WORKSPACE_ROOT = directory;
  return directory;
}

function restore(path: string, content: string, extra: Record<string, unknown> = {}) {
  return executeWorkerRequest('artifacts_restore', {
    path,
    contentBase64: Buffer.from(content).toString('base64'),
    expectedSha256: sha256(Buffer.from(content)),
    ...extra
  });
}

describe('artifacts_restore placement', () => {
  it('restores into a new path and leaves no temporary file behind', async () => {
    const directory = workspace();
    const result = await restore('out/report.txt', 'artifact bytes');
    expect(result.ok).toBe(true);
    expect(readFileSync(join(directory, 'out/report.txt'), 'utf8')).toBe('artifact bytes');
    expect(readdirSync(join(directory, 'out'))).toEqual(['report.txt']);
  });

  it('refuses an existing file without overwrite and keeps it unchanged', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'report.txt'), 'operator edit');
    const result = await restore('report.txt', 'artifact bytes');
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination file already exists' } });
    expect(readFileSync(join(directory, 'report.txt'), 'utf8')).toBe('operator edit');
  });

  it('never replaces a file created after the existence check when overwrite is off', async () => {
    const directory = workspace();
    race.destination = join(directory, 'report.txt');
    race.content = 'written by a running agent';
    const result = await restore('report.txt', 'artifact bytes');
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination file already exists' } });
    expect(readFileSync(join(directory, 'report.txt'), 'utf8')).toBe('written by a running agent');
    expect(readdirSync(directory)).toEqual(['report.txt']);
  });

  it('falls back to an exclusive copy where hard links are unavailable', async () => {
    const directory = workspace();
    race.linkError = 'EPERM';
    const result = await restore('report.txt', 'artifact bytes');
    expect(result.ok).toBe(true);
    expect(readFileSync(join(directory, 'report.txt'), 'utf8')).toBe('artifact bytes');
    expect(readdirSync(directory)).toEqual(['report.txt']);
  });

  it('keeps the exclusive create in the copy fallback when a file appears during the restore', async () => {
    const directory = workspace();
    race.linkError = 'EPERM';
    race.destination = join(directory, 'report.txt');
    race.content = 'written by a running agent';
    const result = await restore('report.txt', 'artifact bytes');
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(readFileSync(join(directory, 'report.txt'), 'utf8')).toBe('written by a running agent');
    expect(readdirSync(directory)).toEqual(['report.txt']);
  });

  it('surfaces other placement errors and removes the temporary file', async () => {
    const directory = workspace();
    race.linkError = 'EACCES';
    const result = await restore('report.txt', 'artifact bytes');
    expect(result.ok).toBe(false);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('refuses a dangling symlink at the destination instead of replacing it', async () => {
    const directory = workspace();
    symlinkSync(join(directory, 'missing-target'), join(directory, 'report.txt'));
    const result = await restore('report.txt', 'artifact bytes');
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination file already exists' } });
    expect(readdirSync(directory)).toEqual(['report.txt']);
  });

  it('replaces the file when the caller asked to overwrite', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'report.txt'), 'operator edit');
    const result = await restore('report.txt', 'artifact bytes', { overwrite: true });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(directory, 'report.txt'), 'utf8')).toBe('artifact bytes');
    expect(readdirSync(directory)).toEqual(['report.txt']);
  });

  it('still refuses bytes that do not match the expected hash', async () => {
    const directory = workspace();
    const result = await restore('report.txt', 'artifact bytes', { expectedSha256: 'a'.repeat(64) });
    expect(result).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'artifact hash mismatch' } });
    expect(readdirSync(directory)).toEqual([]);
  });
});
