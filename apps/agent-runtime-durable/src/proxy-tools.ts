import { createHash } from 'node:crypto';
import type { Context, JsonValue } from '@earendil-works/chord';
import { Type, type TSchema } from '@earendil-works/pi-ai';
import { defineTool, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable';
import {
  type DurableOutputRecord,
  type DurableRedactor,
  type ProxyOperation,
  type ToolResultRecord
} from './protocol.js';

// The same parameter schemas the default runtime offers; a test keeps the two in step.
const PATH = Type.String({ minLength: 1, maxLength: 1_024, description: 'Workspace-relative path' });
const SHA256 = Type.Optional(Type.String({ minLength: 64, maxLength: 64 }));
/** Read-only GitHub actions an agent may ask for; the runner re-validates each one against its own list. */
export const GITHUB_READ_ACTIONS = [
  'pr_list', 'pr_view', 'pr_review_threads', 'pr_reviews', 'issue_list', 'issue_view', 'commit_list', 'compare', 'release_list', 'tag_list',
  'ref_get', 'commit_status_get', 'check_runs_list', 'workflow_runs_list', 'workflow_run_view', 'pr_diff', 'file_read'
] as const;
export const PROXY_PARAMETERS: Record<ProxyOperation, TSchema> = {
  files_list: Type.Object({
    path: Type.Optional(PATH),
    cursor: Type.Optional(Type.String({ maxLength: 256 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 }))
  }, { additionalProperties: false }),
  files_read: Type.Object({
    path: PATH,
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 262_144 }))
  }, { additionalProperties: false }),
  files_write: Type.Object({
    path: PATH,
    content: Type.String({ maxLength: 1_048_576 }),
    expectedSha256: SHA256
  }, { additionalProperties: false }),
  files_apply_patch: Type.Object({
    path: PATH,
    oldText: Type.String({ maxLength: 262_144 }),
    newText: Type.String({ maxLength: 262_144 }),
    expectedSha256: SHA256
  }, { additionalProperties: false }),
  files_delete: Type.Object({
    path: PATH,
    recursive: Type.Optional(Type.Boolean()),
    expectedSha256: SHA256
  }, { additionalProperties: false }),
  files_move: Type.Object({
    source: PATH,
    destination: PATH,
    overwrite: Type.Optional(Type.Boolean())
  }, { additionalProperties: false }),
  files_mkdir: Type.Object({
    path: PATH,
    recursive: Type.Optional(Type.Boolean())
  }, { additionalProperties: false }),
  grep_search: Type.Object({
    pattern: Type.String({ minLength: 1, maxLength: 4_096 }),
    path: Type.Optional(PATH),
    glob: Type.Optional(Type.String({ maxLength: 512 })),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 }))
  }, { additionalProperties: false }),
  symbols_search: Type.Object({
    query: Type.String({ minLength: 1, maxLength: 256 }),
    path: Type.Optional(PATH),
    language: Type.Optional(Type.String({ maxLength: 40 })),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 }))
  }, { additionalProperties: false }),
  symbols_references: Type.Object({
    symbol: Type.String({ minLength: 1, maxLength: 256 }),
    path: Type.Optional(PATH),
    glob: Type.Optional(Type.String({ maxLength: 512 })),
    maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 }))
  }, { additionalProperties: false }),
  // The runner brokers these: every command is gated by policy before it reaches the executor.
  exec_run: Type.Object({
    command: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096, description: 'Space-separated build or test command of plain tokens. Provide exactly one of command, argv or recipe.' })),
    argv: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
      minItems: 1, maxItems: 64,
      description: 'Program and arguments run with no shell; each element is one literal argument, so use it for arguments with spaces or quotes. Provide exactly one of command, argv or recipe.'
    })),
    recipe: Type.Optional(Type.String({
      enum: ['test', 'lint', 'typecheck', 'build'],
      description: 'Run the project recipe of this name (npm run <name> or make <name>, detected from the repository root). It runs without approval only when the owner approved it for the current manifest. Provide exactly one of command, argv or recipe; omit cwd.'
    })),
    env: Type.Optional(Type.Record(Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,63}$' }), Type.String({ maxLength: 1_024 }), {
      maxProperties: 16,
      description: 'Environment variables for the command, from NODE_ENV, CI, FORCE_COLOR, GOFLAGS, PYTEST_ADDOPTS and VITEST_* only; policy may narrow this list.'
    })),
    cwd: Type.Optional(PATH),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 300_000 })),
    maxOutputBytes: Type.Optional(Type.Integer({ minimum: 1_024, maximum: 1_048_576 }))
  }, { additionalProperties: false }),
  git_status: Type.Object({}, { additionalProperties: false }),
  git_diff: Type.Object({
    staged: Type.Optional(Type.Boolean()),
    path: Type.Optional(PATH),
    cursor: Type.Optional(Type.String({ maxLength: 256 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500_000 }))
  }, { additionalProperties: false }),
  // At most 50 files, so every path fits one policy decision.
  files_write_batch: Type.Object({
    files: Type.Array(Type.Object({
      path: PATH,
      content: Type.String({ maxLength: 1_048_576 }),
      expectedSha256: SHA256
    }, { additionalProperties: false }), { minItems: 1, maxItems: 50 }),
    createParents: Type.Optional(Type.Boolean())
  }, { additionalProperties: false }),
  git_log: Type.Object({
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
    cursor: Type.Optional(Type.String({ maxLength: 256 }))
  }, { additionalProperties: false }),
  github_read: Type.Object({
    action: Type.Union(GITHUB_READ_ACTIONS.map((action) => Type.Literal(action))),
    prNumber: Type.Optional(Type.Integer({ minimum: 1 })),
    issueNumber: Type.Optional(Type.Integer({ minimum: 1 })),
    sha: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    base: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    head: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    path: Type.Optional(PATH),
    state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed'), Type.Literal('all')])),
    checkName: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    runId: Type.Optional(Type.Integer({ minimum: 1 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    cursor: Type.Optional(Type.String({ maxLength: 256 }))
  }, { additionalProperties: false }),
  // Runner-side mission operations: the runner forces the child's parent, profile and runtime, and the
  // owner's policy decides each call.
  mission_spawn: Type.Object({
    prompt: Type.String({ minLength: 1, maxLength: 131_072, description: 'Task for the child agent' }),
    proxyOperations: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
      minItems: 1, maxItems: 32, description: 'Tools for the child: a subset of your own tools'
    }),
    ttlSeconds: Type.Integer({ minimum: 30, maximum: 86_400, description: 'At most your own TTL' }),
    maxOutputBytes: Type.Integer({ minimum: 1_024, maximum: 10_485_760, description: 'At most your own output byte cap' }),
    maxInputTokens: Type.Integer({ minimum: 1, maximum: 2_000_000, description: 'At most your own input token cap' }),
    maxOutputTokens: Type.Integer({ minimum: 1, maximum: 2_000_000, description: 'At most your own output token cap' }),
    maxCostMicros: Type.Integer({ minimum: 0, maximum: 1_000_000_000, description: 'At most your own cost cap; reserved from the mission pool' }),
    isolation: Type.Optional(Type.Union([Type.Literal('shared'), Type.Literal('worktree')], {
      description: 'worktree gives the child its own linked worktree and branch; shared (default) works in your checkout'
    })),
    preset: Type.Optional(Type.Union(['research', 'safe-coding', 'ship-pr', 'full-autonomy'].map((preset) => Type.Literal(preset)), {
      description: 'Capability preset at or below your own; omitted inherits yours'
    }))
  }, { additionalProperties: false }),
  mission_status: Type.Object({
    agentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'A member of your mission; omitted lists every member' }))
  }, { additionalProperties: false })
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
