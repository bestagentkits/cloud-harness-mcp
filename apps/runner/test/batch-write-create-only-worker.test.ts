import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

// A concurrent writer is simulated by creating the destination right after the worker writes
// the batch's temporary file for it, which is after the batch's existence checks and before placement.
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
      const destination = race.destination;
      if (destination && String(args[0]).startsWith(`${destination}.cloud-harness-batch-`)) {
        race.destination = undefined;
        await actual.writeFile(destination, race.content);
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
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-batch-create-only-'));
  temporaryDirectories.push(directory);
  process.env.CH_WORKSPACE_ROOT = directory;
  mkdirSync(join(directory, 'src'), { recursive: true });
  writeFileSync(join(directory, 'src/existing.ts'), 'original');
  return directory;
}

function leftovers(directory: string) {
  return readdirSync(join(directory, 'src')).filter((name) => name.endsWith('.tmp'));
}

describe('files_write_batch createOnly', () => {
  it('creates a new file and reports it as created', async () => {
    const directory = workspace();
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'src/new.ts', content: 'fresh', createOnly: true },
        { path: 'src/existing.ts', content: 'changed', expectedSha256: sha256(Buffer.from('original')) }
      ]
    });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ createdCount: 1, updatedCount: 1, totalFiles: 2 });
    expect(result.data.files.map((file: { path: string; status: string }) => [file.path, file.status]))
      .toEqual([['src/new.ts', 'created'], ['src/existing.ts', 'updated']]);
    expect(readFileSync(join(directory, 'src/new.ts'), 'utf8')).toBe('fresh');
    expect(readFileSync(join(directory, 'src/existing.ts'), 'utf8')).toBe('changed');
    expect(leftovers(directory)).toEqual([]);
  });

  it('refuses the whole batch with CONFLICT when a create-only path already exists', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'src/taken.ts'), 'owner file');
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'src/existing.ts', content: 'changed' },
        { path: 'src/other.ts', content: 'other' },
        { path: 'src/taken.ts', content: 'agent file', createOnly: true }
      ]
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFLICT');
    expect(result.error?.message).toContain('src/taken.ts already exists');
    expect(readFileSync(join(directory, 'src/taken.ts'), 'utf8')).toBe('owner file');
    expect(readFileSync(join(directory, 'src/existing.ts'), 'utf8')).toBe('original');
    expect(existsSync(join(directory, 'src/other.ts'))).toBe(false);
    expect(leftovers(directory)).toEqual([]);
  });

  it('aborts the whole batch and writes nothing when a create-only path appears during the write', async () => {
    const directory = workspace();
    race.destination = join(directory, 'src/raced.ts');
    race.content = 'racing writer';
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'src/existing.ts', content: 'changed', expectedSha256: sha256(Buffer.from('original')) },
        { path: 'src/created-first.ts', content: 'first', createOnly: true },
        { path: 'src/plain-new.ts', content: 'plain' },
        { path: 'src/raced.ts', content: 'agent file', createOnly: true }
      ]
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('CONFLICT');
    expect(result.error?.message).toContain('src/raced.ts already exists');
    expect(readFileSync(join(directory, 'src/raced.ts'), 'utf8')).toBe('racing writer');
    expect(readFileSync(join(directory, 'src/existing.ts'), 'utf8')).toBe('original');
    expect(existsSync(join(directory, 'src/created-first.ts'))).toBe(false);
    expect(existsSync(join(directory, 'src/plain-new.ts'))).toBe(false);
    expect(leftovers(directory)).toEqual([]);
  });

  it('replaces a racing file when the entry is not create-only, which is the window createOnly closes', async () => {
    const directory = workspace();
    race.destination = join(directory, 'src/raced.ts');
    race.content = 'racing writer';
    const result = await executeWorkerRequest('files_write_batch', {
      files: [{ path: 'src/raced.ts', content: 'agent file' }]
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(directory, 'src/raced.ts'), 'utf8')).toBe('agent file');
  });

  it('still creates exclusively where hard links are refused for the file', async () => {
    const directory = workspace();
    race.linkError = 'EPERM';
    const result = await executeWorkerRequest('files_write_batch', {
      files: [{ path: 'src/new.ts', content: 'fresh', createOnly: true }]
    });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(directory, 'src/new.ts'), 'utf8')).toBe('fresh');
    expect(leftovers(directory)).toEqual([]);
  });

  it('refuses createOnly without atomic or together with expectedSha256', async () => {
    const directory = workspace();
    const nonAtomic = await executeWorkerRequest('files_write_batch', {
      atomic: false,
      files: [{ path: 'src/new.ts', content: 'fresh', createOnly: true }]
    });
    expect(nonAtomic.error?.code).toBe('INVALID_INPUT');
    const fenced = await executeWorkerRequest('files_write_batch', {
      files: [{ path: 'src/new.ts', content: 'fresh', createOnly: true, expectedSha256: 'a'.repeat(64) }]
    });
    expect(fenced.error?.code).toBe('INVALID_INPUT');
    expect(existsSync(join(directory, 'src/new.ts'))).toBe(false);
  });
});
