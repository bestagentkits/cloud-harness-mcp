import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPiSessionFactory } from '../src/pi-session.js';
import { ProxyToolBroker } from '../src/proxy-tools.js';
import { createRedactor } from '../src/redaction.js';
import type { SessionMessage } from '../src/session-replay.js';
import { createStartRecord } from './helpers.js';

type Api = 'openai-completions' | 'openai-responses';
type RequestItem = { role?: string; type?: string; content?: unknown };

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function history(api: Api): SessionMessage[] {
  const assistant = { api, provider: 'cloud-harness-gateway', model: 'test-model', usage, timestamp: 2 };
  return [
    { role: 'user', content: [{ type: 'text', text: 'FIRST-USER' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call_0000000001', name: 'files_read', arguments: { path: 'README.md' } }], stopReason: 'toolUse', ...assistant },
    { role: 'toolResult', toolCallId: 'call_0000000001', toolName: 'files_read', content: [{ type: 'text', text: 'FIRST-TOOL-RESULT' }], isError: false, timestamp: 3 },
    { role: 'assistant', content: [{ type: 'text', text: 'FIRST-ASSISTANT' }], stopReason: 'stop', ...assistant, timestamp: 4 }
  ];
}

/** Answers like an OpenAI-compatible gateway and records each request body. */
function startGateway(api: Api, bodies: Record<string, unknown>[]): Promise<Server> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let text = '';
    request.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
    request.on('end', () => {
      bodies.push(JSON.parse(text) as Record<string, unknown>);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (api === 'openai-completions') {
        const chunk = (delta: object, finish: string | null, extra: object = {}) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        response.write(chunk({ role: 'assistant', content: 'ok' }, null));
        response.write(chunk({}, 'stop', { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        response.write('data: [DONE]\n\n');
      }
      response.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function describeItem(item: RequestItem): string {
  const content = JSON.stringify(item);
  for (const marker of ['FIRST-USER', 'FIRST-TOOL-RESULT', 'FIRST-ASSISTANT', 'SECOND-USER']) if (content.includes(marker)) return marker;
  return item.role ?? item.type ?? 'unknown';
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

describe('model gateway request order on Pi 1.x', () => {
  // Pi 1.x keeps the system prompt in the transcript and records it after a replayed history.
  // The provider request must still carry exactly one system message, first, followed by the
  // replayed conversation in order and then the new prompt.
  for (const api of ['openai-completions', 'openai-responses'] as const) {
    for (const replayed of [false, true]) {
      it(`${api} sends one leading system message ${replayed ? 'before a replayed history' : 'on a fresh run'}`, async () => {
        const bodies: Record<string, unknown>[] = [];
        server = await startGateway(api, bodies);
        const { port } = server.address() as AddressInfo;
        const factory = createPiSessionFactory(`http://127.0.0.1:${port}/v1`);
        const start = createStartRecord({ model: { ...createStartRecord().model, api } });
        const broker = new ProxyToolBroker(() => undefined, createRedactor(), 64 * 1024);
        const session = await factory(start, broker, replayed ? history(api) : undefined);
        try {
          await session.prompt('SECOND-USER').catch(() => undefined);
          await session.waitForIdle();
        } finally {
          session.dispose();
        }

        expect(bodies.length).toBeGreaterThan(0);
        const items = ((bodies[0]!.messages ?? bodies[0]!.input) as RequestItem[]);
        const systemIndexes = items.flatMap((item, index) => (item.role === 'system' || item.role === 'developer' ? [index] : []));
        expect(systemIndexes).toEqual([0]);
        const order = items.slice(1).map(describeItem).filter((label) => label.startsWith('FIRST-') || label === 'SECOND-USER');
        expect(order).toEqual(replayed ? ['FIRST-USER', 'FIRST-TOOL-RESULT', 'FIRST-ASSISTANT', 'SECOND-USER'] : ['SECOND-USER']);
      }, 30_000);
    }
  }
});
