import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function workspaceWith(name: string, content: string | Buffer): string {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-files-read-utf8-'));
  temporaryDirectories.push(root);
  process.env.CH_WORKSPACE_ROOT = root;
  writeFileSync(join(root, name), content);
  return root;
}

type ReadData = { content: string; bytesReturned: number; totalBytes: number; eof: boolean };

/** Pages `files_read` to the end with the returned cursor and returns every page. */
async function pageFile(path: string, limit: number): Promise<{ pages: ReadData[]; joined: string }> {
  const pages: ReadData[] = [];
  let cursor: string | undefined;
  // A page must always advance, so this bound is a failure signal rather than a real ceiling.
  for (let page = 0; page < 10_000; page++) {
    const result = await executeWorkerRequest('files_read', { path, limit, ...(cursor === undefined ? {} : { cursor }) });
    expect(result.ok).toBe(true);
    const data = result.data as ReadData;
    pages.push(data);
    if (result.truncated !== true) {
      expect(data.eof).toBe(true);
      return { pages, joined: pages.map((entry) => entry.content).join('') };
    }
    const previous = cursor === undefined ? 0 : Number(cursor.split(':')[0]);
    const next = result.cursor as string;
    expect(Number(next.split(':')[0])).toBe(previous + data.bytesReturned);
    expect(data.bytesReturned).toBeGreaterThan(0);
    cursor = next;
  }
  throw new Error('files_read paging did not terminate');
}

// Two-byte accented, three-byte CJK and four-byte emoji characters mixed with ASCII.
const MIXED = 'aé日🙂b ñ語😀\n'.repeat(40);

describe('files_read UTF-8 page seams', () => {
  for (const limit of [1, 2, 3, 5, 7]) {
    it(`never splits a multi-byte character at limit ${limit}`, async () => {
      const root = workspaceWith('mixed.txt', MIXED);
      const { pages, joined } = await pageFile('mixed.txt', limit);

      expect(pages.length).toBeGreaterThan(1);
      expect(Buffer.from(joined, 'utf8').equals(readFileSync(join(root, 'mixed.txt')))).toBe(true);
      for (const page of pages) {
        expect(page.content).not.toContain('�');
        expect(page.bytesReturned).toBe(Buffer.byteLength(page.content, 'utf8'));
        expect(page.totalBytes).toBe(Buffer.byteLength(MIXED, 'utf8'));
      }
    });
  }

  it('ends a truncated readAll on a character boundary and continues from its cursor', async () => {
    // 1 MiB is not a multiple of three, so the cap falls inside a three-byte character.
    const content = '日'.repeat(400_000);
    workspaceWith('big.txt', content);

    const first = await executeWorkerRequest('files_read', { path: 'big.txt', readAll: true });
    expect(first.ok).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.message).toMatch(/truncated/);
    const head = first.data as ReadData;
    expect(head.content).not.toContain('\uFFFD');
    expect(head.bytesReturned).toBe(Buffer.byteLength(head.content, 'utf8'));
    expect(head.bytesReturned).toBeLessThan(1_048_576);
    expect(Number(String(first.cursor).split(':')[0])).toBe(head.bytesReturned);

    // A readAll with the cursor continues instead of returning the first page again.
    const rest = await executeWorkerRequest('files_read', { path: 'big.txt', readAll: true, cursor: first.cursor });
    expect(rest.ok).toBe(true);
    expect(rest.truncated).toBe(false);
    expect(head.content + (rest.data as ReadData).content).toBe(content);
  });

  it('keeps exact byte pages for binary content', async () => {
    // Continuation bytes after a NUL: binary, so no character alignment applies.
    workspaceWith('blob.bin', Buffer.from([0x00, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]));
    const { pages } = await pageFile('blob.bin', 3);
    expect(pages.map((page) => page.bytesReturned)).toEqual([3, 3, 2]);
  });
});

describe('files_read offset bounds', () => {
  it('reads an empty final page at the end of the file', async () => {
    workspaceWith('ten.txt', '0123456789');
    const result = await executeWorkerRequest('files_read', { path: 'ten.txt', offset: 10 });
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ content: '', bytesReturned: 0, totalBytes: 10, eof: true });
  });

  it('refuses an offset past the end of the file instead of a negative length', async () => {
    workspaceWith('ten.txt', '0123456789');
    const result = await executeWorkerRequest('files_read', { path: 'ten.txt', offset: 15 });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(result.message).toContain('beyond the end of the file');
  });

  it('refuses a cursor offset past the end of the file the same way', async () => {
    workspaceWith('ten.txt', '0123456789');
    const first = await executeWorkerRequest('files_read', { path: 'ten.txt', limit: 4 });
    const tag = String(first.cursor).split(':')[1];
    const result = await executeWorkerRequest('files_read', { path: 'ten.txt', cursor: `11:${tag}` });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(result.message).toContain('beyond the end of the file');
  });

  it('reads offset 0 of an empty file and refuses offset 1', async () => {
    workspaceWith('empty.txt', '');
    const first = await executeWorkerRequest('files_read', { path: 'empty.txt', offset: 0 });
    expect(first.data).toMatchObject({ content: '', bytesReturned: 0, totalBytes: 0, eof: true });
    const past = await executeWorkerRequest('files_read', { path: 'empty.txt', offset: 1 });
    expect(past).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses readAll and binary reads past the end of the file', async () => {
    workspaceWith('ten.txt', '0123456789');
    const readAll = await executeWorkerRequest('files_read', { path: 'ten.txt', offset: 11, readAll: true });
    expect(readAll).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    workspaceWith('blob.bin', Buffer.from([0, 1, 2, 3, 0xff]));
    const binary = await executeWorkerRequest('files_read', { path: 'blob.bin', offset: 6 });
    expect(binary).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('refuses an offset that is not a non-negative integer with a plain message', async () => {
    workspaceWith('ten.txt', '0123456789');
    const result = await executeWorkerRequest('files_read', { path: 'ten.txt', offset: 1.5 });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'invalid offset' } });
  });
});
