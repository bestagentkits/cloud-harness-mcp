import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { CORE_PROFILE_TOOL_NAMES, TOOL_SPECS, ToolResultSchema, ToolsDiscoverResultSchema, type ApiConfig } from '@cloud-harness/contracts';
import { createApiApp, type ApiRuntime } from '../../apps/api/src/app.js';

const token = 'integration-bearer-token-longer-than-32-characters';
let runner: Server;
let api: Server;
let runtime: ApiRuntime;
let endpoint: URL;
const calls: string[] = [];

beforeAll(async () => {
  const runnerApp = express();
  runnerApp.use(express.json());
  runnerApp.get('/healthz', (_request, response) => response.json({ status: 'ok' }));
  runnerApp.post('/v1/operations', (request, response) => { calls.push(request.body.operation); response.json({ ok: true, message: 'Stub runner result', data: { operation: request.body.operation }, truncated: false }); });
  runner = createServer(runnerApp);
  await new Promise<void>((resolve) => runner.listen(0, '127.0.0.1', resolve));
  const runnerAddress = runner.address();
  if (!runnerAddress || typeof runnerAddress === 'string') throw new Error('runner failed');
  const config: ApiConfig = {
    host: '127.0.0.1', port: 0, ownerId: 'owner', bearerToken: token,
    runnerUrl: `http://127.0.0.1:${runnerAddress.port}`, runnerToken: 'runner-token-that-is-longer-than-32-characters',
    publicHosts: ['127.0.0.1'], allowedOrigins: [], requestTimeoutMs: 5_000, maxBodyBytes: 262_144,
    mcpGatewayTimeoutMs: 30_000, mcpGatewayMaxResponseBytes: 262_144, mcpGatewayMaxToolsPerServer: 500,
    mcpGatewayMaxSchemaBytes: 65_536, mcpGatewayMaxCatalogBytes: 2_097_152, mcpGatewayMaxTraceRows: 20_000,
    mcpGatewayMaxConnections: 32, mcpGatewayAllowInsecureHttp: false, mcpGatewayAllowPrivateEndpoints: false
  };
  runtime = createApiApp(config);
  api = createServer(runtime.app);
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const apiAddress = api.address();
  if (!apiAddress || typeof apiAddress === 'string') throw new Error('api failed');
  endpoint = new URL(`http://127.0.0.1:${apiAddress.port}/mcp`);
});

afterAll(async () => {
  await runtime.close();
  await Promise.all([
    new Promise<void>((resolve) => api.close(() => resolve())),
    new Promise<void>((resolve) => runner.close(() => resolve()))
  ]);
});

const WORKSPACE_ID = `ws_${'a'.repeat(24)}`;

async function connect(url: URL): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const client = new Client({ name: 'profile-http-test', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(transport);
  return client;
}

function withQuery(path: string, query: string): URL {
  return new URL(`${path}${query}`, endpoint);
}

async function postInitialize(url: URL): Promise<Response> {
  return await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1.0.0' } } })
  });
}

describe('tool profiles over the HTTP MCP endpoint', () => {
  it('lists the curated core set on /mcp?profile=core and keeps hidden tools callable', async () => {
    const client = await connect(withQuery('/mcp', '?profile=core'));
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual([...CORE_PROFILE_TOOL_NAMES]);
      for (const tool of listed.tools) expect(tool.annotations, tool.name).toBeDefined();
      expect(client.getInstructions()).toContain('tools_discover');

      calls.length = 0;
      const hidden = await client.callTool({ name: 'git_status', arguments: { workspaceId: WORKSPACE_ID } });
      expect(hidden.isError).toBe(false);
      expect(calls).toEqual(['git_status']);

      const discovered = await client.callTool({ name: 'tools_discover', arguments: { domain: 'git', limit: 5 } });
      const data = ToolsDiscoverResultSchema.parse(ToolResultSchema.parse(discovered.structuredContent).data);
      expect(data.profile).toBe('core');
      expect(data.tools.length).toBeGreaterThan(0);
      expect(data.tools.every((tool) => tool.domain === 'git')).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('serves the unchanged full surface for profile=full and for no profile', async () => {
    const unprofiled = await connect(endpoint);
    const full = await connect(withQuery('/mcp', '?profile=full'));
    try {
      const [a, b] = await Promise.all([unprofiled.listTools(), full.listTools()]);
      expect(JSON.stringify(b.tools)).toBe(JSON.stringify(a.tools));
      expect(a.tools.some((tool) => tool.name === 'tools_discover')).toBe(false);
      expect(a.tools.length).toBeGreaterThanOrEqual(TOOL_SPECS.length);
    } finally {
      await Promise.all([unprofiled.close(), full.close()]);
    }
  });

  it('applies the profile on the workspace-bound endpoint', async () => {
    const client = await connect(withQuery(`/mcp/workspaces/${WORKSPACE_ID}`, '?profile=core'));
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain('tools_discover');
      expect(names).not.toContain('git_status');
    } finally {
      await client.close();
    }
  });

  it.each(['?profile=bogus', '?profile=', '?profile=CORE', '?profile=core&profile=full'])('refuses %s with a clear error and no echo', async (query) => {
    calls.length = 0;
    const response = await postInitialize(withQuery('/mcp', query));
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string; error_description: string };
    expect(body.error).toBe('invalid_profile');
    expect(body.error_description).toContain('profile=core');
    expect(body.error_description).not.toContain('bogus');
    expect(calls).toEqual([]);
  });

  it('still requires authentication before the profile is considered', async () => {
    const response = await fetch(withQuery('/mcp', '?profile=core'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    expect(response.status).toBe(401);
  });
});
