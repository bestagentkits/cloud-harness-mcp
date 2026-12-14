import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type AuthInfo } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
import { createCloudHarnessServerFactory } from '../src/mcp-server.js';
import { RUNNER_RETRY_AFTER_MS, RunnerClient } from '../src/runner-client.js';

const config = {
  runnerUrl: 'http://runner:3001', runnerToken: 'runner-token-that-is-longer-than-32-characters',
  requestTimeoutMs: 2_000,
  mcpGatewayTimeoutMs: 30_000, mcpGatewayMaxResponseBytes: 262_144, mcpGatewayMaxToolsPerServer: 500,
  mcpGatewayMaxSchemaBytes: 65_536, mcpGatewayMaxCatalogBytes: 2_097_152, mcpGatewayMaxTraceRows: 20_000,
  mcpGatewayMaxConnections: 32, mcpGatewayAllowInsecureHttp: false, mcpGatewayAllowPrivateEndpoints: false
} as ApiConfig;

const principal: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://access.example.com', subject: 'owner' };
const WORKSPACE = `ws_${'a'.repeat(24)}`;

function networkError(code: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
}

async function callWith(fetchImpl: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>, signal?: AbortSignal): Promise<RunnerResponse> {
  vi.stubGlobal('fetch', vi.fn(fetchImpl));
  return await new RunnerClient(config).call('github_read', { workspaceId: WORKSPACE, action: 'issue_view', issueNumber: 1 }, principal, signal);
}

afterEach(() => vi.unstubAllGlobals());

describe('RunnerClient transient failures', () => {
  it('reports a refused connection as retryable UNAVAILABLE with a retry delay', async () => {
    const result = await callWith(async () => { throw networkError('ECONNREFUSED'); });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'UNAVAILABLE', retryable: true, retryAfterMs: RUNNER_RETRY_AFTER_MS });
    expect(result.error?.message).toMatch(/refused.*not delivered/);
  });

  it('reports a connection lost mid-request as retryable UNAVAILABLE that warns about applied mutations', async () => {
    const result = await callWith(async () => { throw networkError('ECONNRESET'); });
    expect(result.error).toMatchObject({ code: 'UNAVAILABLE', retryable: true, retryAfterMs: RUNNER_RETRY_AFTER_MS });
    expect(result.error?.message).toMatch(/closed before an answer.*re-read/);
  });

  it('reports the request deadline as retryable TIMEOUT', async () => {
    const result = await callWith(async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); });
    expect(result.error).toMatchObject({ code: 'TIMEOUT', retryable: true, retryAfterMs: RUNNER_RETRY_AFTER_MS });
  });

  it('reports a caller cancellation as CANCELLED, not as a runner outage', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await callWith(async () => { throw new DOMException('This operation was aborted', 'AbortError'); }, controller.signal);
    expect(result.error).toMatchObject({ code: 'CANCELLED', retryable: false });
    expect(result.error?.retryAfterMs).toBeUndefined();
  });

  it('reports an HTML 502 from a proxy as retryable UNAVAILABLE and honours Retry-After', async () => {
    const result = await callWith(async () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'retry-after': '5' } }));
    expect(result.error).toMatchObject({ code: 'UNAVAILABLE', retryable: true, retryAfterMs: 5_000 });
    expect(result.error?.message).toContain('HTTP 502');
  });

  it('caps a large Retry-After', async () => {
    const result = await callWith(async () => new Response('busy', { status: 503, headers: { 'retry-after': '86400' } }));
    expect(result.error).toMatchObject({ code: 'UNAVAILABLE', retryAfterMs: 60_000 });
  });

  it('never reports a successful response that breaks the runner contract as an outage', async () => {
    const result = await callWith(async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 }));
    expect(result.error).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false });
    expect(result.error?.message).toMatch(/does not match the API contract/);
    expect(result.error?.retryAfterMs).toBeUndefined();
  });

  it('passes a typed runner failure through unchanged', async () => {
    const answer: RunnerResponse = { ok: false, message: 'Rate limited', error: { code: 'GITHUB_RATE_LIMITED', message: 'Rate limited', retryable: true, retryAfterMs: 30_000 }, truncated: false };
    const result = await callWith(async () => new Response(JSON.stringify(answer), { status: 429 }));
    expect(result).toEqual(answer);
  });

  it('keeps one failed read from affecting the other reads of a concurrent batch', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw networkError('ECONNRESET');
      return new Response(JSON.stringify({ ok: true, message: 'Issue read', data: { number: calls }, truncated: false }), { status: 200 });
    }));
    const client = new RunnerClient(config);
    const results = await Promise.all([1, 2, 3].map((number) => client.call('github_read', { workspaceId: WORKSPACE, action: 'issue_view', issueNumber: number }, principal)));
    expect(results.map((result) => result.ok)).toEqual([true, false, true]);
    expect(results[1]?.error).toMatchObject({ code: 'UNAVAILABLE', retryable: true });
  });
});

describe('RunnerClient against a real socket', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function runnerAt(handler: Parameters<typeof createServer>[1]): Promise<RunnerClient> {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return new RunnerClient({ ...config, runnerUrl: `http://127.0.0.1:${port}` });
  }

  const read = (client: RunnerClient) => client.call('github_read', { workspaceId: WORKSPACE, action: 'issue_view', issueNumber: 1 }, principal);

  it('reports a connection dropped while the answer is read as lost, warning that the operation ran', async () => {
    const client = await runnerAt((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      response.write('{"ok":true,');
      setTimeout(() => response.socket?.destroy(), 10);
    });
    const result = await read(client);
    expect(result.error).toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    expect(result.error?.message).toMatch(/closed before an answer.*re-read/);
  });

  it('reports a refused connection to a closed port as not delivered', async () => {
    const client = await runnerAt(() => undefined);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    const result = await read(client);
    expect(result.error).toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    expect(result.error?.message).toMatch(/refused/);
  });

  it('reports the runner refusing the API credential as a non-retryable misconfiguration', async () => {
    const client = await runnerAt((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'authentication failed' }));
    });
    const result = await read(client);
    expect(result.error).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false });
    expect(result.error?.message).toMatch(/tokens differ/);
  });
});

describe('runner failures at the MCP boundary', () => {
  it('returns a runner outage as a tool result with the machine-readable code, not a protocol error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw networkError('ECONNREFUSED'); }));
    const authInfo: AuthInfo = { token: 'opaque', clientId: 'owner', scopes: [], extra: { principal, externalPrincipal: { issuer: principal.issuer, subject: principal.subject } } };
    const server = createCloudHarnessServerFactory(new RunnerClient(config))({ era: 'modern', authInfo } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'runner-failure-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: 'github_read', arguments: { workspaceId: WORKSPACE, action: 'issue_view', issueNumber: 1 } });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: { code: 'UNAVAILABLE', retryable: true, retryAfterMs: RUNNER_RETRY_AFTER_MS }
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
