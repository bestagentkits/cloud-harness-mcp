import { describe, expect, it } from 'vitest';
import {
  CODE_SEARCH_FRAGMENT_MAX_CHARS,
  CODE_SEARCH_UPSTREAM_LIMIT,
  codeSearchWindow,
  decodeCodeSearchCursor,
  parseCodeSearchHelperOutput,
  shapeCodeSearchPage,
  type CodeSearchHelperOutput
} from '../src/github-code-search-page.js';

const item = (index: number, fragments = [`hit ${index}`]) => ({
  path: `src/f${index}.ts`, name: `f${index}.ts`, sha: 'a'.repeat(40), url: null, repositoryId: 7, fragments
});
const helper = (totalCount: number, count: number, incompleteResults = false): CodeSearchHelperOutput => ({
  totalCount, incompleteResults, items: Array.from({ length: count }, (_, index) => item(index))
});
const shape = (output: CodeSearchHelperOutput, extra: Partial<Parameters<typeof shapeCodeSearchPage>[0]> = {}) => JSON.parse(shapeCodeSearchPage({
  scope: 'scope', query: 'needle', limit: 20, startIndex: 0, cursor: undefined, output, budgetBytes: 262_144, ...extra
}));

describe('codeSearchWindow', () => {
  it('requests the usual page holding the index and skips the results before it', () => {
    expect(codeSearchWindow(0, 20)).toEqual({ page: 1, perPage: 20, skip: 0 });
    expect(codeSearchWindow(40, 20)).toEqual({ page: 3, perPage: 20, skip: 0 });
    // A byte cut left the index unaligned: the full page is read again and its leading results dropped.
    expect(codeSearchWindow(27, 20)).toEqual({ page: 2, perPage: 20, skip: 7 });
    expect(codeSearchWindow(997, 100)).toEqual({ page: 10, perPage: 100, skip: 97 });
    // Only a page reaching past GitHub's 1,000th result shrinks to one that starts at the index.
    expect(codeSearchWindow(990, 30)).toEqual({ page: 100, perPage: 10, skip: 0 });
    for (const [index, limit] of [[0, 100], [13, 100], [990, 30], [999, 7], [500, 3], [27, 20], [981, 30]] as const) {
      const { page, perPage, skip } = codeSearchWindow(index, limit);
      expect((page - 1) * perPage + skip, `${index}/${limit}`).toBe(index);
      expect(page * perPage).toBeLessThanOrEqual(CODE_SEARCH_UPSTREAM_LIMIT);
      expect(perPage).toBeLessThanOrEqual(limit);
      expect(skip).toBeLessThan(perPage);
    }
  });
});

describe('shapeCodeSearchPage', () => {
  it('reports a complete result set without a cursor', () => {
    expect(shape(helper(2, 2))).toMatchObject({
      searchedRef: 'default_branch', totalCount: 2, resultsReturned: 2, truncated: false, nextCursor: null,
      truncation: { incompleteResults: false, resultLimit: false, byteLimit: false }
    });
  });

  it('keeps the response within the byte budget and continues from the first result left out', () => {
    const output = helper(50, 20);
    for (const budgetBytes of [700, 1_000, 2_000]) {
      const text = shapeCodeSearchPage({ scope: 'scope', query: 'needle', limit: 20, startIndex: 0, cursor: undefined, output, budgetBytes });
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budgetBytes);
      const page = JSON.parse(text);
      expect(page.truncation.byteLimit).toBe(true);
      const cursor = decodeCodeSearchCursor(page.nextCursor, 'scope', 'needle', 20);
      expect(cursor?.i).toBe(page.resultsReturned);
    }
    expect(() => shape(output, { budgetBytes: 100 })).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });

  it('bounds fragments and says when it cut them', () => {
    const long = 'x'.repeat(CODE_SEARCH_FRAGMENT_MAX_CHARS + 5);
    const page = shape({ totalCount: 1, incompleteResults: false, items: [item(0, [long, 'b', 'c', 'd'])] });
    expect(page.items[0].fragments).toHaveLength(3);
    expect(page.items[0].fragments[0]).toHaveLength(CODE_SEARCH_FRAGMENT_MAX_CHARS);
    expect(page.items[0].fragmentsTruncated).toBe(true);
  });

  it('ends at GitHub\'s 1,000th result and when GitHub returns an empty page', () => {
    expect(shape(helper(5_000, 20), { startIndex: 980 })).toMatchObject({ nextCursor: null, truncated: true, truncation: { resultLimit: true } });
    expect(shape(helper(30, 0), { startIndex: 20 })).toMatchObject({ nextCursor: null, resultsReturned: 0 });
  });

  it('binds the repository id and refuses results from another repository', () => {
    const page = shape(helper(40, 20), { repositoryId: 7 });
    const cursor = decodeCodeSearchCursor(page.nextCursor, 'scope', 'needle', 20);
    expect(cursor?.r).toBe(7);
    expect(() => shape(helper(40, 20), { repositoryId: 7, startIndex: 20, cursor, output: helper(40, 20) })).not.toThrow();
    expect(() => shape(helper(40, 20), { repositoryId: 8, cursor })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => shape(helper(40, 20), { repositoryId: 8 })).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
  });
});

describe('decodeCodeSearchCursor', () => {
  it('refuses a cursor for another scope, query, page size, or a forged index', () => {
    const { nextCursor } = shape(helper(40, 20));
    expect(decodeCodeSearchCursor(nextCursor, 'scope', 'needle', 20)).toMatchObject({ i: 20 });
    for (const [scope, query, limit] of [['other', 'needle', 20], ['scope', 'haystack', 20], ['scope', 'needle', 10]] as const) {
      expect(() => decodeCodeSearchCursor(nextCursor, scope, query, limit)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
    const forged = JSON.parse(Buffer.from(nextCursor, 'base64url').toString('utf8'));
    for (const i of [0, -1, 1_000, 1.5]) {
      const cursor = Buffer.from(JSON.stringify({ ...forged, i })).toString('base64url');
      expect(() => decodeCodeSearchCursor(cursor, 'scope', 'needle', 20)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
    expect(() => decodeCodeSearchCursor('not-json', 'scope', 'needle', 20)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('parseCodeSearchHelperOutput', () => {
  it('refuses output that does not match the helper contract', () => {
    expect(parseCodeSearchHelperOutput(JSON.stringify(helper(1, 1))).items).toHaveLength(1);
    for (const stdout of ['', '{}', '{"totalCount":1,"incompleteResults":false,"items":[{"path":"a"}]}']) {
      expect(() => parseCodeSearchHelperOutput(stdout)).toThrow(expect.objectContaining({ code: 'UNAVAILABLE' }));
    }
  });
});
