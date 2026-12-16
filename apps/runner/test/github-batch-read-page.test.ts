import { describe, expect, it } from 'vitest';
import { parseBatchReadHelperOutput, shapeBatchReadPage, type BatchReadItem } from '../src/github-batch-read-page.js';

const commit = 'c'.repeat(40);
const repository = { id: 4242, fullName: 'acme/widgets', headSha: commit };
const file = (content: string) => ({
  status: 'ok', output: { exists: true, commitSha: commit, type: 'file', sha: 'b'.repeat(40), size: content.length, encoding: 'base64', content: Buffer.from(content).toString('base64') }
});
const helper = (items: unknown[]) => JSON.stringify({ repository, commitSha: commit, items });
const items = (count: number): BatchReadItem[] => Array.from({ length: count }, (_, index) => ({ action: 'file_read', path: `f${index}.ts` }));
const shape = (raw: string, list: BatchReadItem[], budgetBytes: number) => shapeBatchReadPage({
  scope: 'scope', revision: undefined, items: list, output: parseBatchReadHelperOutput(raw, list.length), budgetBytes, credentials: ['secret-token']
});

describe('parseBatchReadHelperOutput', () => {
  it('refuses output that is not one result per item or whose commit differs from the repository head', () => {
    expect(() => parseBatchReadHelperOutput(helper([file('a')]), 2)).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
    expect(() => parseBatchReadHelperOutput('not json', 1)).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
    expect(() => parseBatchReadHelperOutput(JSON.stringify({ repository, commitSha: 'd'.repeat(40), items: [file('a')] }), 1))
      .toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
  });
});

describe('shapeBatchReadPage', () => {
  it('keeps the whole response within the budget, every item within its share', () => {
    const list = items(5);
    const page = shape(helper(list.map(() => file('y'.repeat(5_000)))), list, 6_000);
    expect(Buffer.byteLength(page)).toBeLessThanOrEqual(6_000);
    const parsed = JSON.parse(page);
    expect(parsed.items.every((item: { ok: boolean; result: { nextCursor: unknown } }) => item.ok && typeof item.result.nextCursor === 'string')).toBe(true);
  });

  it('lets a small item leave its unused share to the items after it', () => {
    const list = items(2);
    const page = JSON.parse(shape(helper([file('tiny'), file('z'.repeat(3_000))]), list, 4_000));
    // An equal split would give each item under 2,000 bytes and cut the second file.
    expect(page.items[1].result).toMatchObject({ content: 'z'.repeat(3_000), nextCursor: null });
  });

  it('shortens a long item error to its share and refuses a budget too small for the batch', () => {
    const list = items(2);
    const raw = helper([{ status: 'error', exitCode: 1, stderr: `gh: ${'x'.repeat(1_900)} (HTTP 500)`, stdout: '' }, file('ok')]);
    const page = JSON.parse(shape(raw, list, 1_500));
    expect(page.items[0]).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', retryable: true } });
    expect(page.items[1]).toMatchObject({ ok: true, result: { content: 'ok' } });
    expect(() => shape(raw, list, 300)).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });

  it('withholds content holding the read credential as that item\'s FORBIDDEN error', () => {
    const list = items(2);
    const page = JSON.parse(shape(helper([file('token=secret-token'), file('fine')]), list, 8_000));
    expect(page.items.map((item: { ok: boolean; error?: { code: string } }) => item.ok || item.error!.code)).toEqual(['FORBIDDEN', true]);
  });
});
