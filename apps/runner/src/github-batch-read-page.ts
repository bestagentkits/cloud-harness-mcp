import { z } from 'zod';
import { HarnessError } from '@cloud-harness/contracts';
import { classifyGitHubFailure } from './github-error-classifier.js';
import {
  GITHUB_READ_DOWNLOAD_CAP_MARKER,
  parseGitHubReadHelperOutput,
  parseTreeListHelperOutput,
  shapeFileReadPage,
  shapeTreeListPage
} from './github-pull-request-diff-and-file-pages.js';

/**
 * Turns the gh helper's output for github_read batch_read into one bounded response.
 *
 * The helper resolves the requested revision to one commit and runs every item against that commit in the
 * same container, so the items agree with each other. Each item is shaped exactly as its single action would
 * be, within what is left of the response budget divided by the items still to shape: a file cut to its share
 * carries the same `nextCursor` a
 * file_read at `commitSha` continues. One item's failure is that item's `error`; only a failure to resolve the
 * revision or the repository identity fails the batch.
 */

/** One validated batch item, as the contract accepts it. */
export type BatchReadItem =
  | { action: 'file_read'; path: string }
  | { action: 'tree_list'; path?: string; maxEntries: number };

const commitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const BatchReadHelperOutputSchema = z.object({
  repository: z.object({ id: z.number().int().positive(), headSha: commitSha }).passthrough(),
  commitSha,
  items: z.array(z.discriminatedUnion('status', [
    z.object({ status: z.literal('ok'), output: z.unknown() }),
    z.object({ status: z.literal('error'), exitCode: z.number().int(), stderr: z.string(), stdout: z.string() }),
    z.object({ status: z.literal('skipped'), reason: z.enum(['download_cap', 'time']) })
  ]))
});
export type BatchReadHelperOutput = z.infer<typeof BatchReadHelperOutputSchema>;

/** Validates the gh helper's JSON for batch_read before any of it is trusted. */
export function parseBatchReadHelperOutput(stdout: string, itemCount: number): BatchReadHelperOutput {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    value = undefined;
  }
  const parsed = BatchReadHelperOutputSchema.safeParse(value);
  if (!parsed.success || parsed.data.items.length !== itemCount || parsed.data.commitSha !== parsed.data.repository.headSha) {
    throw new HarnessError('UNAVAILABLE', 'GitHub batch_read returned an unexpected response', 502, true);
  }
  return parsed.data;
}

type ItemError = { code: string; message: string; retryable: boolean; retryAfterMs?: number };
type ItemEntry = { index: number; action: BatchReadItem['action']; path: string | null } & ({ ok: true; result: unknown } | { ok: false; error: ItemError });

const byteLength = (text: string) => Buffer.byteLength(text);
const capLine = new RegExp(`^${GITHUB_READ_DOWNLOAD_CAP_MARKER}: `, 'm');

function helperItemError(item: BatchReadItem, entry: { exitCode: number; stderr: string; stdout: string }): ItemError {
  if (entry.exitCode === 3 && capLine.test(entry.stderr)) {
    return { code: 'LIMIT_EXCEEDED', message: `${item.action} exceeded the batch download cap; read it on its own`, retryable: false };
  }
  // timeout's exit status: the item ran past the batch's item deadline and was stopped.
  if (entry.exitCode === 124) {
    return { code: 'LIMIT_EXCEEDED', message: ` ran out of the batch's time and was stopped; read it on its own`, retryable: false };
  }
  const classified = classifyGitHubFailure(entry.stderr, entry.stdout, item.action);
  return {
    code: classified.code, message: classified.message, retryable: classified.retryable,
    ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {})
  };
}

function shapeItem(input: {
  item: BatchReadItem;
  scope: string;
  commit: string;
  output: unknown;
  budgetBytes: number;
  credentials: readonly string[];
  repositoryId?: number;
}): unknown {
  const { item, scope, commit, output, budgetBytes, credentials, repositoryId } = input;
  const text = JSON.stringify(output);
  const read = item.action === 'file_read' ? parseGitHubReadHelperOutput('file_read', text) : parseTreeListHelperOutput(text);
  const page = item.action === 'file_read'
    ? shapeFileReadPage({
      scope, path: item.path, revision: commit, cursor: undefined, output: read as ReturnType<typeof parseGitHubReadHelperOutput>,
      budgetBytes, credentials, ...(repositoryId !== undefined ? { repositoryId } : {})
    })
    : shapeTreeListPage({ path: item.path ?? '', revision: commit, limit: item.maxEntries, output: read as ReturnType<typeof parseTreeListHelperOutput>, budgetBytes });
  return JSON.parse(page) as unknown;
}

/** The batch_read response within `budgetBytes`; each item gets at least an equal share of it. */
export function shapeBatchReadPage(input: {
  scope: string;
  /** The revision the caller asked for, or undefined for the default branch. */
  revision: string | undefined;
  items: readonly BatchReadItem[];
  output: BatchReadHelperOutput;
  budgetBytes: number;
  credentials: readonly string[];
  /** GitHub's numeric repository ID when the read names its repository directly; file cursors carry it. */
  repositoryId?: number;
}): string {
  const { scope, revision, items, output, budgetBytes, credentials, repositoryId } = input;
  if (repositoryId !== undefined && output.repository.id !== repositoryId) {
    throw new HarnessError('CONFLICT', `REPOSITORY_ID_CHANGED: the batch read repository id ${output.repository.id}, not ${repositoryId}; read it again`, 409, false, { reason: 'REPOSITORY_ID_CHANGED' });
  }
  const commit = output.commitSha;
  const head = { revision: revision ?? null, commitSha: commit, repository: output.repository };
  const render = (entries: ItemEntry[]) => JSON.stringify({ ...head, items: entries });
  // Each item may use what is left divided by the items still to shape, so a small item leaves its unused bytes to
  // the next ones, and every item gets at least an equal share. Commas between items count too.
  let remaining = budgetBytes - byteLength(render([])) - (items.length - 1);
  const tooMany = () => new HarnessError('LIMIT_EXCEEDED', `${items.length} batch items do not fit the ${budgetBytes}-byte response limit; read fewer at once`);
  if (remaining < items.length) throw tooMany();

  const entries: ItemEntry[] = [];
  for (const [index, item] of items.entries()) {
    const share = Math.floor(remaining / (items.length - index));
    const at = { index, action: item.action, path: item.path ?? null };
    const fail = (error: ItemError): ItemEntry => {
      // An error is cut to the share: the message is shortened until the entry fits.
      let message = error.message;
      for (;;) {
        const entry: ItemEntry = { ...at, ok: false, error: { ...error, message } };
        if (byteLength(JSON.stringify(entry)) <= share) return entry;
        if (message === '') throw tooMany();
        message = message.slice(0, Math.floor(message.length / 2));
      }
    };
    const shaped = ((): ItemEntry => {
      const helperEntry = output.items[index]!;
      if (helperEntry.status === 'skipped') {
        const message = helperEntry.reason === 'time'
          ? 'not read: the batch ran out of time before this item; read it on its own'
          : 'not read: earlier items used the batch download cap; read it on its own';
        return fail({ code: 'LIMIT_EXCEEDED', message, retryable: false });
      }
      if (helperEntry.status === 'error') return fail(helperItemError(item, helperEntry));
      // Every item must have read the pinned commit; anything else would mix revisions in one answer, so it fails the batch.
      const itemCommit = (helperEntry.output as { commitSha?: unknown } | null)?.commitSha;
      if (itemCommit !== commit) {
        throw new HarnessError('UNAVAILABLE', `GitHub batch_read item ${index} did not read the pinned commit ${commit}`, 502, true);
      }
      const overhead = byteLength(JSON.stringify({ ...at, ok: true, result: null })) - 'null'.length;
      try {
        const result = shapeItem({
          item, scope, commit, output: helperEntry.output, budgetBytes: share - overhead, credentials,
          ...(repositoryId !== undefined ? { repositoryId } : {})
        });
        return { ...at, ok: true, result };
      } catch (error) {
        if (!(error instanceof HarnessError)) throw error;
        return fail({ code: error.code, message: error.message, retryable: error.retryable });
      }
    })();
    entries.push(shaped);
    remaining -= byteLength(JSON.stringify(shaped));
  }
  const page = render(entries);
  if (byteLength(page) > budgetBytes) throw new HarnessError('LIMIT_EXCEEDED', `the batch does not fit the ${budgetBytes}-byte response limit; read fewer items at once`);
  return page;
}
