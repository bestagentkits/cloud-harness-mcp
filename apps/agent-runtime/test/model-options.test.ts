import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { controlledSessionSettings, createPiSessionFactory } from '../src/pi-session.js';
import { StartRecordSchema, type StartRecord } from '../src/protocol-schemas.js';
import { ProxyToolBroker } from '../src/proxy-tools.js';
import { createRedactor } from '../src/redaction.js';
import { createStartRecord } from './helpers.js';

/** Answers like an OpenAI-compatible gateway and records each request body. */
function startGateway(bodies: Record<string, unknown>[]): Promise<Server> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      bodies.push(JSON.parse(text) as Record<string, unknown>);
      const chunk = (delta: object, finish: string | null, extra: object = {}) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ role: 'assistant', content: 'ok' }, null));
      response.write(chunk({}, 'stop', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      response.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function firstRequest(start: StartRecord): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  server = await startGateway(bodies);
  const { port } = server.address() as AddressInfo;
  const session = await createPiSessionFactory(`http://127.0.0.1:${port}/v1`)(start, new ProxyToolBroker(() => undefined, createRedactor(), 64 * 1024));
  try {
    await session.prompt('hello').catch(() => undefined);
    await session.waitForIdle();
  } finally {
    session.dispose();
  }
  expect(bodies.length).toBeGreaterThan(0);
  return bodies[0]!;
}

const model = createStartRecord().model;

describe('model options in the start record', () => {
  it('accepts a thinking level only with reasoning, and image input only as text plus image', () => {
    const start = createStartRecord();
    expect(StartRecordSchema.parse({ ...start, model: { ...model, reasoning: true, thinkingLevel: 'high' } }).model.thinkingLevel).toBe('high');
    expect(StartRecordSchema.parse({ ...start, model: { ...model, input: ['text', 'image'] } }).model.input).toEqual(['text', 'image']);
    expect(() => StartRecordSchema.parse({ ...start, model: { ...model, reasoning: true } })).toThrow();
    expect(() => StartRecordSchema.parse({ ...start, model: { ...model, thinkingLevel: 'high' } })).toThrow();
    expect(() => StartRecordSchema.parse({ ...start, model: { ...model, reasoning: true, thinkingLevel: 'off' } })).toThrow();
    expect(() => StartRecordSchema.parse({ ...start, model: { ...model, input: ['image'] } })).toThrow();
    expect(() => StartRecordSchema.parse({ ...start, model: { ...model, input: ['text', 'audio'] } })).toThrow();
  });

  it('blocks images unless the runner allowed them for this model', () => {
    expect(controlledSessionSettings(createStartRecord()).images).toEqual({ autoResize: false, blockImages: true });
    expect(controlledSessionSettings(createStartRecord({ model: { ...model, input: ['text', 'image'] } })).images)
      .toEqual({ autoResize: false, blockImages: false });
  });

  it('sends the opted-in reasoning effort to the gateway, and none when thinking is off', async () => {
    const thinking = await firstRequest(createStartRecord({ tools: [], model: { ...model, reasoning: true, thinkingLevel: 'high' } }));
    expect(thinking.reasoning_effort).toBe('high');
    server?.close();
    const plain = await firstRequest(createStartRecord({ tools: [] }));
    expect(plain).not.toHaveProperty('reasoning_effort');
    expect(plain).not.toHaveProperty('reasoning');
  }, 30_000);
});
