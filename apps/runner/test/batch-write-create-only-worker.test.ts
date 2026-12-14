import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { symlinksSupported } from './platform-support.js';

// A concurrent writer is simulated by creating the destination right after the worker writes
// the batch's temporary file for it, which is after the batch's existence checks and before placement.
const race = vi.hoisted(() => ({
  destination: undefined as string | undefined,
  content: '',
  linkError: undefined as string | undefined,
  // A rename onto this target fails; before it does, `foreign` (if set) replaces that placed entry.
  renameFailTarget: undefined as string | undefined,
  foreign: undefined as { path: string; content: string } | undefined,
  // Written together with the racing destination, by the same other writer.
  alsoWrite: undefined as { path: string; content: string } | undefined
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (race.linkError) throw Object.assign(new Error(`${race.linkError}: link refused`), { code: race.linkError });
      return actual.link(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (race.renameFailTarget && String(args[1]) === race.renameFailTarget) {
        if (race.foreign) {
          // Replaced atomically, as an editor saves: the foreign file is a new inode renamed over the entry.
          const side = `${race.foreign.path}.foreign`;
          await actual.writeFile(side, race.foreign.content);
          await actual.rename(side, race.foreign.path);
          race.foreign = undefined;
        }
        throw Object.assign(new Error('EIO: rename failed'), { code: 'EIO' });
      }
      return actual.rename(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args);
      const destination = race.destination;
      if (destination && String(args[0]).startsWith(`${destination}.cloud-harness-batch-`)) {
        race.destination = undefined;
        await actual.writeFile(destination, race.content);
        if (race.alsoWrite) await actual.writeFile(race.alsoWrite.path, race.alsoWrite.content);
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
  race.renameFailTarget = undefined;
  race.foreign = undefined;
  race.alsoWrite = undefined;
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
    // A create-only entry is echoed, so a caller can tell it from a worker that ignored the flag.
    expect(result.data.files.map((file: { path: string; status: string; createOnly?: boolean }) => [file.path, file.status, file.createOnly]))
      .toEqual([['src/new.ts', 'created', true], ['src/existing.ts', 'updated', undefined]]);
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

  it('removes the parent directories it created when a create-only refusal rolls the batch back', async () => {
    const directory = workspace();
    race.destination = join(directory, 'src/raced.ts');
    race.content = 'racing writer';
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'deep/a/b/new.ts', content: 'new', createOnly: true },
        { path: 'src/fresh/nested.ts', content: 'nested' },
        { path: 'src/raced.ts', content: 'agent file', createOnly: true }
      ]
    });
    expect(result.error?.code).toBe('CONFLICT');
    expect(existsSync(join(directory, 'deep'))).toBe(false);
    expect(existsSync(join(directory, 'src/fresh'))).toBe(false);
    // A directory that existed before the call stays.
    expect(readdirSync(join(directory, 'src')).sort()).toEqual(['existing.ts', 'raced.ts']);
  });

  it('keeps a created directory that another writer put a file into before the rollback', async () => {
    const directory = workspace();
    race.destination = join(directory, 'src/raced.ts');
    race.content = 'racing writer';
    race.alsoWrite = { path: join(directory, 'out/theirs.txt'), content: 'theirs' };
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'out/sub/new.ts', content: 'new', createOnly: true },
        { path: 'src/raced.ts', content: 'agent file', createOnly: true }
      ]
    });
    expect(result.error?.code).toBe('CONFLICT');
    // out/sub was this call's and is empty again; out holds the other writer's file and stays.
    expect(readdirSync(join(directory, 'out'))).toEqual(['theirs.txt']);
  });

  it('refuses duplicate paths in one batch, however they are spelled, before writing anything', async () => {
    const directory = workspace();
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'src/dup.ts', content: 'one', createOnly: true },
        { path: 'src/./dup.ts', content: 'two' }
      ]
    });
    expect(result.error?.code).toBe('INVALID_INPUT');
    expect(result.error?.message).toContain('duplicate path in batch: src/dup.ts');
    expect(existsSync(join(directory, 'src/dup.ts'))).toBe(false);
  });

  it('removes a placed create-only entry and restores earlier renames when a later rename fails', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'src/second.ts'), 'second original');
    race.renameFailTarget = join(directory, 'src/second.ts');
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'src/existing.ts', content: 'changed' },
        { path: 'src/new.ts', content: 'fresh', createOnly: true },
        { path: 'src/second.ts', content: 'second changed' }
      ]
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INTERNAL_ERROR');
    expect(existsSync(join(directory, 'src/new.ts'))).toBe(false);
    expect(readFileSync(join(directory, 'src/existing.ts'), 'utf8')).toBe('original');
    expect(readFileSync(join(directory, 'src/second.ts'), 'utf8')).toBe('second original');
    expect(leftovers(directory)).toEqual([]);
  });

  it('keeps a foreign file that replaced a placed create-only entry before the rollback', async () => {
    const directory = workspace();
    race.renameFailTarget = join(directory, 'src/existing.ts');
    race.foreign = { path: join(directory, 'src/new.ts'), content: 'foreign writer' };
    const result = await executeWorkerRequest('files_write_batch', {
      files: [
        { path: 'src/new.ts', content: 'fresh', createOnly: true },
        { path: 'src/existing.ts', content: 'changed' }
      ]
    });
    expect(result.ok).toBe(false);
    expect(readFileSync(join(directory, 'src/new.ts'), 'utf8')).toBe('foreign writer');
    expect(readFileSync(join(directory, 'src/existing.ts'), 'utf8')).toBe('original');
  });

  it.skipIf(!symlinksSupported)('refuses a dangling symlink, a symlink to a directory and a directory at a create-only path, leaving each untouched', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'inner'));
    mkdirSync(join(directory, 'src/dir'));
    symlinkSync(join(directory, 'missing-target'), join(directory, 'src/dangling'));
    symlinkSync(join(directory, 'inner'), join(directory, 'src/to-dir'));
    for (const path of ['src/dangling', 'src/to-dir', 'src/dir']) {
      const result = await executeWorkerRequest('files_write_batch', {
        files: [{ path: 'src/other.ts', content: 'other', createOnly: true }, { path, content: 'agent file', createOnly: true }]
      });
      expect(result.error?.code, path).toBe('CONFLICT');
      expect(existsSync(join(directory, 'src/other.ts'))).toBe(false);
    }
    expect(readlinkSync(join(directory, 'src/dangling'))).toBe(join(directory, 'missing-target'));
    expect(existsSync(join(directory, 'missing-target'))).toBe(false);
    expect(readlinkSync(join(directory, 'src/to-dir'))).toBe(join(directory, 'inner'));
    expect(readdirSync(join(directory, 'inner'))).toEqual([]);
    expect(lstatSync(join(directory, 'src/dir')).isDirectory()).toBe(true);
    expect(readdirSync(join(directory, 'src/dir'))).toEqual([]);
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
