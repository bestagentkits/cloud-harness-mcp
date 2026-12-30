import { ChatGptPlanError, classifyProviderFailure, safeIdentifier } from './errors.js';
import { RESOURCE, type FetchLike } from './oauth.js';

// https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
const DROPPED_FIELDS = [
  'max_output_tokens', 'max_tool_calls', 'metadata', 'prompt_cache_retention', 'safety_identifier',
  'temperature', 'top_logprobs', 'top_p', 'truncation', 'user'
] as const;
/** These change what the model sees or does, so they are refused instead of silently dropped. */
const REFUSED_FIELDS = ['background', 'conversation', 'moderation', 'multi_agent', 'previous_response_id', 'prompt'] as const;
const ALLOWED_TOOL_TYPES = new Set(['function', 'custom', 'namespace']);
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 5 * 60_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const unsupported = (message: string): ChatGptPlanError => new ChatGptPlanError('unsupported_request', message);

/**
 * Rewrites a standard Responses request into the shape ChatGPT plan usage accepts.
 * Dropping `max_output_tokens` means the provider enforces no output cap on this lane.
 */
export function toPlanRequest(body: Record<string, unknown>): Record<string, unknown> {
  for (const field of REFUSED_FIELDS) {
    if (body[field] !== undefined && body[field] !== null) throw unsupported(`ChatGPT plan usage does not support '${field}'.`);
  }
  const request: Record<string, unknown> = { ...body };
  for (const field of DROPPED_FIELDS) delete request[field];

  const input = typeof request['input'] === 'string' ? [{ role: 'user', content: request['input'] }] : request['input'];
  if (!Array.isArray(input)) throw unsupported("'input' must carry the conversation history.");
  const items: unknown[] = input.map((item) => record(item)?.['role'] === 'system' ? { ...record(item), role: 'developer' } : item);

  // Function and custom tools are accepted through an `additional_tools` input item, which keeps
  // their names unchanged in the calls the model returns.
  const tools = request['tools'];
  delete request['tools'];
  if (Array.isArray(tools) && tools.length > 0) {
    for (const tool of tools) {
      const type = record(tool)?.['type'];
      if (typeof type !== 'string' || !ALLOWED_TOOL_TYPES.has(type)) throw unsupported('Only function and custom tools are supported.');
    }
    items.unshift({ type: 'additional_tools', role: 'developer', tools });
  }

  return { ...request, input: items, store: false, stream: true };
}

export type PlanModel = { slug: string; displayName: string };

export type PlanResponse = {
  text: string;
  toolCalls: { callId: string; name: string; arguments: string }[];
  usage: { inputTokens: number; outputTokens: number } | undefined;
};

async function send(fetcher: FetchLike, url: string, accessToken: string, body?: Record<string, unknown>): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${accessToken}`, ...(body ? { 'content-type': 'application/json', accept: 'text/event-stream' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(RESPONSE_TIMEOUT_MS)
    });
  } catch {
    throw new ChatGptPlanError('provider_unavailable', 'Could not reach OpenAI.');
  }
  if (response.ok) return response;
  // Admission failures may be `{"detail": …}` rather than an error object; the status decides then.
  const error = record(record(await response.json().catch(() => undefined))?.['error']);
  throw classifyProviderFailure({
    status: response.status,
    providerCode: error?.['code'],
    requestId: safeIdentifier(response.headers.get('x-request-id'))
  });
}

export async function listPlanModels(fetcher: FetchLike, accessToken: string): Promise<PlanModel[]> {
  const response = await send(fetcher, `${RESOURCE}/models`, accessToken);
  const models = record(await response.json().catch(() => undefined))?.['models'];
  if (!Array.isArray(models)) throw new ChatGptPlanError('provider_error', 'The model list was not in the documented shape.');
  return models.flatMap((entry) => {
    const model = record(entry);
    const slug = safeIdentifier(model?.['slug']);
    return slug && model?.['visibility'] === 'list'
      ? [{ slug, displayName: typeof model['display_name'] === 'string' ? model['display_name'] : slug }]
      : [];
  });
}

/** Sends one streamed request. It succeeds only when the stream reaches `response.completed`. */
export async function sendPlanResponse(fetcher: FetchLike, accessToken: string, body: Record<string, unknown>): Promise<PlanResponse> {
  const response = await send(fetcher, `${RESOURCE}/responses`, accessToken, toPlanRequest(body));
  const requestId = safeIdentifier(response.headers.get('x-request-id'));
  const result: PlanResponse = { text: '', toolCalls: [], usage: undefined };
  const interrupted = new ChatGptPlanError('stream_interrupted', 'The stream ended before response.completed.', { requestId });

  const handle = (line: string): boolean => {
    if (!line.startsWith('data:')) return false;
    let event: Record<string, unknown> | undefined;
    try {
      event = record(JSON.parse(line.slice(5)) as unknown);
    } catch {
      return false;
    }
    const type = event?.['type'];
    if (type === 'response.output_text.delta' && typeof event?.['delta'] === 'string') result.text += event['delta'];
    if (type === 'response.output_item.done') {
      const item = record(event?.['item']);
      if (item?.['type'] === 'function_call' || item?.['type'] === 'custom_tool_call') {
        result.toolCalls.push({ callId: String(item['call_id']), name: String(item['name']), arguments: String(item['arguments'] ?? item['input'] ?? '') });
      }
    }
    if (type === 'response.failed' || type === 'error') {
      const error = record(record(event?.['response'])?.['error']) ?? record(event?.['error']) ?? event;
      throw classifyProviderFailure({ providerCode: error?.['code'], requestId, streamed: true });
    }
    if (type === 'response.incomplete') throw new ChatGptPlanError('response_failed', 'The response was incomplete.', { requestId });
    if (type !== 'response.completed') return false;
    const usage = record(record(event?.['response'])?.['usage']);
    if (typeof usage?.['input_tokens'] === 'number' && typeof usage['output_tokens'] === 'number') {
      result.usage = { inputTokens: usage['input_tokens'], outputTokens: usage['output_tokens'] };
    }
    return true;
  };

  const decoder = new TextDecoder();
  let buffered = '';
  let received = 0;
  try {
    for await (const chunk of response.body ?? []) {
      received += chunk.byteLength;
      if (received > MAX_STREAM_BYTES) throw new ChatGptPlanError('response_failed', 'The response exceeded the size limit.', { requestId });
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) if (handle(line.replace(/\r$/u, ''))) return result;
    }
    if (handle(buffered)) return result;
  } catch (error) {
    throw error instanceof ChatGptPlanError ? error : interrupted;
  }
  throw interrupted;
}
