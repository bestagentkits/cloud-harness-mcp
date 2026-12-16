import { createHash } from 'node:crypto';
import { Type, type TSchema } from 'typebox';
import { defineTool, type AgentToolResult, type AgentToolUpdateCallback, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { BoundedJsonSchema, type AgentProxyOperation, type OutputRecord, type ToolResultRecord } from './protocol-schemas.js';
import type { Redactor } from './redaction.js';
const PATH = Type.String({ minLength: 1, maxLength: 1_024, description: 'Workspace-relative path' });
const SHA256 = Type.Optional(Type.String({ minLength: 64, maxLength: 64 }));
/** Read-only GitHub actions an agent may ask for; the runner re-validates each one against its own list. */
export const GITHUB_READ_ACTIONS = [
  'pr_list', 'pr_view', 'pr_review_threads', 'pr_reviews', 'issue_list', 'issue_view', 'commit_list', 'compare', 'release_list', 'tag_list',
  'ref_get', 'commit_status_get', 'check_runs_list', 'workflow_runs_list', 'workflow_run_view', 'pr_diff', 'file_read', 'tree_list', 'repository_info', 'code_search', 'batch_read'
] as const;
/** batch_read item actions and item limit; a test keeps them equal to the contract's. */
export const GITHUB_BATCH_READ_ITEM_ACTIONS = ['file_read', 'tree_list'] as const;
export const GITHUB_BATCH_READ_MAX_ITEMS = 20;
const PROXY_PARAMETERS: Record<AgentProxyOperation, TSchema> = {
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
    maxEntries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    items: Type.Optional(Type.Array(Type.Object({
      action: Type.Union(GITHUB_BATCH_READ_ITEM_ACTIONS.map((action) => Type.Literal(action))),
      path: Type.Optional(PATH),
      maxEntries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 }))
    }, { additionalProperties: false }), { minItems: 1, maxItems: GITHUB_BATCH_READ_MAX_ITEMS })),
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
export const PROXY_DESCRIPTIONS: Record<AgentProxyOperation, string> = {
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


interface PendingToolCall {
  onUpdate: AgentToolUpdateCallback<unknown> | undefined;
  resolve(result: AgentToolResult<unknown>): void;
  reject(error: Error): void;
  removeAbortListener(): void;
}

export type ToolRecordEmitter = (record: Exclude<OutputRecord, { type: 'terminal' | 'session_message' }>) => void;
function boundedToolCallId(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) return value;
  return `call_${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
}

/** The part of Pi's tool context the broker reads: the session's recorded entries. */
type ToolSessionContext = { sessionManager?: { getEntries?: () => readonly unknown[] } } | undefined;

/**
 * The proxy request ID of a tool call ID at a use index. It must stay identical to
 * `effectRequestId` in apps/runner/src/agent-effect-reconciler.ts, which finds a call's effect
 * from the transcript alone.
 */
export function proxyRequestId(toolCallId: string, index: number): string {
  const base = boundedToolCallId(toolCallId);
  return index === 0 ? base : `call_${createHash('sha256').update(`${base}#${index}`).digest('hex').slice(0, 32)}`;
}

/** One tool call block of a transcript, with the index of its message and its request ID. */
export type TranscriptToolCall = { toolCallId: string; arguments: unknown; requestId: string; message: number };

/**
 * Every tool call block of a transcript, in order, with its request ID. A block's use index is the
 * number of earlier tool call blocks in the transcript with the same ID, whether or not Pi executed
 * them, so a provider that repeats or reuses IDs still gets one request ID per call, and a replay
 * of the same history derives the same IDs. It must stay identical to `transcriptToolCalls` in
 * apps/runner/src/agent-effect-reconciler.ts; both sides pin it with the same test vector.
 */
export function transcriptToolCalls(messages: readonly unknown[]): TranscriptToolCall[] {
  const seen = new Map<string, number>();
  const calls: TranscriptToolCall[] = [];
  for (const [index, message] of messages.entries()) {
    if (typeof message !== 'object' || message === null) continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== 'assistant' || !Array.isArray(content)) continue;
    for (const block of content as unknown[]) {
      if (typeof block !== 'object' || block === null) continue;
      const { type, id, arguments: args } = block as { type?: unknown; id?: unknown; arguments?: unknown };
      if (type !== 'toolCall' || typeof id !== 'string') continue;
      const use = seen.get(id) ?? 0;
      seen.set(id, use + 1);
      calls.push({ toolCallId: id, arguments: args, requestId: proxyRequestId(id, use), message: index });
    }
  }
  return calls;
}

/** The session's recorded messages, including replayed history, or undefined when Pi exposes none. */
function sessionMessages(ctx: ToolSessionContext): unknown[] | undefined {
  try {
    const entries = ctx?.sessionManager?.getEntries?.();
    if (!entries) return undefined;
    const messages: unknown[] = [];
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null) continue;
      const { type, message } = entry as { type?: unknown; message?: unknown };
      if (type === 'message' && typeof message === 'object' && message !== null) messages.push(message);
    }
    return messages;
  } catch {
    return undefined;
  }
}

/**
 * Tool arguments in a form a transcript's raw arguments and Pi's coerced arguments share: nulls
 * dropped, numbers and booleans written as strings, object keys sorted. It must stay identical to
 * `canonicalToolArguments` in apps/runner/src/agent-effect-reconciler.ts.
 */
export function canonicalToolArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => item === null || item === undefined ? null : canonicalToolArguments(item));
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== null && item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, canonicalToolArguments(item)] as const);
    return Object.fromEntries(entries);
  }
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
}

/** Whether a transcript block's raw arguments are the ones Pi executed after coercing them. */
function sameArguments(raw: unknown, executed: unknown): boolean {
  try {
    return JSON.stringify(canonicalToolArguments(raw)) === JSON.stringify(canonicalToolArguments(executed));
  } catch {
    return false;
  }
}

export class ToolResultLimitError extends Error {}


export class ProxyToolBroker {
  readonly #emit: ToolRecordEmitter;
  readonly #redactor: Redactor;
  readonly #maxResultBytes: number;
  readonly #pending = new Map<string, PendingToolCall>();
  readonly #cancelled = new Set<string>();
  /** Request IDs this run has already proxied, so a repeated tool call ID picks its next block. */
  readonly #issued = new Set<string>();
  /** Use counts for calls the session transcript does not show, which fall back to issue order. */
  readonly #fallbackUses = new Map<string, number>();

  constructor(emit: ToolRecordEmitter, redactor: Redactor, maxResultBytes: number) {
    this.#emit = emit;
    this.#redactor = redactor;
    this.#maxResultBytes = maxResultBytes;
  }

  createDefinitions(operations: readonly AgentProxyOperation[]): ToolDefinition[] {
    return operations.map((operation) => defineTool({
      name: operation,
      label: operation,
      description: PROXY_DESCRIPTIONS[operation],
      parameters: PROXY_PARAMETERS[operation],
      execute: (toolCallId, params, signal, onUpdate, ctx) =>
        this.#execute(operation, toolCallId, params, signal, onUpdate, ctx as ToolSessionContext)
    }));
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
    const result: AgentToolResult<unknown> = {
      content: record.content.map((item) => ({ type: 'text' as const, text: item.text })),
      details: record.details
    };
    if (!record.final) {
      if (record.isError) this.#settleError(record.requestId, new Error(this.#redactor.text(record.content.map((item) => item.text).join('\\n'))));
      else pending.onUpdate?.(result);
      return;
    }
    this.#pending.delete(record.requestId);
    pending.removeAbortListener();
    if (record.isError) pending.reject(new Error(this.#redactor.text(record.content.map((item) => item.text).join('\\n'))));
    else pending.resolve(result);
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
    operation: AgentProxyOperation,
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ctx?: ToolSessionContext
  ): Promise<AgentToolResult<unknown>> {
    const input = BoundedJsonSchema.parse(params);
    const { promise, resolve, reject } = Promise.withResolvers<AgentToolResult<unknown>>();
    if (signal?.aborted) {
      reject(new Error('tool call aborted'));
      return promise;
    }
    const requestId = this.#requestIdFor(toolCallId, params, ctx);
    if (this.#pending.has(requestId)) {
      reject(new Error('tool call is already in flight'));
      return promise;
    }
    this.#cancelled.delete(requestId);
    const abort = () => {
      const pending = this.#pending.get(requestId);
      if (!pending) return;
      this.#pending.delete(requestId);
      this.#rememberCancelled(requestId);
      pending.removeAbortListener();
      this.#emit({ type: 'tool_cancel', requestId, reason: 'agent tool call aborted' });
      reject(new Error('tool call aborted'));
    };
    const removeAbortListener = () => signal?.removeEventListener('abort', abort);
    this.#pending.set(requestId, { onUpdate, resolve, reject, removeAbortListener });
    signal?.addEventListener('abort', abort, { once: true });

    this.#emit({
      type: 'tool_request',
      requestId,
      toolCallId: boundedToolCallId(toolCallId),
      operation,
      input
    });
    return promise;
  }

  /**
   * Derives the proxy request ID from the model's tool call ID, so the runner can recognize the
   * same call when it is delivered again, including by a continuation replaying this session. Pi
   * records the assistant message before it executes its tool calls, so the call is located in the
   * recorded transcript and gets the request ID `transcriptToolCalls` derives for its block. When
   * the latest assistant message repeats the ID, the block with the same arguments that this run has
   * not yet proxied is chosen, else the first one not yet proxied.
   */
  #requestIdFor(toolCallId: string, params: unknown, ctx: ToolSessionContext): string {
    const messages = sessionMessages(ctx);
    const calls = messages ? transcriptToolCalls(messages).filter((call) => call.toolCallId === toolCallId) : [];
    const latest = calls.at(-1)?.message;
    const candidates = calls.filter((call) => call.message === latest && !this.#issued.has(call.requestId));
    const chosen = candidates.find((call) => sameArguments(call.arguments, params)) ?? candidates[0];
    let requestId: string;
    if (chosen) {
      requestId = chosen.requestId;
    } else {
      // Without the call in the transcript, issue order is the only deterministic index left.
      const base = boundedToolCallId(toolCallId);
      const index = this.#fallbackUses.get(base) ?? 0;
      this.#fallbackUses.set(base, index + 1);
      requestId = proxyRequestId(toolCallId, index);
    }
    this.#issued.add(requestId);
    return requestId;
  }

  #settleError(requestId: string, error: Error): void {
    const pending = this.#pending.get(requestId);
    if (!pending) {
      if (this.#cancelled.delete(requestId)) return;
      throw new Error('tool cancellation references an unknown request');
    }
    this.#pending.delete(requestId);
    this.#rememberCancelled(requestId);
    pending.removeAbortListener();
    pending.reject(error);
  }

  #rememberCancelled(requestId: string): void {
    this.#cancelled.add(requestId);
    if (this.#cancelled.size <= 256) return;
    const oldest = this.#cancelled.values().next().value as string | undefined;
    if (oldest) this.#cancelled.delete(oldest);
  }
}
