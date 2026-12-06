import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentWorker } from '../src/agent-worker.js';
import { JsonlWriter } from '../src/jsonl.js';
import { BoundedOutput } from '../src/output.js';
import { createPiSessionFactory } from '../src/pi-session.js';
import { compactionPolicy } from '../src/session-policy.js';
import { captureOutput, createStartRecord } from './helpers.js';

/**
 * A long conversation against a fake model gateway that charges every request as the real one
 * does: it reserves one input token per request body byte from a hard lease budget and refuses a
 * request past it with a non-retryable budget error. Turns report a large prompt usage, so the
 * session crosses its compaction threshold and summarises the conversation through the gateway.
 */

const CONTEXT_WINDOW = 24_000;
const MAX_TOKENS = 4_000;
// Each turn is large enough that the recent tail Pi keeps cannot hold the whole conversation.
const TURN_TEXT = (label: string) => `${label} ${'context '.repeat(2_500)}`;

interface GatewayRequest {
  readonly bytes: number;
  readonly summarizing: boolean;
  readonly accepted: boolean;
}

interface FakeGateway {
  readonly server: Server;
  readonly requests: GatewayRequest[];
  charged(): number;
}

function sse(response: ServerResponse, text: string, promptTokens: number): void {
  const chunk = (delta: object, finish: string | null, extra: object = {}) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(chunk({ role: 'assistant', content: text }, null));
  response.write(chunk({}, 'stop', { usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 } }));
  response.end('data: [DONE]\n\n');
}

function startGateway(inputBudgetBytes: number): Promise<FakeGateway> {
  const requests: GatewayRequest[] = [];
  let reserved = 0;
  let turns = 0;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const summarizing = body.toString('utf8').includes('<conversation>');
      if (reserved + body.length > inputBudgetBytes) {
        requests.push({ bytes: body.length, summarizing, accepted: false });
        response.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' });
        response.end(JSON.stringify({
          error: {
            code: 'model_input_budget_exhausted', type: 'budget_exceeded',
            message: `model_input_budget_exhausted: input tokens budget exhausted: requested ${body.length}, remaining ${inputBudgetBytes - reserved}`
          }
        }));
        return;
      }
      reserved += body.length;
      requests.push({ bytes: body.length, summarizing, accepted: true });
      if (summarizing) {
        sse(response, 'SUMMARY of the earlier turns.', 2_000);
        return;
      }
      turns += 1;
      // Past the first turn the conversation reports more than three quarters of the input room.
      sse(response, `answer ${turns}`, turns === 1 ? 6_000 : 17_000);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, requests, charged: () => reserved
  })));
}

let gateway: FakeGateway | undefined;
afterEach(() => {
  gateway?.server.close();
  gateway = undefined;
});

async function converse(inputBudgetBytes: number) {
  gateway = await startGateway(inputBudgetBytes);
  const { port } = gateway.server.address() as AddressInfo;
  const captured = captureOutput();
  const writer = new JsonlWriter(captured.stream);
  const worker = new AgentWorker(new BoundedOutput(writer), createPiSessionFactory(`http://127.0.0.1:${port}/v1`));
  const defaults = createStartRecord();
  worker.receive(createStartRecord({
    tools: [],
    prompt: TURN_TEXT('FIRST'),
    model: { ...defaults.model, contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS }
  }));
  for (const label of ['SECOND', 'THIRD', 'FOURTH']) {
    worker.receive({ type: 'message', requestId: `message-${label}`, behavior: 'followUp', text: TURN_TEXT(label) });
  }
  await worker.completion;
  await writer.close();
  const records = captured.records() as Array<Record<string, unknown>>;
  const terminal = records.find((record) => record.type === 'terminal')!;
  const notices = records
    .filter((record) => record.type === 'event')
    .map((record) => JSON.stringify(record))
    .filter((text) => text.includes('context compaction'));
  return { terminal, notices, requests: gateway.requests, charged: gateway.charged() };
}

describe('auto-compaction through the model gateway', () => {
  it('compacts a long conversation at the threshold of the real window and completes', async () => {
    expect(compactionPolicy(CONTEXT_WINDOW, MAX_TOKENS).enabled).toBe(true);
    const { terminal, notices, requests } = await converse(Number.MAX_SAFE_INTEGER);
    expect(terminal).toMatchObject({ state: 'SUCCEEDED' });
    expect(notices.some((notice) => notice.includes('context compaction started (threshold)'))).toBe(true);
    expect(notices.some((notice) => notice.includes('context compaction finished'))).toBe(true);
    const summary = requests.findIndex((request) => request.summarizing);
    expect(summary).toBeGreaterThan(0);
    // The turn after the summary sends the summary instead of the turns it replaced, so it grows
    // by far less than the new turn it adds.
    const before = requests[summary - 1]!;
    const after = requests.slice(summary + 1).find((request) => !request.summarizing);
    expect(after).toBeDefined();
    expect(after!.bytes).toBeLessThan(before.bytes + Buffer.byteLength(TURN_TEXT('FOURTH')) / 2);
    // Compaction usage is counted with the run's usage, as the gateway charges it.
    expect((terminal.usage as { input: number }).input).toBeGreaterThan(6_000 + 3 * 17_000);
  }, 60_000);

  it('cannot spend past the hard lease budget: a refused compaction ends the run as a limit', async () => {
    // Enough for the first two turns, not for the summarising request that follows them.
    const unlimited = await converse(Number.MAX_SAFE_INTEGER);
    const firstTwo = unlimited.requests.filter((request) => !request.summarizing).slice(0, 2);
    const budget = firstTwo.reduce((total, request) => total + request.bytes, 0) + 1_000;
    gateway?.server.close();

    const { terminal, requests, charged } = await converse(budget);
    expect(charged).toBeLessThanOrEqual(budget);
    expect(requests.filter((request) => request.accepted).reduce((total, request) => total + request.bytes, 0)).toBe(charged);
    // The compaction request went through the same lease and was refused, never retried around it.
    const refused = requests.filter((request) => !request.accepted);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.some((request) => request.summarizing)).toBe(true);
    expect(terminal.state).toBe('LIMIT_EXCEEDED');
    expect(String(terminal.error)).toContain('model_input_budget_exhausted');
  }, 60_000);
});
