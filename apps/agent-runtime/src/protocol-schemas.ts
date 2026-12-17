import { z } from 'zod';
import { isSessionMessage } from './session-replay.js';
// Wire limits must remain aligned with apps/runner/src/agent-protocol.ts.
export const MAX_PROTOCOL_RECORD_BYTES = 8 * 1024 * 1024;
export const MAX_PROTOCOL_QUEUE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_RESULT_TEXT_BYTES = 2 * 1024 * 1024;

export const MAX_QUEUED_RECORDS = 64;

const RequestIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const BoundedTextSchema = z.string().max(MAX_TOOL_RESULT_TEXT_BYTES);
const AgentIdSchema = z.string().regex(/^agent_[A-Za-z0-9_-]{20,80}$/);
const ProfileIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
const SafeCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);


export const AgentProxyOperationSchema = z.enum([
  'files_list',
  'files_read',
  'files_write',
  'files_apply_patch',
  'files_delete',
  'files_move',
  'files_mkdir',
  'grep_search',
  'symbols_search',
  'symbols_references',
  'exec_run',
  'git_status',
  'git_diff',
  'files_write_batch',
  'git_log',
  'github_read',
  'mission_spawn',
  'mission_status'
]);

function isBoundedJson(value: unknown): boolean {
  let nodes = 0;
  let bytes = 0;
  const visit = (current: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > 4_096 || depth > 12) return false;
    if (current === null || typeof current === 'boolean') return true;
    if (typeof current === 'number') return Number.isFinite(current) && Math.abs(current) <= Number.MAX_SAFE_INTEGER;
    if (typeof current === 'string') {
      bytes += Buffer.byteLength(current);
      return bytes <= MAX_PROTOCOL_RECORD_BYTES;
    }
    if (Array.isArray(current)) return current.length <= 256 && current.every((item) => visit(item, depth + 1));
    if (typeof current !== 'object') return false;
    const entries = Object.entries(current as Record<string, unknown>);
    return entries.length <= 256 && entries.every(([key, item]) => {
      bytes += Buffer.byteLength(key);
      return bytes <= MAX_PROTOCOL_RECORD_BYTES && key.length <= 256 && visit(item, depth + 1);
    });
  };
  return visit(value, 0);
}

export const BoundedJsonSchema = z.unknown().refine(isBoundedJson, 'value exceeds JSON shape bounds');

// Aligned with the largest session the runner may be configured to persist.
export const MAX_SESSION_MESSAGES = 10_000;
// A persisted message passes through unchanged, so its exact JSON (and digest) survives the round
// trip; its size is bounded by the protocol record limit instead of the shape bounds above.
const SessionMessageSchema = z.unknown().refine(isSessionMessage, 'session message must be a user, assistant, or toolResult message');

// Aligned with the runner's tool outcome bounds in apps/runner/src/agent-protocol.ts.
export const MAX_TOOL_OUTCOMES = 64;
const MAX_TOOL_OUTCOME_TEXT_BYTES = 64 * 1024;
const ToolOutcomeSchema = z.object({
  // Empty is valid: some providers omit tool call IDs, and replay closes such a call by that ID.
  toolCallId: z.string().max(1_024),
  outcome: z.enum(['APPLIED', 'REJECTED', 'NOT_APPLIED', 'UNKNOWN']),
  isError: z.boolean(),
  text: z.string().min(1).refine((text) => Buffer.byteLength(text, 'utf8') <= MAX_TOOL_OUTCOME_TEXT_BYTES, 'tool outcome text is too large')
}).strict();

const CostSchema = z.object({
  input: z.number().finite().nonnegative().max(1_000_000),
  output: z.number().finite().nonnegative().max(1_000_000),
  cacheRead: z.number().finite().nonnegative().max(1_000_000),
  cacheWrite: z.number().finite().nonnegative().max(1_000_000)
}).strict();
export const StartRecordSchema = z.object({
  type: z.literal('start'),
  requestId: RequestIdSchema,
  agentId: AgentIdSchema,
  // The caller's task (at most 128 KiB) plus the runner's bounded repository-guidance preamble.
  prompt: z.string().min(1).max(256 * 1024),
  tools: z.array(AgentProxyOperationSchema).min(1).max(AgentProxyOperationSchema.options.length)
    .refine((names) => new Set(names).size === names.length, 'duplicate proxy tool'),
  gateway: z.object({
    profile: ProfileIdSchema,
    lease: z.string().min(16).max(512).regex(/^\S+$/)
  }).strict(),
  model: z.object({
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']),
    reasoning: z.boolean(),
    // Opt-in reasoning effort; absent is off. Reasoning tokens are output tokens, bounded by maxTokens.
    thinkingLevel: z.enum(['minimal', 'low', 'medium', 'high']).optional(),
    // Present only when the model may receive images; absent is text only.
    input: z.tuple([z.literal('text'), z.literal('image')]).optional(),
    contextWindow: z.number().int().min(1).max(2_000_000),
    maxTokens: z.number().int().min(1).max(1_000_000),
    cost: CostSchema
  }).strict()
    .refine((model) => model.maxTokens <= model.contextWindow, 'model maxTokens exceeds contextWindow')
    .refine((model) => model.reasoning === (model.thinkingLevel !== undefined), 'model reasoning must match its thinking level'),
  limits: z.object({
    deadlineMs: z.number().int().min(1_000).max(86_400_000),
    maxEvents: z.number().int().min(1).max(100_000),
    maxOutputBytes: z.number().int().min(1_024).max(10_485_760),
    maxEventBytes: z.number().int().min(256).max(64 * 1024),
    maxToolResultBytes: z.number().int().min(256).max(MAX_PROTOCOL_RECORD_BYTES)
  }).strict(),
  // Present only for an agent that persists its session: the verified history to replay first.
  session: z.object({
    messages: z.array(SessionMessageSchema).max(MAX_SESSION_MESSAGES),
    headSha256: z.string().regex(/^[0-9a-f]{64}$/),
    // What became of tool calls the history left unanswered, as the runner settled them; a call
    // without an entry is closed with the generic interruption.
    toolOutcomes: z.array(ToolOutcomeSchema).max(MAX_TOOL_OUTCOMES)
      .refine((outcomes) => new Set(outcomes.map((item) => item.toolCallId)).size === outcomes.length, 'duplicate tool outcome')
      .optional()
  }).strict().optional(),
  // The agent engine; absent selects the default coding runtime.
  runtime: z.enum(['pi-coding', 'pi-durable', 'codex', 'claude-code']).optional(),
  // Durable engine only, for a continuation: resume the lineage's unfinished tasks or cancel them first.
  durableResume: z.enum(['continue', 'abort']).optional()
}).strict();

// Durable-runtime session storage RPC, aligned with apps/runner/src/agent-protocol.ts. Payloads are
// the session's own records, bounded by the record size limit rather than the JSON shape bounds.
export const STORAGE_METHODS = [
  'commit', 'mintId', 'conversation', 'scanConversations', 'entry', 'findLatestHeadMarker',
  'scanEntries', 'task', 'scanTasks', 'submission', 'scanSubmissions', 'submissionByRequest',
  'findDocument', 'document', 'scanDocuments', 'close'
] as const;
export const STORAGE_ERROR_CODES = ['request', 'closed', 'fenced', 'limit', 'rate_limited', 'unavailable', 'failed'] as const;

export const StorageRequestRecordSchema = z.object({
  type: z.literal('storage_request'),
  id: RequestIdSchema,
  method: z.enum(STORAGE_METHODS),
  args: z.array(z.unknown()).max(4)
}).strict();

export const StorageResponseRecordSchema = z.discriminatedUnion('ok', [
  z.object({ type: z.literal('storage_response'), id: RequestIdSchema, ok: z.literal(true), result: z.unknown().optional() }).strict(),
  z.object({
    type: z.literal('storage_response'),
    id: RequestIdSchema,
    ok: z.literal(false),
    error: z.object({ code: z.enum(STORAGE_ERROR_CODES), message: z.string().max(4_096), retryable: z.boolean() }).strict()
  }).strict()
]);

export const ToolResultRecordSchema = z.object({
  type: z.literal('tool_result'),
  requestId: RequestIdSchema,
  final: z.boolean(),
  isError: z.boolean(),
  content: z.array(z.object({ type: z.literal('text'), text: BoundedTextSchema }).strict()).max(16),
  details: BoundedJsonSchema.optional()
}).strict();

export const ToolCancelRecordSchema = z.object({
  type: z.literal('tool_cancel'),
  requestId: RequestIdSchema,
  reason: z.string().max(1_024).optional()
}).strict();

export const MessageRecordSchema = z.object({
  type: z.literal('message'),
  requestId: RequestIdSchema,
  behavior: z.enum(['steer', 'followUp']),
  text: z.string().min(1).max(128 * 1024)
}).strict();

export const CancelRecordSchema = z.object({
  type: z.literal('cancel'),
  requestId: RequestIdSchema,
  reason: z.string().max(1_024).optional()
}).strict();

export const InputRecordSchema = z.discriminatedUnion('type', [
  StartRecordSchema,
  ToolResultRecordSchema,
  ToolCancelRecordSchema,
  MessageRecordSchema,
  CancelRecordSchema,
  StorageResponseRecordSchema
]);

/** How a model turn ended, from the assistant message's stop reason. */
export const TurnOutcomeSchema = z.enum(['stop', 'length', 'toolUse', 'error', 'aborted', 'deferred', 'pending', 'unknown']);
/** Bounded classification of a failed model turn. */
// `quota_exhausted` comes only from a CLI's documented structured usage-limit event, never from error text.
export const TurnErrorClassSchema = z.enum([
  'auth', 'rate_limit', 'quota_exhausted', 'budget', 'server', 'timeout', 'network', 'context_length', 'aborted', 'invalid_request', 'other'
]);

export const SafeEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('lifecycle'),
    phase: z.enum(['started', 'turn_started', 'turn_ended', 'settled']),
    // Reported on turn_ended only. Both are bounded enums; the provider's error text never leaves the runtime here.
    outcome: TurnOutcomeSchema.optional(),
    errorClass: TurnErrorClassSchema.optional()
  }).strict(),
  z.object({ kind: z.literal('text_delta'), text: BoundedTextSchema }).strict(),
  z.object({
    kind: z.literal('tool'),
    phase: z.enum(['started', 'updated', 'ended']),
    toolCallId: RequestIdSchema,
    name: AgentProxyOperationSchema,
    isError: z.boolean().optional(),
    text: BoundedTextSchema.optional()
  }).strict(),
  z.object({ kind: z.literal('queue'), steering: SafeCountSchema, followUp: SafeCountSchema }).strict(),
  z.object({ kind: z.literal('notice'), message: z.string().max(4_096) }).strict()
]);

export const EventRecordSchema = z.object({
  type: z.literal('event'),
  sequence: SafeCountSchema.positive(),
  event: SafeEventSchema
}).strict();

export const ToolRequestRecordSchema = z.object({
  type: z.literal('tool_request'),
  requestId: RequestIdSchema,
  toolCallId: RequestIdSchema,
  operation: AgentProxyOperationSchema,
  input: BoundedJsonSchema
}).strict();

export const UsageSchema = z.object({
  input: SafeCountSchema,
  output: SafeCountSchema,
  cacheRead: SafeCountSchema,
  cacheWrite: SafeCountSchema,
  total: SafeCountSchema,
  cost: z.number().finite().nonnegative().max(1_000_000_000)
}).strict();

export const UsageRecordSchema = z.object({
  type: z.literal('usage'),
  sequence: SafeCountSchema.positive(),
  usage: UsageSchema
}).strict();

export const TerminalStateSchema = z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED']);
export const TerminalRecordSchema = z.object({
  type: z.literal('terminal'),
  state: TerminalStateSchema,
  usage: UsageSchema,
  error: z.string().max(4_096).optional()
}).strict();

export const SessionMessageRecordSchema = z.object({
  type: z.literal('session_message'),
  seq: SafeCountSchema,
  message: SessionMessageSchema
}).strict();

/**
 * What the engine can prove about one lifecycle command (message or cancel) the runner sent it, by the
 * runner's request id: it took the command into its own queue, the command reached the model, or the
 * engine refused it. The reason is fixed engine text, never the message itself.
 */
export const CommandReceiptRecordSchema = z.object({
  type: z.literal('command_receipt'),
  requestId: RequestIdSchema,
  state: z.enum(['acknowledged', 'applied', 'rejected']),
  reason: z.string().max(512).optional()
}).strict();

export const OutputRecordSchema = z.discriminatedUnion('type', [
  EventRecordSchema,
  CommandReceiptRecordSchema,
  ToolRequestRecordSchema,
  ToolCancelRecordSchema,
  UsageRecordSchema,
  SessionMessageRecordSchema,
  StorageRequestRecordSchema,
  TerminalRecordSchema
]);

export type AgentProxyOperation = z.infer<typeof AgentProxyOperationSchema>;
export type InputRecord = z.infer<typeof InputRecordSchema>;
export type StartRecord = z.infer<typeof StartRecordSchema>;
export type ToolResultRecord = z.infer<typeof ToolResultRecordSchema>;
export type SafeEvent = z.infer<typeof SafeEventSchema>;
export type Usage = z.infer<typeof UsageSchema>;
export type TerminalState = z.infer<typeof TerminalStateSchema>;
export type OutputRecord = z.infer<typeof OutputRecordSchema>;

export type MessageRecord = z.infer<typeof MessageRecordSchema>;
export type CommandReceiptRecord = z.infer<typeof CommandReceiptRecordSchema>;
export type SessionMessageRecord = z.infer<typeof SessionMessageRecordSchema>;
export type StorageRequestRecord = z.infer<typeof StorageRequestRecordSchema>;
export type StorageResponseRecord = z.infer<typeof StorageResponseRecordSchema>;