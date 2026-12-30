import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createModels } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { createGatewayProvider, GATEWAY_PROVIDER_ID } from '../../apps/agent-runtime-durable/src/gateway-provider.js';
import type { DurableStartRecord } from '../../apps/agent-runtime-durable/src/protocol.js';
import { toPlanRequest } from '../../apps/runner/src/chatgpt-oauth/responses.js';

const start: DurableStartRecord = {
  type: 'start',
  requestId: 'start-1',
  agentId: `agent_${'a'.repeat(20)}`,
  prompt: 'hello',
  tools: ['files_read'],
  gateway: { profile: 'test-profile', lease: 'lease-one-0123456789' },
  model: {
    id: 'gpt-test',
    name: 'GPT test',
    api: 'openai-responses',
    reasoning: true,
    contextWindow: 32_000,
    maxTokens: 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  },
  limits: { deadlineMs: 60_000, maxEvents: 100, maxOutputBytes: 65_536, maxEventBytes: 8_192, maxToolResultBytes: 65_536 }
};

/** The request the Pi engine really builds for a Responses profile, captured on a loopback server. */
async function capturePiRequest(): Promise<Record<string, unknown>> {
  let body = '';
  const server = createServer((request, response) => {
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'captured' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const models = createModels();
    models.setProvider(createGatewayProvider(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      start,
      { current: () => ({ lease: start.gateway.lease, agentId: start.agentId, profile: start.gateway.profile }) }
    ));
    const model = models.getModel(GATEWAY_PROVIDER_ID, start.model.id)!;
    await models.complete(model, {
      systemPrompt: 'Follow the rules.',
      messages: [{ role: 'user', content: 'hello', timestamp: Date.now() }],
      tools: [{ name: 'files_read', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } as never }]
    }, { maxTokens: 256 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return JSON.parse(body) as Record<string, unknown>;
}

describe('Pi Responses requests on the ChatGPT plan lane', () => {
  it('needs the adapter, and the adapted request holds only accepted shapes', async () => {
    const original = await capturePiRequest();
    // What makes the unadapted request unacceptable to the preview route.
    expect(original).toHaveProperty('max_output_tokens');
    expect(Array.isArray(original['tools'])).toBe(true);

    const request = toPlanRequest(original);
    expect(request).toMatchObject({ store: false, stream: true });
    for (const field of ['max_output_tokens', 'temperature', 'tools', 'previous_response_id', 'prompt_cache_retention']) {
      expect(request).not.toHaveProperty(field);
    }
    const input = request['input'] as Record<string, unknown>[];
    expect(input[0]).toMatchObject({ type: 'additional_tools', role: 'developer', tools: [{ type: 'function', name: 'files_read' }] });
    expect(input.map((item) => item['role'])).not.toContain('system');
  });
});
