import type { AgentModelApiMode, ModelVerificationUsage } from '@cloud-harness/contracts';

// Reads a provider's streamed answer line by line and records only what the
// check needs: whether events of the expected protocol family arrived, whether
// the stream finished, token usage, and any in-stream error. Content is not kept.

export interface StreamProbeState {
  jsonEvents: number;
  protocolEvents: number;
  foreignEvents: number;
  completed: boolean;
  usage?: ModelVerificationUsage;
  streamError?: StreamError;
}

/** An error the provider reported inside a 2xx stream, classified like an HTTP failure. */
export interface StreamError {
  message: string;
  // The provider's symbolic code or type (`insufficient_quota`, `model_not_found`).
  code?: string;
  // A numeric HTTP-style status some providers put in the error's `code` or `status`.
  status?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Usage in either the chat (`prompt_tokens`) or responses (`input_tokens`) shape. */
export function usageFrom(value: unknown): ModelVerificationUsage | undefined {
  const usage = asRecord(value);
  if (!usage) return undefined;
  const input = usage.input_tokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.completion_tokens;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || (input as number) < 0 || (output as number) < 0) return undefined;
  return { inputTokens: input as number, outputTokens: output as number };
}

function httpLikeStatus(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= 100 && (value as number) <= 599 ? value as number : undefined;
}

function streamErrorFrom(value: unknown): StreamError {
  if (typeof value === 'string') return { message: value };
  const record = asRecord(value);
  const error: StreamError = {
    message: record && typeof record.message === 'string' ? record.message : 'the provider reported an error in the stream'
  };
  if (!record) return error;
  const code = typeof record.code === 'string' ? record.code : typeof record.type === 'string' && record.type !== 'error' ? record.type : undefined;
  if (code !== undefined) error.code = code;
  const status = httpLikeStatus(record.code) ?? httpLikeStatus(record.status);
  if (status !== undefined) error.status = status;
  return error;
}

function isChatChunk(event: Record<string, unknown>): boolean {
  return Array.isArray(event.choices) && event.choices.some((choice) => asRecord(asRecord(choice)?.delta) !== undefined);
}

function applyChatEvent(state: StreamProbeState, event: Record<string, unknown>): void {
  if (event.error !== undefined) {
    state.streamError = streamErrorFrom(event.error);
    return;
  }
  // Usage may arrive on any chunk; only a finish reason or [DONE] ends the answer.
  const usage = usageFrom(event.usage);
  if (usage) state.usage = usage;
  if (isChatChunk(event)) {
    state.protocolEvents += 1;
    const choices = event.choices as unknown[];
    if (choices.some((choice) => typeof asRecord(choice)?.finish_reason === 'string')) state.completed = true;
  } else if (typeof event.type === 'string' && event.type.startsWith('response.')) {
    state.foreignEvents += 1;
  }
}

function applyResponsesEvent(state: StreamProbeState, event: Record<string, unknown>): void {
  const type = typeof event.type === 'string' ? event.type : '';
  if (type === 'error' || (event.error !== undefined && !type.startsWith('response.'))) {
    state.streamError = streamErrorFrom(event.error ?? event);
    return;
  }
  if (!type.startsWith('response.')) {
    if (isChatChunk(event)) state.foreignEvents += 1;
    return;
  }
  state.protocolEvents += 1;
  const response = asRecord(event.response);
  if (type === 'response.failed') {
    state.streamError = streamErrorFrom(response?.error);
    return;
  }
  // `incomplete` is the expected end when the tiny output cap is reached.
  if (type === 'response.completed' || type === 'response.incomplete') {
    state.completed = true;
    const usage = usageFrom(response?.usage);
    if (usage) state.usage = usage;
  }
}

/**
 * Anthropic Messages events: `message_start` carries the prompt count, `message_delta` the
 * cumulative output count, and `message_stop` ends the answer.
 */
function applyMessagesEvent(state: StreamProbeState, event: Record<string, unknown>): void {
  const type = typeof event.type === 'string' ? event.type : '';
  if (type === 'error') {
    state.streamError = streamErrorFrom(event.error);
    return;
  }
  if (!(type.startsWith('message_') || type.startsWith('content_block_') || type === 'ping')) {
    if (isChatChunk(event) || type.startsWith('response.')) state.foreignEvents += 1;
    return;
  }
  state.protocolEvents += 1;
  const reported = asRecord(event.usage) ?? asRecord(asRecord(event.message)?.usage);
  if (reported) {
    const input = reported.input_tokens ?? state.usage?.inputTokens ?? 0;
    const output = reported.output_tokens ?? state.usage?.outputTokens ?? 0;
    const usage = usageFrom({ input_tokens: input, output_tokens: output });
    if (usage) state.usage = usage;
  }
  if (type === 'message_stop') state.completed = true;
}

export function createStreamProbe(apiMode: AgentModelApiMode): { state: StreamProbeState; onLine: (line: string) => boolean } {
  const state: StreamProbeState = { jsonEvents: 0, protocolEvents: 0, foreignEvents: 0, completed: false };
  const onLine = (line: string): boolean => {
    if (!line.startsWith('data:')) return true;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      state.completed = true;
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return true;
    }
    const event = asRecord(parsed);
    if (!event) return true;
    state.jsonEvents += 1;
    if (apiMode === 'chat-completions') applyChatEvent(state, event);
    else if (apiMode === 'responses') applyResponsesEvent(state, event);
    else applyMessagesEvent(state, event);
    // Stop once the answer is complete and usage is known, or the stream reported an error.
    if (state.streamError !== undefined) return false;
    return !(state.completed && (state.usage !== undefined || apiMode !== 'chat-completions'));
  };
  return { state, onLine };
}

/**
 * A provider that ignores `stream: true` answers with one JSON document. It still proves the
 * protocol, but not streaming.
 */
export function parseNonStreamedAnswer(apiMode: AgentModelApiMode, body: string): { matches: boolean; usage?: ModelVerificationUsage } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { matches: false };
  }
  const document = asRecord(parsed);
  if (!document) return { matches: false };
  const usage = usageFrom(document.usage);
  const matches = apiMode === 'chat-completions'
    ? Array.isArray(document.choices) && document.choices.some((choice) => asRecord(asRecord(choice)?.message) !== undefined)
    : apiMode === 'responses'
      ? document.object === 'response' || Array.isArray(document.output)
      : document.type === 'message' && Array.isArray(document.content);
  return usage ? { matches, usage } : { matches };
}

/** Whether a non-streamed tool-call answer called the named function. */
export function calledTool(apiMode: AgentModelApiMode, body: string, name: string): { called: boolean; usage?: ModelVerificationUsage; parsed: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { called: false, parsed: false };
  }
  const document = asRecord(parsed);
  if (!document) return { called: false, parsed: false };
  const usage = usageFrom(document.usage);
  let called = false;
  if (apiMode === 'chat-completions') {
    const choices = Array.isArray(document.choices) ? document.choices : [];
    called = choices.some((choice) => {
      const calls = asRecord(asRecord(choice)?.message)?.tool_calls;
      return Array.isArray(calls) && calls.some((call) => asRecord(asRecord(call)?.function)?.name === name);
    });
  } else if (apiMode === 'responses') {
    const output = Array.isArray(document.output) ? document.output : [];
    called = output.some((item) => asRecord(item)?.type === 'function_call' && asRecord(item)?.name === name);
  } else {
    const content = Array.isArray(document.content) ? document.content : [];
    called = content.some((block) => asRecord(block)?.type === 'tool_use' && asRecord(block)?.name === name);
  }
  return usage ? { called, usage, parsed: true } : { called, parsed: true };
}
