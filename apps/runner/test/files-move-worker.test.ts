import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isWindows, symlinksSupported } from './platform-support.js';

// A concurrent writer is simulated by creating the destination right after the worker's
// existence check finds it missing, which is before the move places the source.
const race = vi.hoisted(() => ({
  destination: undefined as string | undefined,
  content: '',
  directory: false,
  linkError: undefined as string | undefined,
  linkErrorSource: undefined as string | undefined,
  linkCalls: [] as Array<[string, string]>,
  renameRace: undefined as { source: string; action: 'fill' | 'remove-source' } | undefined,
  rmError: undefined as { path: string; code: string; replace?: string } | undefined,
  caseAlias: undefined as { alias: string; entry: string } | undefined,
  // A parent directory spelled differently on a casefold directory: realpath keeps the typed spelling.
  dirAlias: undefined as { alias: string; entry: string } | undefined
}));

function viaDir(path: unknown): string {
  const value = String(path);
  const alias = race.dirAlias;
  if (!alias) return value;
  if (value === alias.alias) return alias.entry;
  return value.startsWith(`${alias.alias}/`) ? `${alias.entry}${value.slice(alias.alias.length)}` : value;
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      if (race.dirAlias && String(args[0]) === race.dirAlias.alias) return race.dirAlias.alias;
      return actual.realpath(...args);
    },
    stat: async (...args: Parameters<typeof actual.stat>) => actual.stat(viaDir(args[0]), args[1]),
    readdir: async (...args: Parameters<typeof actual.readdir>) => actual.readdir(viaDir(args[0]), args[1] as never),
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (race.dirAlias) return actual.lstat(viaDir(args[0]), args[1]);
      if (race.caseAlias && String(args[0]) === race.caseAlias.alias && existsCaseEntry()) return actual.lstat(race.caseAlias.entry);
      try {
        return await actual.lstat(...args);
      } catch (error) {
        if (race.destination && String(args[0]) === race.destination) {
          if (race.directory) await actual.mkdir(race.destination);
          else await actual.writeFile(race.destination, race.content);
          race.destination = undefined;
        }
        throw error;
      }
    },
    link: async (...args: Parameters<typeof actual.link>) => {
      race.linkCalls.push([String(args[0]), String(args[1])]);
      if (race.dirAlias) return actual.link(viaDir(args[0]), viaDir(args[1]));
      if (race.linkError && (!race.linkErrorSource || String(args[0]) === race.linkErrorSource)) throw Object.assign(new Error(`${race.linkError}: link refused`), { code: race.linkError });
      return actual.link(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (race.dirAlias) return actual.rename(viaDir(args[0]), viaDir(args[1]));
      if (race.caseAlias && String(args[0]) === race.caseAlias.alias && existsCaseEntry()) return actual.rename(race.caseAlias.entry, args[1]);
      if (race.renameRace && String(args[0]) === race.renameRace.source) {
        if (race.renameRace.action === 'fill') await actual.writeFile(join(String(args[1]), 'claimed.txt'), 'written by a running agent');
        else await actual.rm(race.renameRace.source, { recursive: true });
        race.renameRace = undefined;
      }
      return actual.rename(...args);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (race.dirAlias) return actual.rm(viaDir(args[0]), args[1]);
      if (race.caseAlias && String(args[0]) === race.caseAlias.alias) return actual.rm(race.caseAlias.entry, args[1]);
      if (race.rmError && String(args[0]) === race.rmError.path) {
        if (race.rmError.replace) {
          await actual.unlink(race.rmError.replace);
          await actual.writeFile(race.rmError.replace, 'replaced by another writer');
        }
        throw Object.assign(new Error(`${race.rmError.code}: remove refused`), { code: race.rmError.code });
      }
      return actual.rm(...args);
    }
  };
});

// A case-insensitive file system is simulated by resolving the alias name to the entry.
function existsCaseEntry() {
  try { lstatSync(race.caseAlias!.entry); return true; } catch { return false; }
}

const { executeWorkerRequest } = await import('../../../worker/harness-worker.mjs');

const temporaryDirectories: string[] = [];
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

afterEach(() => {
  delete process.env.CH_WORKSPACE_ROOT;
  race.destination = undefined;
  race.directory = false;
  race.linkError = undefined;
  race.linkErrorSource = undefined;
  race.linkCalls = [];
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  race.renameRace = undefined;
  race.rmError = undefined;
  race.caseAlias = undefined;
  race.dirAlias = undefined;
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function workspace() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'cloud-harness-files-move-')));
  temporaryDirectories.push(directory);
  process.env.CH_WORKSPACE_ROOT = directory;
  return directory;
}

function move(source: string, destination: string, overwrite = false) {
  return executeWorkerRequest('files_move', { source, destination, overwrite });
}

describe('files_move placement', () => {
  it('moves a file to a new path', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual(['b.txt']);
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('source bytes');
  });

  it('refuses an existing destination without overwrite and leaves both files unchanged', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    writeFileSync(join(directory, 'b.txt'), 'operator edit');
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination already exists' } });
    expect(readFileSync(join(directory, 'a.txt'), 'utf8')).toBe('source bytes');
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('operator edit');
  });

  it('never replaces a file created after the existence check when overwrite is off', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.destination = join(directory, 'b.txt');
    race.content = 'written by a running agent';
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination already exists' } });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('written by a running agent');
    expect(readFileSync(join(directory, 'a.txt'), 'utf8')).toBe('source bytes');
  });

  it.skipIf(!symlinksSupported)('moves a symlink as itself, including a dangling one', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'target.txt'), 'target');
    symlinkSync('target.txt', join(directory, 'live'));
    symlinkSync('missing.txt', join(directory, 'dangling'));
    expect(await move('live', 'live-moved')).toMatchObject({ ok: true });
    expect(await move('dangling', 'dangling-moved')).toMatchObject({ ok: true });
    expect(lstatSync(join(directory, 'live-moved')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(directory, 'live-moved'))).toBe('target.txt');
    expect(readlinkSync(join(directory, 'dangling-moved'))).toBe('missing.txt');
    expect(readdirSync(directory).sort()).toEqual(['dangling-moved', 'live-moved', 'target.txt']);
  });

  it.skipIf(!symlinksSupported)('falls back to an exclusive copy where hard links are unsupported', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    symlinkSync('a.txt', join(directory, 'link'));
    race.linkError = 'EPERM';
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: true });
    expect(await move('link', 'link-moved')).toMatchObject({ ok: true });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('source bytes');
    expect(readlinkSync(join(directory, 'link-moved'))).toBe('a.txt');
    expect(readdirSync(directory).sort()).toEqual(['b.txt', 'link-moved']);
  });

  it.skipIf(process.platform === 'win32')('keeps the file mode in the copy fallback', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'run.sh'), '#!/bin/sh\n');
    chmodSync(join(directory, 'run.sh'), 0o750);
    race.linkError = 'EXDEV';
    expect(await move('run.sh', 'bin.sh')).toMatchObject({ ok: true });
    expect(lstatSync(join(directory, 'bin.sh')).mode & 0o777).toBe(0o750);
    expect(readdirSync(directory)).toEqual(['bin.sh']);
  });

  it('links a temporary copy into place when only the source cannot be linked', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.linkError = 'EPERM';
    race.linkErrorSource = join(directory, 'a.txt');
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: true });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('source bytes');
    expect(readdirSync(directory)).toEqual(['b.txt']);
    expect(race.linkCalls).toHaveLength(2);
    expect(race.linkCalls[0]).toEqual([join(directory, 'a.txt'), join(directory, 'b.txt')]);
    expect(race.linkCalls[1][0]).toMatch(/\.cloud-harness-\d+-[0-9a-f]{16}\.tmp$/);
    expect(race.linkCalls[1][1]).toBe(join(directory, 'b.txt'));
  });

  it('copies exclusively straight to the destination on a file system without hard links', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.linkError = 'ENOTSUP';
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: true });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('source bytes');
    expect(readdirSync(directory)).toEqual(['b.txt']);
    expect(race.linkCalls).toHaveLength(1);
  });

  // mkfifo is POSIX-only.
  it.skipIf(isWindows)('refuses to copy a FIFO where hard links are unsupported', async () => {
    const directory = workspace();
    execFileSync('mkfifo', [join(directory, 'pipe')]);
    race.linkError = 'ENOTSUP';
    expect(await move('pipe', 'pipe-moved')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('not a regular file') } });
    expect(lstatSync(join(directory, 'pipe')).isFIFO()).toBe(true);
    expect(readdirSync(directory)).toEqual(['pipe']);
  });

  it('keeps the fallback exclusive against a file created after the check', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.linkError = 'ENOTSUP';
    race.destination = join(directory, 'b.txt');
    race.content = 'written by a running agent';
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('written by a running agent');
    expect(readFileSync(join(directory, 'a.txt'), 'utf8')).toBe('source bytes');
  });

  it('removes the new name and keeps the source when the source cannot be removed', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.rmError = { path: join(directory, 'a.txt'), code: 'EBUSY' };
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: false });
    expect(readdirSync(directory)).toEqual(['a.txt']);
  });

  it('keeps the destination when the source vanished after placement', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.rmError = { path: join(directory, 'a.txt'), code: 'ENOENT' };
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: true });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('source bytes');
  });

  it('does not roll back a destination that no longer holds the placed file', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    race.rmError = { path: join(directory, 'a.txt'), code: 'EBUSY', replace: join(directory, 'b.txt') };
    expect(await move('a.txt', 'b.txt')).toMatchObject({ ok: false });
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('replaced by another writer');
    expect(readFileSync(join(directory, 'a.txt'), 'utf8')).toBe('source bytes');
  });

  it('never replaces a directory created after the existence check when moving a directory', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'src'));
    writeFileSync(join(directory, 'src', 'file.txt'), 'inside');
    race.destination = join(directory, 'dst');
    race.directory = true;
    expect(await move('src', 'dst')).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination already exists' } });
    expect(readdirSync(join(directory, 'dst'))).toEqual([]);
    expect(readFileSync(join(directory, 'src', 'file.txt'), 'utf8')).toBe('inside');
  });

  it('refuses a directory move onto a file created after the existence check', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'src'));
    race.destination = join(directory, 'dst');
    race.content = 'written by a running agent';
    expect(await move('src', 'dst')).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination already exists' } });
    expect(readFileSync(join(directory, 'dst'), 'utf8')).toBe('written by a running agent');
    expect(lstatSync(join(directory, 'src')).isDirectory()).toBe(true);
  });

  it('replaces an existing file with overwrite', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'a.txt'), 'source bytes');
    writeFileSync(join(directory, 'b.txt'), 'old');
    expect(await move('a.txt', 'b.txt', true)).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual(['b.txt']);
    expect(readFileSync(join(directory, 'b.txt'), 'utf8')).toBe('source bytes');
  });

  it('moves a directory and refuses to replace one', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'src'));
    writeFileSync(join(directory, 'src', 'file.txt'), 'inside');
    mkdirSync(join(directory, 'taken'));
    expect(await move('src', 'dst')).toMatchObject({ ok: true });
    expect(readFileSync(join(directory, 'dst', 'file.txt'), 'utf8')).toBe('inside');
    expect(await move('dst', 'taken', true)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'overwrite does not replace directories' } });
    expect(readdirSync(directory).sort()).toEqual(['dst', 'taken']);
  });

  // The placeholder guard relies on POSIX rename(2); win32 renames straight onto the free name.
  it.skipIf(isWindows)('refuses a directory move when the placeholder is filled before the rename', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'src'));
    writeFileSync(join(directory, 'src', 'file.txt'), 'inside');
    race.renameRace = { source: join(directory, 'src'), action: 'fill' };
    expect(await move('src', 'dst')).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'destination already exists' } });
    expect(readFileSync(join(directory, 'dst', 'claimed.txt'), 'utf8')).toBe('written by a running agent');
    expect(readFileSync(join(directory, 'src', 'file.txt'), 'utf8')).toBe('inside');
  });

  it('removes the placeholder when the source directory vanishes before the rename', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'src'));
    race.renameRace = { source: join(directory, 'src'), action: 'remove-source' };
    expect(await move('src', 'dst')).toMatchObject({ ok: false });
    expect(existsSync(join(directory, 'dst'))).toBe(false);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('renames a directory straight onto the free name on win32, without the placeholder guard', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'src'));
    writeFileSync(join(directory, 'src', 'file.txt'), 'inside');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    // An empty directory created after the check is replaced there: the documented race.
    race.destination = join(directory, 'dst');
    race.directory = true;
    expect(await move('src', 'dst')).toMatchObject({ ok: true });
    expect(readFileSync(join(directory, 'dst', 'file.txt'), 'utf8')).toBe('inside');
    expect(readdirSync(directory)).toEqual(['dst']);
  });
  it('keeps the file on a case-only rename where the file system ignores case', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'Foo.txt'), 'source bytes');
    race.caseAlias = { alias: join(directory, 'foo.txt'), entry: join(directory, 'Foo.txt') };
    expect(await move('Foo.txt', 'foo.txt', true)).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual(['foo.txt']);
    expect(readFileSync(join(directory, 'foo.txt'), 'utf8')).toBe('source bytes');
  });

  it.skipIf(isWindows)('keeps a file with another hard link on a case-only rename where the file system ignores case', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'Foo.txt'), 'source bytes');
    linkSync(join(directory, 'Foo.txt'), join(directory, 'other.txt'));
    race.caseAlias = { alias: join(directory, 'foo.txt'), entry: join(directory, 'Foo.txt') };
    expect(await move('Foo.txt', 'foo.txt', true)).toMatchObject({ ok: true });
    expect(readdirSync(directory).sort()).toEqual(['foo.txt', 'other.txt']);
    expect(readFileSync(join(directory, 'foo.txt'), 'utf8')).toBe('source bytes');
  });

  it.skipIf(isWindows)('refuses a hard link in another directory that only differs in case without overwrite', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'A'));
    mkdirSync(join(directory, 'B'));
    writeFileSync(join(directory, 'A', 'Foo.txt'), 'source bytes');
    linkSync(join(directory, 'A', 'Foo.txt'), join(directory, 'B', 'foo.txt'));
    race.caseAlias = { alias: join(directory, 'B', 'FOO.TXT'), entry: join(directory, 'B', 'foo.txt') };
    expect(await move('A/Foo.txt', 'B/FOO.TXT')).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(readdirSync(join(directory, 'A'))).toEqual(['Foo.txt']);
    expect(readdirSync(join(directory, 'B'))).toEqual(['foo.txt']);
  });

  it('keeps the file when a normalization-only rename resolves to the source', async () => {
    const directory = workspace();
    const composed = 'caf\u00e9.txt';
    const decomposed = 'cafe\u0301.txt';
    writeFileSync(join(directory, composed), 'source bytes');
    race.caseAlias = { alias: join(directory, decomposed), entry: join(directory, composed) };
    expect(await move(composed, decomposed, true)).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual([decomposed]);
    expect(readFileSync(join(directory, decomposed), 'utf8')).toBe('source bytes');
  });

  it('keeps the file when the caller spells the source differently from the name on disk', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'Foo.txt'), 'source bytes');
    race.caseAlias = { alias: join(directory, 'foo.txt'), entry: join(directory, 'Foo.txt') };
    expect(await move('foo.txt', 'Foo.txt', true)).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual(['Foo.txt']);
    expect(readFileSync(join(directory, 'Foo.txt'), 'utf8')).toBe('source bytes');
  });

  it('puts the entry back under its source name when placing the new spelling fails', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'Foo.txt'), 'source bytes');
    race.caseAlias = { alias: join(directory, 'foo.txt'), entry: join(directory, 'Foo.txt') };
    race.linkError = 'EACCES';
    expect(await move('Foo.txt', 'foo.txt', true)).toMatchObject({ ok: false });
    expect(readdirSync(directory)).toEqual(['Foo.txt']);
  });

  it('keeps the file when only a parent directory is spelled differently on a casefold directory', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'A'));
    writeFileSync(join(directory, 'A', 'x.txt'), 'source bytes');
    race.dirAlias = { alias: join(directory, 'a'), entry: join(directory, 'A') };
    expect(await move('A/x.txt', 'a/x.txt', true)).toMatchObject({ ok: true, message: 'Path already at destination' });
    race.dirAlias = undefined;
    expect(readFileSync(join(directory, 'A', 'x.txt'), 'utf8')).toBe('source bytes');
  });

  it('keeps a case-only rename of a long name within name limits', async () => {
    const directory = workspace();
    const name = `${'F'.repeat(240)}.txt`;
    writeFileSync(join(directory, name), 'source bytes');
    race.caseAlias = { alias: join(directory, name.toLowerCase()), entry: join(directory, name) };
    expect(await move(name, name.toLowerCase(), true)).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual([name.toLowerCase()]);
  });

  it('renames a case-only change in place without overwrite', async () => {
    const directory = workspace();
    mkdirSync(join(directory, 'Src'));
    writeFileSync(join(directory, 'Src', 'file.txt'), 'inside');
    race.caseAlias = { alias: join(directory, 'src'), entry: join(directory, 'Src') };
    expect(await move('Src', 'src')).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual(['src']);
    expect(readFileSync(join(directory, 'src', 'file.txt'), 'utf8')).toBe('inside');
  });

  it.skipIf(isWindows)('still replaces a hard link whose name differs only by case', async () => {
    const directory = workspace();
    writeFileSync(join(directory, 'Foo.txt'), 'source bytes');
    linkSync(join(directory, 'Foo.txt'), join(directory, 'foo.txt'));
    expect(await move('Foo.txt', 'foo.txt', true)).toMatchObject({ ok: true });
    expect(readdirSync(directory)).toEqual(['foo.txt']);
    expect(readFileSync(join(directory, 'foo.txt'), 'utf8')).toBe('source bytes');
  });
});
