import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HarnessError } from '@cloud-harness/contracts';
import { assertCursorRepository } from './github-pull-request-diff-and-file-pages.js';

/**
 * Turns the gh helper's output for github_read code_search into one bounded page.
 *
 * GitHub's code search returns at most the first 1,000 results of a query, searches only the default branch,
 * and may stop early (`incomplete_results`). Each of those cuts is reported separately from the byte budget
 * this module applies, so a caller can tell "no more results exist" from "GitHub would not return them".
 * Cursors are opaque base64url JSON bound to the principal or workspace scope, the exact query and page size,
 * and, for a read that names its repository directly, GitHub's numeric repository ID.
 */

/** GitHub returns at most this many results of one code search, however they are paged. */
export const CODE_SEARCH_UPSTREAM_LIMIT = 1_000;
/** Longest text-match fragment returned per result; GitHub's fragments are normally far shorter. */
export const CODE_SEARCH_FRAGMENT_MAX_CHARS = 1_000;
/** Text-match fragments returned per result. */
export const CODE_SEARCH_FRAGMENTS_PER_RESULT = 3;

type CodeSearchCursor = { v: 1; k: 'code_search'; t: string; i: number; r?: number };

const CodeSearchHelperOutputSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  incompleteResults: z.boolean(),
  items: z.array(z.object({
    path: z.string(),
    name: z.string(),
    sha: z.string(),
    url: z.string().nullish(),
    repositoryId: z.number().int().positive(),
    fragments: z.array(z.string())
  }))
});
export type CodeSearchHelperOutput = z.infer<typeof CodeSearchHelperOutputSchema>;

/** Validates the gh helper's JSON for code_search before any of it is trusted. */
export function parseCodeSearchHelperOutput(stdout: string): CodeSearchHelperOutput {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    value = undefined;
  }
  const parsed = CodeSearchHelperOutputSchema.safeParse(value);
  if (!parsed.success) throw new HarnessError('UNAVAILABLE', 'GitHub code_search returned an unexpected response', 502, true);
  return parsed.data;
}

function invalidCursor(): HarnessError {
  return new HarnessError('INVALID_INPUT', 'cursor is not valid for this request; omit it to start from the beginning');
}

function codeSearchBinding(scope: string, query: string, limit: number): string {
  return createHash('sha256').update(`${scope}\0code_search\0${query}\0${limit}`).digest('hex').slice(0, 24);
}

/** Reads a code_search cursor; it must belong to the same scope, query, and page size. */
export function decodeCodeSearchCursor(cursor: string | undefined, scope: string, query: string, limit: number): CodeSearchCursor | undefined {
  if (cursor === undefined) return undefined;
  let value: Record<string, unknown> | undefined;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) value = decoded as Record<string, unknown>;
  } catch { /* reported below */ }
  if (!value || value.v !== 1 || value.k !== 'code_search' || value.t !== codeSearchBinding(scope, query, limit)
    || typeof value.i !== 'number' || !Number.isSafeInteger(value.i) || value.i <= 0 || value.i >= CODE_SEARCH_UPSTREAM_LIMIT
    || (value.r !== undefined && !(typeof value.r === 'number' && Number.isSafeInteger(value.r) && value.r > 0))) {
    throw invalidCursor();
  }
  return value as CodeSearchCursor;
}

/**
 * The GitHub page to request for results starting at `index`, and how many of its leading results to drop.
 * GitHub pages by number, so a page cut short by the byte budget resumes by requesting the usual `limit`-sized
 * page that holds `index` and skipping the results before it: nothing is skipped or repeated. Only where that
 * page would reach past GitHub's first 1,000 results does the page size shrink to one that starts at `index`.
 */
export function codeSearchWindow(index: number, limit: number): { page: number; perPage: number; skip: number } {
  const page = Math.floor(index / limit) + 1;
  if (page * limit <= CODE_SEARCH_UPSTREAM_LIMIT) return { page, perPage: limit, skip: index % limit };
  for (let perPage = Math.min(limit, CODE_SEARCH_UPSTREAM_LIMIT - index); perPage > 1; perPage -= 1) {
    if (index % perPage === 0) return { page: index / perPage + 1, perPage, skip: 0 };
  }
  return { page: index + 1, perPage: 1, skip: 0 };
}

const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');

function boundedFragment(fragment: string): { text: string; cut: boolean } {
  const characters = Array.from(fragment);
  if (characters.length <= CODE_SEARCH_FRAGMENT_MAX_CHARS) return { text: fragment, cut: false };
  return { text: characters.slice(0, CODE_SEARCH_FRAGMENT_MAX_CHARS).join(''), cut: true };
}

/**
 * One code_search response within `budgetBytes`. Results come from GitHub's index of the default branch, so
 * each carries the blob `sha` it matched rather than a commit. `truncated` is true when GitHub itself will not
 * return every match (it stopped early, or the query matched more than 1,000 files); `nextCursor` continues
 * the results GitHub will return, including any this response left out to stay within the byte budget.
 */
export function shapeCodeSearchPage(input: {
  scope: string;
  query: string;
  limit: number;
  startIndex: number;
  cursor: CodeSearchCursor | undefined;
  output: CodeSearchHelperOutput;
  budgetBytes: number;
  /** GitHub's numeric repository ID when the read names its repository directly; cursors carry it. */
  repositoryId?: number;
}): string {
  const { scope, query, limit, startIndex, cursor, output, budgetBytes, repositoryId } = input;
  assertCursorRepository(cursor, repositoryId);
  if (repositoryId !== undefined && output.items.some((item) => item.repositoryId !== repositoryId)) {
    throw new HarnessError('UNAVAILABLE', 'GitHub code_search returned a result from another repository; read it again', 502, true);
  }
  const reachable = Math.min(output.totalCount, CODE_SEARCH_UPSTREAM_LIMIT);
  const items = output.items.map((item) => {
    const fragments = item.fragments.slice(0, CODE_SEARCH_FRAGMENTS_PER_RESULT).map(boundedFragment);
    return {
      path: item.path,
      name: item.name,
      sha: item.sha,
      ...(item.url ? { url: item.url } : {}),
      fragments: fragments.map((fragment) => fragment.text),
      fragmentsTruncated: fragments.some((fragment) => fragment.cut) || item.fragments.length > CODE_SEARCH_FRAGMENTS_PER_RESULT
    };
  });
  const render = (kept: typeof items, byteLimit: boolean, nextCursor: string | null) => JSON.stringify({
    query,
    searchedRef: 'default_branch',
    totalCount: output.totalCount,
    startIndex,
    resultsReturned: kept.length,
    truncated: output.incompleteResults || output.totalCount > CODE_SEARCH_UPSTREAM_LIMIT,
    truncation: { incompleteResults: output.incompleteResults, resultLimit: output.totalCount > CODE_SEARCH_UPSTREAM_LIMIT, byteLimit },
    nextCursor,
    items: kept
  });
  const cursorFor = (index: number): string | null => (index < reachable && index < CODE_SEARCH_UPSTREAM_LIMIT
    ? Buffer.from(JSON.stringify({ v: 1, k: 'code_search', t: codeSearchBinding(scope, query, limit), i: index, ...(repositoryId === undefined ? {} : { r: repositoryId }) } satisfies CodeSearchCursor)).toString('base64url')
    : null);
  // The empty page is measured with the longest values its envelope can take, so adding entries only grows it.
  const longestCursor = cursorFor(Math.max(startIndex + 1, CODE_SEARCH_UPSTREAM_LIMIT - 1)) ?? 'x'.repeat(200);
  let used = byteLength(render([], false, longestCursor)) - 1 + String(items.length).length;
  if (used > budgetBytes) throw budgetTooSmall(budgetBytes);
  const kept: typeof items = [];
  for (const item of items) {
    const size = byteLength(JSON.stringify(item)) + (kept.length > 0 ? 1 : 0);
    if (used + size > budgetBytes) break;
    kept.push(item);
    used += size;
  }
  if (kept.length === 0 && items.length > 0) throw budgetTooSmall(budgetBytes);
  // A page with no results ends the search even if GitHub's count says more exist: it returned none to continue from.
  const nextCursor = items.length === 0 ? null : cursorFor(startIndex + kept.length);
  return render(kept, kept.length < items.length, nextCursor);
}

function budgetTooSmall(budgetBytes: number): HarnessError {
  return new HarnessError('LIMIT_EXCEEDED', `the smallest page of this read does not fit the ${budgetBytes}-byte response limit`);
}
