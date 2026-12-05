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

  it('ends a truncated readAll on a character boundary and continues from the cursor', async () => {
    // One leading ASCII byte puts every three-byte character across the 1 MiB cap.
    const content = `x${'日'.repeat(400_000)}`;
    workspaceWith('big.txt', content);

    const first = await executeWorkerRequest('files_read', { path: 'big.txt', readAll: true });
    expect(first.ok).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.message).toMatch(/truncated/);
    const head = first.data as ReadData;
    expect(head.content).not.toContain('�');
    expect(head.bytesReturned).toBe(Buffer.byteLength(head.content, 'utf8'));
    expect(head.bytesReturned).toBeLessThanOrEqual(1_048_576);
    expect(Number(String(first.cursor).split(':')[0])).toBe(head.bytesReturned);

    const rest = await executeWorkerRequest('files_read', { path: 'big.txt', cursor: first.cursor, limit: 2_000_000 });
    expect(rest.ok).toBe(true);
    expect(head.content + (rest.data as ReadData).content).toBe(content);
  });

  it('keeps exact byte pages for binary content', async () => {
    // Continuation bytes after a NUL: binary, so no character alignment applies.
    workspaceWith('blob.bin', Buffer.from([0x00, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]));
    const { pages } = await pageFile('blob.bin', 3);
    expect(pages.map((page) => page.bytesReturned)).toEqual([3, 3, 2]);
  });
});
