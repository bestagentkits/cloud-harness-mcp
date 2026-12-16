import type { NextFunction, Response, Router } from 'express';
import { z } from 'zod';
import { GitHubRepositoryReferenceSchema, TOOL_SCHEMA_BY_NAME, type RunnerPrincipalSelector, type RunnerResponse } from '@cloud-harness/contracts';
import type { DashboardRequest, DashboardRunnerClient } from './dashboard-types.js';

/**
 * Entries the root listing asks for: `tree_list`'s ceiling. GitHub lists the tree depth first, so a cut listing can
 * miss later top-level entries, and the page says so; every other directory is listed exactly by `file_read`.
 */
export const EXPLORER_TREE_MAX_ENTRIES = 10_000;
/** Results per code search page; GitHub allows only a few searches a minute, so pages stay small. */
export const EXPLORER_SEARCH_PAGE_SIZE = 20;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const commitSha = z.string().regex(FULL_SHA, 'sha must be the full commit SHA repository info returned');
const singleQuery = (value: unknown): unknown => (Array.isArray(value) ? null : value);
const repositoryQuery = z.object({ repository: z.preprocess(singleQuery, GitHubRepositoryReferenceSchema) });
const revisionQuery = repositoryQuery.extend({ sha: z.preprocess(singleQuery, commitSha.optional()) });
const pinnedQuery = repositoryQuery.extend({ sha: z.preprocess(singleQuery, commitSha) });
const treeQuery = pinnedQuery.extend({ path: z.preprocess(singleQuery, z.string().max(4_096).optional()) });
const fileQuery = pinnedQuery.extend({
  path: z.preprocess(singleQuery, z.string().min(1).max(4_096)),
  cursor: z.preprocess(singleQuery, z.string().min(1).max(4_096).optional())
});
const searchQuery = repositoryQuery.extend({
  query: z.preprocess(singleQuery, z.string().min(1).max(200)),
  cursor: z.preprocess(singleQuery, z.string().min(1).max(4_096).optional())
});

type Projection = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function pick(value: unknown, keys: readonly string[]): Projection {
  const item = isRecord(value) ? value : {};
  return Object.fromEntries(keys.filter((key) => item[key] !== undefined).map((key) => [key, item[key]]));
}

/** The runner's helper output is a JSON string; anything else is a malformed answer and is not forwarded. */
function helperOutput(result: RunnerResponse): Record<string, unknown> | undefined {
  const data = isRecord(result.data) ? result.data : {};
  if (typeof data.output !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(data.output);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function repositoryContext(result: RunnerResponse): Projection {
  const data = isRecord(result.data) ? result.data : {};
  return pick(data.repositoryContext, ['fullName', 'githubRepositoryId']);
}

const ENTRY_KEYS = ['name', 'path', 'type', 'size'] as const;
const INFO_KEYS = ['id', 'fullName', 'defaultBranch', 'visibility', 'private', 'archived', 'disabled', 'fork', 'language', 'sizeKb', 'pushedAt', 'revision', 'headSha'] as const;
const FILE_KEYS = ['path', 'commitSha', 'exists', 'type', 'size', 'contentStatus', 'offset', 'content', 'nextCursor', 'target', 'maxBytes', 'entriesTotal', 'entriesTruncated'] as const;

/** Direct children of `directory` from a recursive listing, with the name the page shows. */
function directChildren(entries: unknown, directory: string): Projection[] {
  if (!Array.isArray(entries)) return [];
  const prefix = directory === '' ? '' : `${directory}/`;
  return entries
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.path === 'string' && entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes('/'))
    .map((entry) => ({ ...pick(entry, ENTRY_KEYS), name: (entry.path as string).slice(prefix.length) }));
}

const ERROR_STATUS: Record<string, number> = {
  INVALID_INPUT: 400, FORBIDDEN: 403, REPOSITORY_OPERATION_NOT_AUTHORIZED: 403, GITHUB_PERMISSION_MISSING: 403, AUTHENTICATION_FAILED: 403,
  NOT_FOUND: 404, CONFLICT: 409, STALE_HEAD: 409, LIMIT_EXCEEDED: 413, GITHUB_RATE_LIMITED: 429, NOT_SUPPORTED: 501, UNAVAILABLE: 503
};
const ERROR_MESSAGE: Record<string, string> = {
  INVALID_INPUT: 'The request was not accepted.',
  FORBIDDEN: 'This content cannot be shown.',
  REPOSITORY_OPERATION_NOT_AUTHORIZED: 'Your GitHub grant does not cover this repository.',
  GITHUB_PERMISSION_MISSING: 'The GitHub App installation does not grant read access to this repository.',
  AUTHENTICATION_FAILED: 'GitHub refused the credential. Reconnect GitHub and try again.',
  NOT_FOUND: 'GitHub did not find that repository, commit, or path.',
  STALE_HEAD: 'The file changed since this page was read. Open it again.',
  LIMIT_EXCEEDED: 'The response is too large to show. Narrow the directory or path.',
  GITHUB_RATE_LIMITED: 'GitHub is rate limiting reads. Wait and try again.',
  NOT_SUPPORTED: 'Repository reads are not available on this instance.',
  UNAVAILABLE: 'Repository reads are temporarily unavailable. Try again.'
};

/**
 * A failed read as the browser sees it: a fixed message per code, never raw runner or GitHub text. A moved
 * repository keeps only its new full name, and a rate limit its wait, so the page can act on them.
 */
function sendFailure(response: Response, result: RunnerResponse): void {
  const code = result.error?.code ?? 'UNAVAILABLE';
  const text = result.error?.message ?? '';
  const reason = code === 'CONFLICT' && text.startsWith('REPOSITORY_MOVED:') ? 'repository_moved'
    : code === 'CONFLICT' && text.startsWith('REPOSITORY_ID_CHANGED:') ? 'repository_id_changed' : undefined;
  const moved = reason === 'repository_moved' && typeof result.error?.repository === 'string'
    && GitHubRepositoryReferenceSchema.safeParse(result.error.repository).success ? { repository: result.error.repository } : {};
  const retryAfterMs = (result.error as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  const message = reason === 'repository_moved' ? 'The repository was renamed or transferred. Open it by its current name.'
    : reason === 'repository_id_changed' ? 'This name now points at a different repository. Start again.'
      : ERROR_MESSAGE[code] ?? 'The repository read failed.';
  const wait = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : undefined;
  if (wait !== undefined) response.setHeader('Retry-After', String(Math.ceil(wait / 1_000)));
  response.status(ERROR_STATUS[code] ?? 502).json({
    error: (reason ?? code).toLowerCase(),
    message,
    retryable: result.error?.retryable === true,
    ...moved,
    ...(wait !== undefined ? { retryAfterMs: wait } : {})
  });
}

/**
 * The Dashboard repository explorer: read-only views of a repository the signed-in principal can read,
 * served by the same runner repository-context reads as `github_read` with `repository` (no workspace,
 * clone, or executor). The session decides the principal; the runner re-checks its GitHub grant on every
 * call. Every route is a GET that the BFF turns into one fixed `github_read` action, so the browser never
 * chooses an action, and each answer is an allowlisted projection of the read.
 */
export function registerRepositoryExplorerRoutes(
  router: Router,
  runner: DashboardRunnerClient,
  principal: (request: DashboardRequest, response: Response) => RunnerPrincipalSelector | undefined
): void {
  const base = '/api/v1/repository-explorer';
  const read = (build: (request: DashboardRequest) => Record<string, unknown>, project: (output: Record<string, unknown>, request: DashboardRequest) => Projection) =>
    async (request: DashboardRequest, response: Response, next: NextFunction): Promise<void> => {
      try {
        const selected = principal(request, response);
        if (!selected) return;
        const input = TOOL_SCHEMA_BY_NAME.github_read.parse(build(request)) as Record<string, unknown>;
        const result = await runner.call('github_read', input, selected);
        if (!result.ok) { sendFailure(response, result); return; }
        const output = helperOutput(result);
        if (!output) { sendFailure(response, { ...result, ok: false, error: { code: 'UNAVAILABLE', message: '', retryable: true } }); return; }
        response.json({ data: { repository: repositoryContext(result), ...project(output, request) } });
      } catch (error) { next(error); }
    };

  router.get(`${base}/info`, read((request) => {
    const query = revisionQuery.parse(request.query);
    return { repository: query.repository, action: 'repository_info', ...(query.sha ? { sha: query.sha } : {}) };
  }, (output) => ({ info: pick(output, INFO_KEYS) })));

  // The repository root has no file_read path, so it is the top level of one bounded recursive listing;
  // any other directory is listed exactly, one level, by file_read.
  router.get(`${base}/tree`, read((request) => {
    const query = treeQuery.parse(request.query);
    const path = query.path ?? '';
    return path === ''
      ? { repository: query.repository, action: 'tree_list', sha: query.sha, maxEntries: EXPLORER_TREE_MAX_ENTRIES }
      : { repository: query.repository, action: 'file_read', sha: query.sha, path };
  }, (output, request) => {
    const path = treeQuery.parse(request.query).path ?? '';
    if (output.exists === false) return { tree: { path, commitSha: output.commitSha, exists: false, entries: [], truncated: false } };
    if (path === '') {
      return { tree: { path, commitSha: output.commitSha, exists: true, entries: directChildren(output.entries, ''), truncated: output.truncated === true } };
    }
    if (output.type !== 'dir') return { tree: { path, commitSha: output.commitSha, exists: true, notDirectory: true, entries: [], truncated: false } };
    const entries = Array.isArray(output.entries) ? output.entries.map((entry) => pick(entry, ENTRY_KEYS)) : [];
    return { tree: { path, commitSha: output.commitSha, exists: true, entries, truncated: output.entriesTruncated === true } };
  }));

  router.get(`${base}/file`, read((request) => {
    const query = fileQuery.parse(request.query);
    return { repository: query.repository, action: 'file_read', sha: query.sha, path: query.path, ...(query.cursor ? { cursor: query.cursor } : {}) };
  }, (output) => ({ file: { ...pick(output, FILE_KEYS), ...(output.type === 'dir' ? { entries: Array.isArray(output.entries) ? output.entries.map((entry) => pick(entry, ENTRY_KEYS)) : [] } : {}) } })));

  router.get(`${base}/search`, read((request) => {
    const query = searchQuery.parse(request.query);
    return { repository: query.repository, action: 'code_search', query: query.query, limit: EXPLORER_SEARCH_PAGE_SIZE, ...(query.cursor ? { cursor: query.cursor } : {}) };
  }, (output) => ({
    search: {
      ...pick(output, ['searchedRef', 'totalCount', 'startIndex', 'resultsReturned', 'nextCursor', 'truncated', 'truncation']),
      items: Array.isArray(output.items) ? output.items.map((item) => ({
        ...pick(item, ['path', 'name', 'fragmentsTruncated']),
        fragments: isRecord(item) && Array.isArray(item.fragments) ? item.fragments.filter((fragment) => typeof fragment === 'string') : []
      })) : []
    }
  })));
}
