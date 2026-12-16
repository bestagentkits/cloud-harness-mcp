import { createHash } from 'node:crypto';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { defineTool, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, bool, int, obj, opt, str, union, unsafe, type Schema } from '@earendil-works/pi-schema';
import {
  type DurableOutputRecord,
  type DurableRedactor,
  type ProxyOperation,
  type ToolResultRecord
} from './protocol.js';

// The same parameter schemas the default runtime offers, built with pi-schema, which the engine
// types and validates tools with; a test keeps the two in step.
const PATH = str({ minLength: 1, maxLength: 1_024, description: 'Workspace-relative path' });
const SHA256 = opt(str({ minLength: 64, maxLength: 64 }));
/** A string constant, typed as the default runtime's TypeBox literal is (`lit()` leaves out `type`). */
const literal = <const V extends string>(value: V): Schema<V> => unsafe<V>({ type: 'string', const: value });
/** Read-only GitHub actions an agent may ask for; the runner re-validates each one against its own list. */
export const GITHUB_READ_ACTIONS = [
  'pr_list', 'pr_view', 'pr_review_threads', 'pr_reviews', 'issue_list', 'issue_view', 'commit_list', 'compare', 'release_list', 'tag_list',
  'ref_get', 'commit_status_get', 'check_runs_list', 'workflow_runs_list', 'workflow_run_view', 'pr_diff', 'file_read', 'tree_list', 'repository_info', 'code_search', 'batch_read'
] as const;
/** batch_read item actions and item limit; a test keeps them equal to the contract's. */
export const GITHUB_BATCH_READ_ITEM_ACTIONS = ['file_read', 'tree_list'] as const;
export const GITHUB_BATCH_READ_MAX_ITEMS = 20;
export const PROXY_PARAMETERS: Record<ProxyOperation, Schema> = {
  files_list: obj({
    path: opt(PATH),
    cursor: opt(str({ maxLength: 256 })),
    limit: opt(int({ minimum: 1, maximum: 500 }))
  }),
  files_read: obj({
    path: PATH,
    offset: opt(int({ minimum: 0 })),
    limit: opt(int({ minimum: 1, maximum: 262_144 }))
  }),
  files_write: obj({
    path: PATH,
    content: str({ maxLength: 1_048_576 }),
    expectedSha256: SHA256
  }),
  files_apply_patch: obj({
    path: PATH,
    oldText: str({ maxLength: 262_144 }),
    newText: str({ maxLength: 262_144 }),
    expectedSha256: SHA256
  }),
  files_delete: obj({
    path: PATH,
    recursive: opt(bool()),
    expectedSha256: SHA256
  }),
  files_move: obj({
    source: PATH,
    destination: PATH,
    overwrite: opt(bool())
  }),
  files_mkdir: obj({
    path: PATH,
    recursive: opt(bool())
  }),
  grep_search: obj({
    pattern: str({ minLength: 1, maxLength: 4_096 }),
    path: opt(PATH),
    glob: opt(str({ maxLength: 512 })),
    maxResults: opt(int({ minimum: 1, maximum: 500 }))
  }),
  symbols_search: obj({
    query: str({ minLength: 1, maxLength: 256 }),
    path: opt(PATH),
    language: opt(str({ maxLength: 40 })),
    maxResults: opt(int({ minimum: 1, maximum: 500 }))
  }),
  symbols_references: obj({
    symbol: str({ minLength: 1, maxLength: 256 }),
    path: opt(PATH),
    glob: opt(str({ maxLength: 512 })),
    maxResults: opt(int({ minimum: 1, maximum: 500 }))
  }),
  // The runner brokers these: every command is gated by policy before it reaches the executor.
  exec_run: obj({
    command: opt(str({ minLength: 1, maxLength: 4_096, description: 'Space-separated build or test command of plain tokens. Provide exactly one of command, argv or recipe.' })),
    argv: opt(arr(str({ minLength: 1, maxLength: 512 }), {
      minItems: 1, maxItems: 64,
      description: 'Program and arguments run with no shell; each element is one literal argument, so use it for arguments with spaces or quotes. Provide exactly one of command, argv or recipe.'
    })),
    // A string limited to the recipe names, in the shape the default runtime offers it.
    recipe: opt(unsafe<'test' | 'lint' | 'typecheck' | 'build'>({
      type: 'string',
      enum: ['test', 'lint', 'typecheck', 'build'],
      description: 'Run the project recipe of this name (npm run <name> or make <name>, detected from the repository root). It runs without approval only when the owner approved it for the current manifest. Provide exactly one of command, argv or recipe; omit cwd.'
    })),
    // Names matched by pattern, which pi-schema's map() cannot express.
    env: opt(unsafe<Record<string, string>>({
      type: 'object',
      patternProperties: { '^[A-Z][A-Z0-9_]{0,63}$': { type: 'string', maxLength: 1_024 } },
      maxProperties: 16,
      description: 'Environment variables for the command, from NODE_ENV, CI, FORCE_COLOR, GOFLAGS, PYTEST_ADDOPTS and VITEST_* only; policy may narrow this list.'
    })),
    cwd: opt(PATH),
    timeoutMs: opt(int({ minimum: 100, maximum: 300_000 })),
    maxOutputBytes: opt(int({ minimum: 1_024, maximum: 1_048_576 }))
  }),
  git_status: obj({}),
  git_diff: obj({
    staged: opt(bool()),
    path: opt(PATH),
    cursor: opt(str({ maxLength: 256 })),
    limit: opt(int({ minimum: 1, maximum: 500_000 }))
  }),
  // At most 50 files, so every path fits one policy decision.
  files_write_batch: obj({
    files: arr(obj({
      path: PATH,
      content: str({ maxLength: 1_048_576 }),
      expectedSha256: SHA256
    }), { minItems: 1, maxItems: 50 }),
    createParents: opt(bool())
  }),
  git_log: obj({
    limit: opt(int({ minimum: 1, maximum: 500 })),
    cursor: opt(str({ maxLength: 256 }))
  }),
  github_read: obj({
    action: union(GITHUB_READ_ACTIONS.map((action) => literal(action))),
    prNumber: opt(int({ minimum: 1 })),
    issueNumber: opt(int({ minimum: 1 })),
    sha: opt(str({ minLength: 1, maxLength: 255 })),
    ref: opt(str({ minLength: 1, maxLength: 255 })),
    base: opt(str({ minLength: 1, maxLength: 255 })),
    head: opt(str({ minLength: 1, maxLength: 255 })),
    path: opt(PATH),
    state: opt(union([literal('open'), literal('closed'), literal('all')])),
    checkName: opt(str({ minLength: 1, maxLength: 255 })),
    runId: opt(int({ minimum: 1 })),
    limit: opt(int({ minimum: 1, maximum: 100 })),
    maxEntries: opt(int({ minimum: 1, maximum: 10_000 })),
    query: opt(str({ minLength: 1, maxLength: 200 })),
    items: opt(arr(obj({
      action: union(GITHUB_BATCH_READ_ITEM_ACTIONS.map((action) => literal(action))),
      path: opt(PATH),
      maxEntries: opt(int({ minimum: 1, maximum: 10_000 }))
    }), { minItems: 1, maxItems: GITHUB_BATCH_READ_MAX_ITEMS })),
    cursor: opt(str({ maxLength: 256 }))
  }),
  // Runner-side mission operations: the runner forces the child's parent, profile and runtime, and the
  // owner's policy decides each call.
  mission_spawn: obj({
    prompt: str({ minLength: 1, maxLength: 131_072, description: 'Task for the child agent' }),
    proxyOperations: arr(str({ minLength: 1, maxLength: 64 }), {
      minItems: 1, maxItems: 32, description: 'Tools for the child: a subset of your own tools'
    }),
    ttlSeconds: int({ minimum: 30, maximum: 86_400, description: 'At most your own TTL' }),
    maxOutputBytes: int({ minimum: 1_024, maximum: 10_485_760, description: 'At most your own output byte cap' }),
    maxInputTokens: int({ minimum: 1, maximum: 2_000_000, description: 'At most your own input token cap' }),
    maxOutputTokens: int({ minimum: 1, maximum: 2_000_000, description: 'At most your own output token cap' }),
    maxCostMicros: int({ minimum: 0, maximum: 1_000_000_000, description: 'At most your own cost cap; reserved from the mission pool' }),
    isolation: opt(union([literal('shared'), literal('worktree')], {
      description: 'worktree gives the child its own linked worktree and branch; shared (default) works in your checkout'
    })),
    preset: opt(union(['research', 'safe-coding', 'ship-pr', 'full-autonomy'].map((preset) => literal(preset)), {
      description: 'Capability preset at or below your own; omitted inherits yours'
    }))
  }),
  mission_status: obj({
    agentId: opt(str({ minLength: 1, maxLength: 128, description: 'A member of your mission; omitted lists every member' }))
  })
};

/**
 * What each tool does and where its bounds are, so the model picks the right one. Brokered tools
 * say so: the runner decides every call against the owner's policy and may refuse it.
 */
export const PROXY_DESCRIPTIONS: Record<ProxyOperation, string> = {
  files_list: 'List entries under a workspace-relative directory (default: the repository root). Paged: pass the returned cursor for the next page, up to 500 entries per page.',
  files_read: 'Read a UTF-8 text file by workspace-relative path. Use offset and limit (bytes, up to 256 KiB) to page through a large file.',
  files_write: 'Create or replace a whole file with the given content (up to 1 MiB). Pass expectedSha256 of the current content to refuse the write if the file changed since you read it.',
  files_apply_patch: 'Replace one exact occurrence of oldText with newText in a file. Prefer this to files_write for small edits; it fails if oldText is missing or ambiguous.',
  files_delete: 'Delete a file, or a directory with recursive=true. Pass expectedSha256 to refuse deleting a file whose content changed.',
  files_move: 'Move or rename a file or directory inside the workspace. Fails if the destination exists unless overwrite=true.',
  files_mkdir: 'Create a directory, with missing parents when recursive=true.',
  grep_search: 'Search file contents with a regular expression, optionally limited to a path and glob. Returns up to maxResults (500) matching lines with their paths.',
  symbols_search: 'Find symbol definitions (functions, classes, types) whose name matches the query, optionally limited to a path or language.',
  symbols_references: 'Find references to a symbol name across the workspace, optionally limited to a path and glob.',
  exec_run: 'Brokered: run one build, test or lint command given as plain space-separated tokens (no pipes, redirects, quotes or variables). The owner\'s policy decides each command; no network is available.',
  git_status: 'Brokered: show the working tree status (changed, staged and untracked files) of the repository.',
  git_diff: 'Brokered: show the unified diff of the working tree, or of the index with staged=true, optionally for one path. Paged with cursor and limit.',
  files_write_batch: 'Brokered: write up to 50 files in one all-or-nothing call, creating missing parent directories. Each file may carry expectedSha256; one mismatch refuses the whole batch.',
  git_log: 'Brokered: list recent commits (sha, author, date, subject) of the checked-out branch, newest first, up to 500 per page.',
  github_read: 'Brokered: read the repository on GitHub without changing it: pull requests and their diffs, reviews and review threads, issues, commits, comparisons, files at a revision, refs, tags, releases, commit statuses, check runs and Actions workflow runs. Pick one action and pass only the fields it needs.',
  mission_spawn: 'Brokered: spawn a child agent in your own mission. Its tools must be a subset of yours, its budget and TTL at most yours, its preset yours or narrower; its caps are reserved from the mission pool. Spawn depth is bounded. Returns the child agentId; follow it with mission_status. Only the owner verifies the mission.',
  mission_status: 'Brokered: show your mission (pool reserved, settled and remaining, active children, deadline) and the status, budget and terminal reason code of its members, or of one member by agentId. Only agents of your own mission are visible.'
};

type ToolRecord = Extract<DurableOutputRecord, { type: 'tool_request' | 'tool_cancel' }>;
type DurableToolResult = ToolExecutionResult;

interface PendingToolCall {
  output(text: string): void;
  resolve(result: DurableToolResult): void;
  reject(error: Error): void;
}

export class ToolResultLimitError extends Error {}

export function boundedToolCallId(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) return value;
  return `call_${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
}

/**
 * The run's request id for one durable tool task. The task id is assigned when the call is admitted
 * and survives a resume, so a call that reruns asks the runner under the same id.
 */
export function durableToolRequestId(taskId: number): string {
  return `durable-task-${taskId}`;
}

function toJsonValue(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * Forwards every proxy tool call to the runner as a `tool_request` and resolves it from the
 * matching `tool_result`. Every operation is registered replay-safe: a call interrupted by a crash
 * reruns on resume under its original request id, and the runner's effect ledger, keyed by that id
 * across the lineage, returns the stored result or settles a mutation whose outcome was lost from
 * workspace state, never applying it twice. Registered replay-unsafe, the engine would instead
 * hand the model a bare interruption, and a model that issues the call again does so under a new
 * request id the ledger cannot recognise as a repeat.
 */
export class DurableToolBroker {
  readonly #emit: (record: ToolRecord) => void;
  readonly #redactor: DurableRedactor;
  readonly #maxResultBytes: number;
  readonly #pending = new Map<string, PendingToolCall>();
  readonly #cancelled = new Set<string>();

  constructor(emit: (record: ToolRecord) => void, redactor: DurableRedactor, maxResultBytes: number) {
    this.#emit = emit;
    this.#redactor = redactor;
    this.#maxResultBytes = maxResultBytes;
  }

  createTools(operations: readonly ProxyOperation[]): ToolRegistration[] {
    return operations.map((operation) => defineTool({
      name: operation,
      description: PROXY_DESCRIPTIONS[operation],
      parameters: PROXY_PARAMETERS[operation],
      replay: 'safe',
      execute: (args, api, context) => this.#execute(operation, args, api.taskId, api.callId, (text) => api.output(text), context)
    }) as ToolRegistration);
  }

  acceptResult(record: ToolResultRecord): void {
    const pending = this.#pending.get(record.requestId);
    if (!pending) {
      if (this.#cancelled.delete(record.requestId)) return;
      throw new Error('tool result references an unknown request');
    }
    if (Buffer.byteLength(JSON.stringify(record), 'utf8') > this.#maxResultBytes) {
      this.#settleError(record.requestId, new ToolResultLimitError('tool result exceeds job byte limit'));
      throw new ToolResultLimitError('tool result exceeds job byte limit');
    }
    const text = record.content.map((item) => item.text).join('\n');
    if (!record.final) {
      if (record.isError) this.#settleError(record.requestId, new Error(this.#redactor.text(text)));
      else pending.output(text);
      return;
    }
    this.#pending.delete(record.requestId);
    const content = record.content.map((item) => ({ type: 'text' as const, text: record.isError ? this.#redactor.text(item.text) : item.text }));
    const details = toJsonValue(record.details);
    pending.resolve({ output: content, isError: record.isError, ...(details === undefined ? {} : { details }) });
  }

  acceptCancel(requestId: string, reason?: string): void {
    this.#settleError(requestId, new Error(this.#redactor.text(reason ?? 'tool request cancelled', 1_024)));
  }

  cancelAll(reason: string): void {
    for (const requestId of [...this.#pending.keys()]) {
      this.#emit({ type: 'tool_cancel', requestId, reason: this.#redactor.text(reason, 1_024) });
      this.#settleError(requestId, new Error(reason));
    }
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  #execute(
    operation: ProxyOperation,
    args: unknown,
    taskId: number,
    callId: string,
    output: (text: string) => void,
    context: Context
  ): Promise<DurableToolResult> {
    const requestId = durableToolRequestId(taskId);
    const { promise, resolve, reject } = Promise.withResolvers<DurableToolResult>();
    const signal = context.abortSignal;
    if (signal?.aborted) {
      reject(new Error('tool call aborted'));
      return promise;
    }
    if (this.#pending.has(requestId)) {
      reject(new Error('tool request is already in flight'));
      return promise;
    }
    const abort = () => {
      if (!this.#pending.has(requestId)) return;
      this.#pending.delete(requestId);
      this.#rememberCancelled(requestId);
      try {
        this.#emit({ type: 'tool_cancel', requestId, reason: 'agent tool call aborted' });
      } finally {
        reject(new Error('tool call aborted'));
      }
    };
    const removeAbortListener = () => signal?.removeEventListener('abort', abort);
    this.#pending.set(requestId, {
      output,
      resolve: (result) => { removeAbortListener(); resolve(result); },
      reject: (error) => { removeAbortListener(); reject(error); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      this.#emit({ type: 'tool_request', requestId, toolCallId: boundedToolCallId(callId), operation, input: args });
    } catch (error) {
      this.#pending.delete(requestId);
      removeAbortListener();
      reject(error instanceof Error ? error : new Error('tool request could not be sent'));
    }
    return promise;
  }

  #settleError(requestId: string, error: Error): void {
    const pending = this.#pending.get(requestId);
    if (!pending) {
      if (this.#cancelled.delete(requestId)) return;
      throw new Error('tool cancellation references an unknown request');
    }
    this.#pending.delete(requestId);
    this.#rememberCancelled(requestId);
    pending.reject(error);
  }

  #rememberCancelled(requestId: string): void {
    this.#cancelled.add(requestId);
    if (this.#cancelled.size <= 256) return;
    const oldest = this.#cancelled.values().next().value as string | undefined;
    if (oldest) this.#cancelled.delete(oldest);
  }
}
