import type { RequestListener, ServerResponse } from 'node:http';
import { createServer, type ServerOptions } from 'node:https';
import { readFile } from 'node:fs/promises';

if (process.env.FAKE_PROVIDER_TEST_ONLY !== 'true') throw new Error('fake provider requires explicit test-only mode');
const key = await readFile(process.env.FAKE_PROVIDER_TLS_KEY_FILE ?? '/run/model-gateway-test-tls/server-key.pem');
const expectedCredential = (await readFile(process.env.FAKE_PROVIDER_CREDENTIAL_FILE ?? '/run/model-gateway-test-secrets/provider-api-key', 'utf8')).trim();
const cert = await readFile(process.env.FAKE_PROVIDER_TLS_CERT_FILE ?? '/run/model-gateway-test-tls/server-cert.pem');
const port = Number(process.env.FAKE_PROVIDER_PORT ?? '3443');
// A Dashboard-created custom profile may only name an upstream on the default HTTPS port.
const defaultHttpsPort = process.env.FAKE_PROVIDER_DEFAULT_HTTPS_PORT;

type FakeApi = 'chat-completions' | 'responses';
const ROUTES: Readonly<Record<string, FakeApi>> = {
  '/v1/chat/completions': 'chat-completions',
  '/v1/responses': 'responses'
};

const handleRequest: RequestListener = (request, response) => {
  const api = ROUTES[request.url ?? ''];
  if (request.method !== 'POST' || api === undefined || request.headers.authorization !== `Bearer ${expectedCredential}`) {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"not found"}');
    return;
  }
  let bytes = 0;
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes > 1_048_576) {
      request.destroy();
      return;
    }
    chunks.push(chunk);
  });
  request.on('end', () => {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('request body must be an object');
      body = parsed as Record<string, unknown>;
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":"invalid request"}');
      return;
    }
    const conversation = api === 'responses' ? body.input : body.messages;
    const messages = Array.isArray(conversation) ? conversation : [];
    const toolResults = messages.filter(isToolResult);
    const hold = JSON.stringify(messages).includes('[FAKE_PROVIDER_HOLD]');
    const phase = hold ? 'hold' : toolResults.length === 0 ? 'write' : toolResults.length === 1 ? 'edit' : 'complete';
    process.stdout.write(`${JSON.stringify({ event: 'fake-provider-request', phase, api })}\n`);
    if (hold) {
      response.once('close', () => {
        process.stdout.write(`${JSON.stringify({ event: 'fake-provider-close', phase, api })}\n`);
      });
    }
    const send = () => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'x-provider-secret': 'must-not-cross-gateway' });
      const toolCall = api === 'responses' ? streamResponsesToolCall : streamToolCall;
      if (phase === 'write') {
        toolCall(response, 'call_fake_write', 'files_write', {
          path: 'pi-agent-proof.txt',
          content: 'created by actual Pi agent\n'
        });
      } else if (phase === 'edit') {
        toolCall(response, 'call_fake_edit', 'files_apply_patch', {
          path: 'pi-agent-proof.txt',
          oldText: 'created by actual Pi agent\n',
          newText: 'edited by actual Pi agent through the proxy\n'
        });
      } else {
        if (api === 'responses') streamResponsesCompletion(response);
        else streamCompletion(response);
      }
    };
    // Keep a real upstream request open so the E2E can prove cooperative cancellation and drain.
    if (hold) setTimeout(send, 30_000);
    else send();
  });
};

function streamToolCall(
  response: ServerResponse,
  id: string,
  name: string,
  argumentsValue: Record<string, unknown>
): void {
  const chunk = {
    id: 'chatcmpl-fake-tool',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fake-model',
    choices: [{
      index: 0,
      delta: {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(argumentsValue) }
        }]
      },
      finish_reason: null
    }]
  };
  response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.write(`data: ${JSON.stringify({
    ...chunk,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
  })}\n\n`);
  response.end('data: [DONE]\n\n');
}

function streamCompletion(response: ServerResponse): void {
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-fake-complete',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fake-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'fake provider completed the deterministic edit' }, finish_reason: null }]
  })}\n\n`);
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-fake-complete',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fake-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
  })}\n\n`);
  response.end('data: [DONE]\n\n');
}

/** Writes Responses API events, numbered as the provider numbers them, and ends the stream. */
function streamResponsesEvents(response: ServerResponse, id: string, item: Record<string, unknown>, deltas: Array<Record<string, unknown>>): void {
  const base = { id, object: 'response', created_at: 1, model: 'fake-model' };
  const events: Array<Record<string, unknown>> = [
    { type: 'response.created', response: { ...base, status: 'in_progress', output: [] } },
    ...deltas,
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: { ...base, status: 'completed', output: [item], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } }
    }
  ];
  events.forEach((event, index) => {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`);
  });
  response.end();
}

function streamResponsesToolCall(
  response: ServerResponse,
  id: string,
  name: string,
  argumentsValue: Record<string, unknown>
): void {
  const argumentsJson = JSON.stringify(argumentsValue);
  const itemId = `fc_${id}`;
  const item = { type: 'function_call', id: itemId, call_id: id, name, arguments: argumentsJson, status: 'completed' };
  streamResponsesEvents(response, 'resp_fake_tool', item, [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: itemId, delta: argumentsJson },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: itemId, arguments: argumentsJson }
  ]);
}

function streamResponsesCompletion(response: ServerResponse): void {
  const text = 'fake provider completed the deterministic edit';
  const itemId = 'msg_fake_complete';
  const part = { type: 'output_text', text, annotations: [] };
  const item = { type: 'message', id: itemId, role: 'assistant', status: 'completed', content: [part] };
  const at = { output_index: 0, content_index: 0, item_id: itemId };
  streamResponsesEvents(response, 'resp_fake_complete', item, [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', ...at, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', ...at, delta: text },
    { type: 'response.output_text.done', ...at, text },
    { type: 'response.content_part.done', ...at, part }
  ]);
}

/** A tool result is a `tool` message in chat completions and a `function_call_output` item in Responses. */
function isToolResult(message: unknown): boolean {
  if (message === null || typeof message !== 'object') return false;
  return ('role' in message && message.role === 'tool') || ('type' in message && message.type === 'function_call_output');
}

const tls: ServerOptions = { key, cert };
createServer(tls, handleRequest).listen(port, '0.0.0.0');
if (defaultHttpsPort !== undefined) createServer(tls, handleRequest).listen(Number(defaultHttpsPort), '0.0.0.0');
