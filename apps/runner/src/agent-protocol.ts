import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { AgentProxyOperationSchema, HarnessError, type AgentRuntimeKind, type AgentThinkingLevel } from '@cloud-harness/contracts';

// Wire limits must remain aligned with apps/agent-runtime/src/protocol-schemas.ts.
export const MAX_PROTOCOL_RECORD_BYTES = 8 * 1024 * 1024;
export const MAX_PROTOCOL_QUEUE_BYTES = 16 * 1024 * 1024;
export const MAX_TOOL_RESULT_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_TOOL_RESULT_RECORD_BYTES = 4 * 1024 * 1024;
/** Bounds of the outcomes a continuation's start record carries for its transcript's unanswered tool calls. */
export const MAX_AGENT_TOOL_OUTCOMES = 64;
export const MAX_AGENT_TOOL_OUTCOME_ID_LENGTH = 1_024;
export const MAX_AGENT_TOOL_OUTCOME_TEXT_BYTES = 64 * 1024;

/**
 * The settled outcome of a tool call the replayed transcript left without a result; the runtime
 * closes that call with this text instead of a generic interruption.
 */
export type AgentToolOutcome = {
  toolCallId: string;
  outcome: 'APPLIED' | 'REJECTED' | 'NOT_APPLIED' | 'UNKNOWN';
  isError: boolean;
  text: string;
};

const requestId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const boundedJson = z.unknown().refine((value) => {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized, 'utf8') <= MAX_PROTOCOL_RECORD_BYTES;
  } catch {
    return false;
  }
}, 'protocol JSON exceeds the record limit');
const usage = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  cost: z.number().finite().nonnegative()
}).strict();

export const AgentOutputRecordSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), sequence: z.number().int().positive(), event: boundedJson }).strict(),
  z.object({
    type: z.literal('tool_request'), requestId, toolCallId: requestId,
    operation: AgentProxyOperationSchema, input: boundedJson
  }).strict(),
  z.object({ type: z.literal('tool_cancel'), requestId, reason: z.string().max(1_024).optional() }).strict(),
  // What the engine can prove about a message or cancel the runner sent it, by the runner's request id.
  z.object({ type: z.literal('command_receipt'), requestId, state: z.enum(['acknowledged', 'applied', 'rejected']), reason: z.string().max(512).optional() }).strict(),
  z.object({ type: z.literal('usage'), sequence: z.number().int().positive(), usage }).strict(),
  // The message role is checked when the record is appended, so an unexpected message stops the
  // persisted log instead of closing the channel and failing the run.
  z.object({ type: z.literal('session_message'), seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), message: boundedJson }).strict(),
  z.object({
    type: z.literal('terminal'),
    state: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED']),
    usage,
    error: z.string().max(4_096).optional()
  }).strict()
]);

export type AgentOutputRecord = z.infer<typeof AgentOutputRecordSchema>;

/**
 * Durable-runtime session storage RPC. A worker running the durable engine asks the runner, which
 * owns the session database, to run one Storage method. These records travel on the same stdio
 * channel but are routed to the session store, never to the run's event log, so they are kept out
 * of `AgentOutputRecordSchema`. The method list must stay aligned with the worker's protocol.
 */
export const AGENT_STORAGE_METHODS = [
  'commit', 'mintId', 'conversation', 'scanConversations', 'entry', 'findLatestHeadMarker',
  'scanEntries', 'task', 'scanTasks', 'submission', 'scanSubmissions', 'submissionByRequest',
  'findDocument', 'document', 'scanDocuments', 'close'
] as const;
export type AgentStorageMethod = typeof AGENT_STORAGE_METHODS[number];
export const AGENT_STORAGE_ERROR_CODES = ['request', 'closed', 'fenced', 'limit', 'rate_limited', 'unavailable', 'failed'] as const;
export type AgentStorageErrorCode = typeof AGENT_STORAGE_ERROR_CODES[number];
export const MAX_STORAGE_ARGS = 4;

export const AgentStorageRequestRecordSchema = z.object({
  type: z.literal('storage_request'),
  id: requestId,
  method: z.enum(AGENT_STORAGE_METHODS),
  args: z.array(z.unknown()).max(MAX_STORAGE_ARGS)
}).strict();
export type AgentStorageRequestRecord = z.infer<typeof AgentStorageRequestRecordSchema>;
export type AgentStorageResponseRecord = {
  type: 'storage_response'; id: string; ok: true; result?: unknown;
} | {
  type: 'storage_response'; id: string; ok: false;
  error: { code: AgentStorageErrorCode; message: string; retryable: boolean };
};

export type AgentStartRecord = {
  type: 'start';
  requestId: string;
  agentId: string;
  prompt: string;
  tools: string[];
  gateway: { profile: string; lease: string };
  model: {
    id: string;
    name: string;
    api: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
    /** True exactly when the profile opted in to a thinking level. */
    reasoning: boolean;
    /** The profile's thinking level; absent is off. */
    thinkingLevel?: Exclude<AgentThinkingLevel, 'off'>;
    /** Present only when the model may receive images; absent is text only. */
    input?: readonly ['text', 'image'];
    contextWindow: number;
    maxTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };
  limits: { deadlineMs: number; maxEvents: number; maxOutputBytes: number; maxEventBytes: number; maxToolResultBytes: number };
  /** Present only when the agent persists its session; the history to replay before the prompt. */
  session?: { messages: unknown[]; headSha256: string; toolOutcomes?: AgentToolOutcome[] };
  /** The agent engine; absent selects the default coding runtime. */
  runtime?: AgentRuntimeKind;
  /**
   * Durable engine only, for a continuation: `continue` resumes the unfinished tasks of the
   * lineage's session store, `abort` cancels them first (the predecessor was cancelled).
   */
  durableResume?: 'continue' | 'abort';
};
export type AgentInputRecord = AgentStartRecord | {
  type: 'message'; requestId: string; behavior: 'steer' | 'followUp'; text: string;
} | { type: 'cancel'; requestId: string; reason?: string } | {
  type: 'tool_result'; requestId: string; final: true; isError: boolean;
  content: Array<{ type: 'text'; text: string }>; details?: unknown;
} | { type: 'tool_cancel'; requestId: string; reason?: string } | AgentStorageResponseRecord;

export class AgentProtocolChannel {
  private pending = Buffer.alloc(0);
  private writeChain = Promise.resolve();
  private readChain = Promise.resolve();
  private storageChain = Promise.resolve();
  private closed = false;

  constructor(
    private readonly input: Writable,
    output: Readable,
    stderr: Readable,
    private readonly onRecord: (record: AgentOutputRecord) => Promise<void>,
    private readonly onStderr: (content: string) => Promise<void>,
    private readonly onError: (error: Error) => void,
    /**
     * Receives durable-runtime storage requests, in order, on a chain of their own: a long tool
     * call on the record chain must not hold up the session store the run is committing to.
     * Without it a storage request fails the channel like any unknown record.
     */
    private readonly onStorage?: (request: AgentStorageRequestRecord) => Promise<void>
  ) {
    output.on('data', (chunk: Buffer) => this.feed(chunk));
    output.once('end', () => {
      if (this.pending.byteLength !== 0) this.fail(new Error('agent protocol ended with a partial record'));
    });
    output.once('error', (error) => this.fail(error));
    stderr.on('data', (chunk: Buffer) => {
      const text = chunk.subarray(0, 16_384).toString('utf8');
      if (text) this.readChain = this.readChain.then(() => this.onStderr(text)).catch((error: unknown) => this.fail(asError(error)));
    });
    stderr.once('error', (error) => this.fail(error));
  }

  send(record: AgentInputRecord): Promise<void> {
    if (this.closed) return Promise.reject(new HarnessError('CONFLICT', 'agent protocol channel is closed', 409, false));
    const encoded = Buffer.from(`${JSON.stringify(record)}\n`);
    if (encoded.byteLength > MAX_PROTOCOL_RECORD_BYTES) return Promise.reject(new HarnessError('LIMIT_EXCEEDED', 'agent protocol input exceeds the record limit', 413, false));
    this.writeChain = this.writeChain.then(async () => {
      if (!this.input.write(encoded)) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timeout);
            this.input.off('drain', onDrain);
            this.input.off('error', onError);
          };
          const onDrain = () => { cleanup(); resolve(); };
          const onError = (error: Error) => { cleanup(); reject(error); };
          const timeout = setTimeout(() => {
            cleanup();
            reject(new HarnessError('TIMEOUT', 'agent protocol write timed out', 504, true));
          }, 5_000);
          timeout.unref();
          this.input.once('drain', onDrain);
          this.input.once('error', onError);
        });
      }
    });
    return this.writeChain;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([this.writeChain, this.readChain, this.storageChain]);
  }
  async drainWrites(): Promise<void> {
    await Promise.allSettled([this.writeChain]);
  }

  closeInput(): void {
    this.closed = true;
    this.input.end();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private feed(chunk: Buffer): void {
    if (this.closed) return;
    this.pending = Buffer.concat([this.pending, chunk]);
    if (this.pending.byteLength > MAX_PROTOCOL_QUEUE_BYTES) {
      this.fail(new Error('agent protocol receive queue exceeded its bound'));
      return;
    }
    for (;;) {
      const newline = this.pending.indexOf(0x0a);
      if (newline < 0) {
        if (this.pending.byteLength > MAX_PROTOCOL_RECORD_BYTES) this.fail(new Error('agent protocol record exceeds its bound'));
        return;
      }
      const line = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      if (line.byteLength === 0 || line.byteLength > MAX_PROTOCOL_RECORD_BYTES) {
        this.fail(new Error('agent protocol record is invalid'));
        return;
      }
      try {
        const parsed: unknown = JSON.parse(line.toString('utf8'));
        const onStorage = this.onStorage;
        if (onStorage && typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'storage_request') {
          const request = AgentStorageRequestRecordSchema.parse(parsed);
          this.storageChain = this.storageChain.then(() => onStorage(request)).catch((error: unknown) => this.fail(asError(error)));
          continue;
        }
        const record = AgentOutputRecordSchema.parse(parsed);
        this.readChain = this.readChain.then(() => this.onRecord(record)).catch((error: unknown) => this.fail(asError(error)));
      } catch (error) {
        this.fail(asError(error));
        return;
      }
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.onError(error);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
