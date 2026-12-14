import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentWorker } from '../src/agent-worker.js';
import { JsonlWriter } from '../src/jsonl.js';
import { BoundedOutput } from '../src/output.js';
import { createPiSessionFactory } from '../src/pi-session.js';
import { PROVIDER_RATE_LIMITED_REASON, PROVIDER_TRANSIENT_REASON, providerRetryPolicy } from '../src/session-policy.js';
import { captureOutput, createStartRecord } from './helpers.js';

type Reply = (response: ServerResponse) => void;

/** A provider failure as the model gateway sends it, marked retryable or final. */
function failure(status: number, retryable: boolean, body: object, retryAfter?: string): Reply {
  return (response) => {
    response.writeHead(status, {
      'content-type': 'application/json',
      'x-should-retry': retryable ? 'true' : 'false',
      ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter })
    });
    response.end(JSON.stringify(body));
  };
}

const throttled = failure(429, true, { error: { message: 'Rate limit reached for requests' } }, '0');
const unavailable = failure(503, true, { error: { message: 'Service Unavailable' } }, '0');
const budgetRefusal = failure(429, false, {
  error: { code: 'model_input_budget_exhausted', message: 'model_input_budget_exhausted: input tokens budget exhausted: requested 50, remaining 10', type: 'budget_exceeded' }
});

const answer: Reply = (response) => {
  const chunk = (delta: object, finish: string | null, extra: object = {}) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(chunk({ role: 'assistant', content: 'done' }, null));
  response.write(chunk({}, 'stop', { usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }));
  response.end('data: [DONE]\n\n');
};

/** A fake model gateway that answers each request with the next scripted reply; the last one repeats. */
function startGateway(replies: Reply[]): Promise<{ server: Server; requests: () => number }> {
  let count = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    request.on('end', () => {
      const reply = replies[Math.min(count, replies.length - 1)]!;
      count += 1;
      reply(response);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests: () => count })));
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function run(replies: Reply[]): Promise<{ terminal: Record<string, unknown>; requests: number }> {
  const gateway = await startGateway(replies);
  server = gateway.server;
  const { port } = server.address() as AddressInfo;
  const captured = captureOutput();
  const writer = new JsonlWriter(captured.stream);
  const worker = new AgentWorker(new BoundedOutput(writer), createPiSessionFactory(`http://127.0.0.1:${port}/v1`));
  worker.receive(createStartRecord({ tools: [] }));
  await worker.completion;
  await writer.close();
  const terminal = captured.records().find((record) => (record as { type?: string }).type === 'terminal') as Record<string, unknown>;
  return { terminal, requests: gateway.requests() };
}

describe('provider retries through the model gateway', () => {
  it('retries transient throttling and unavailability before any response, then succeeds', async () => {
    const { terminal, requests } = await run([throttled, unavailable, answer]);
    expect(terminal).toMatchObject({ state: 'SUCCEEDED' });
    expect(requests).toBe(3);
  });

  it('reports exhausted throttling retries as provider rate limiting, not a limit', async () => {
    const { terminal, requests } = await run([throttled]);
    expect(requests).toBe(providerRetryPolicy(createStartRecord().limits.deadlineMs).maxRetries + 1);
    expect(terminal.state).toBe('FAILED');
    expect(String(terminal.error)).toMatch(new RegExp(`^${PROVIDER_RATE_LIMITED_REASON}`));
  });

  it('reports exhausted unavailability retries as a transient provider failure', async () => {
    const { terminal, requests } = await run([unavailable]);
    expect(requests).toBe(providerRetryPolicy(createStartRecord().limits.deadlineMs).maxRetries + 1);
    expect(terminal.state).toBe('FAILED');
    expect(String(terminal.error)).toMatch(new RegExp(`^${PROVIDER_TRANSIENT_REASON}`));
  });

  it('never retries a lease budget refusal and keeps it a limit', async () => {
    const { terminal, requests } = await run([budgetRefusal, answer]);
    expect(requests).toBe(1);
    expect(terminal.state).toBe('LIMIT_EXCEEDED');
    expect(String(terminal.error)).toContain('model_input_budget_exhausted');
    expect(String(terminal.error)).not.toContain(PROVIDER_RATE_LIMITED_REASON);
  });

  it('fails at once instead of waiting past the deadline for a long Retry-After', async () => {
    const startedAt = Date.now();
    const { terminal, requests } = await run([failure(429, true, { error: { message: 'Rate limit reached' } }, '3600'), answer]);
    expect(requests).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(terminal.state).toBe('FAILED');
    expect(String(terminal.error)).toMatch(new RegExp(`^${PROVIDER_RATE_LIMITED_REASON}`));
  });

  it('does not retry a final provider refusal', async () => {
    const { terminal, requests } = await run([failure(400, false, { error: { message: 'Bad Request' } }), answer]);
    expect(requests).toBe(1);
    expect(terminal.state).toBe('FAILED');
    expect(String(terminal.error)).not.toMatch(/^model provider/u);
  });
});
