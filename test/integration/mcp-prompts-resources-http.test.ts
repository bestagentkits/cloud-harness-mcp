import { createServer, type Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { MCP_PROMPT_SPECS, contextResourceUri, type ApiConfig } from '@cloud-harness/contracts';
import { createApiApp, type ApiRuntime } from '../../apps/api/src/app.js';

const token = 'integration-bearer-token-longer-than-32-characters';
let runner: Server;
let api: Server;
let runtime: ApiRuntime;
let endpoint: URL;
const OWNED = `ws_${'a'.repeat(24)}`;
const FOREIGN = `ws_${'f'.repeat(24)}`;
const calls: Array<{ operation: string; workspaceId: unknown; principal: unknown }> = [];

beforeAll(async () => {
  const runnerApp = express();
  runnerApp.use(express.json());
  runnerApp.get('/healthz', (_request, response) => response.json({ status: 'ok' }));
  runnerApp.post('/v1/operations', (request, response) => {
    const { operation, input, principal } = request.body as { operation: string; input: Record<string, unknown>; principal: unknown };
    calls.push({ operation, workspaceId: input.workspaceId, principal });
    // The runner owns the ownership check; this stub owns only OWNED, as the runner would for the bearer owner.
    if (input.workspaceId !== OWNED) {
      response.json({ ok: false, message: 'workspace not found', error: { code: 'NOT_FOUND', message: `workspace ${String(input.workspaceId)} not found`, retryable: false }, truncated: false });
      return;
    }
    const data: Record<string, unknown> = {
      workspace_status: { workspaceId: OWNED, status: 'ACTIVE', ref: 'main', repositoryUrl: 'https://github.com/acme/app', ownerId: 'owner' },
      git_status: { output: '## main\n M README.md\n', exitCode: 0 },
      git_diff: { totalBytes: 7 },
      agent_list: { agents: [{ agentId: 'agt_1', status: 'SUCCEEDED' }], nextCursor: null }
    }[operation] ?? {};
    response.json({ ok: true, message: 'Stub runner result', data, truncated: false });
  });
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

async function connect(url: URL): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const client = new Client({ name: 'prompts-resources-http-test', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(transport);
  return client;
}

describe('prompts and context resources over the HTTP MCP endpoint', () => {
  it('lists and renders prompts on the full and core profiles alike', async () => {
    for (const path of ['/mcp', '/mcp?profile=core']) {
      const client = await connect(new URL(path, endpoint));
      try {
        expect((await client.listPrompts()).prompts.map((prompt) => prompt.name), path).toEqual(MCP_PROMPT_SPECS.map((spec) => spec.name));
        const prompt = await client.getPrompt({ name: 'review-pr', arguments: { repositoryUrl: 'https://github.com/acme/app', pullRequest: '#9' } });
        expect((prompt.messages[0]!.content as { text: string }).text).toContain('prNumber 9');
        await expect(client.getPrompt({ name: 'review-pr', arguments: { repositoryUrl: 'not a url', pullRequest: '9' } })).rejects.toThrow();
      } finally {
        await client.close();
      }
    }
  });

  it('reads bounded context resources for an owned workspace through the session principal', async () => {
    const client = await connect(endpoint);
    try {
      expect((await client.listResourceTemplates()).resourceTemplates.map((template) => template.name)).toEqual(['workspace-summary', 'workspace-git-status', 'workspace-agents']);
      calls.length = 0;
      const summary = await client.readResource({ uri: contextResourceUri(OWNED, 'summary') });
      expect(summary.contents[0]).toMatchObject({ uri: contextResourceUri(OWNED, 'summary'), mimeType: 'application/json' });
      const parsed = JSON.parse((summary.contents[0] as { text: string }).text) as Record<string, unknown>;
      expect(parsed).toEqual({ workspace: { workspaceId: OWNED, status: 'ACTIVE', ref: 'main', repositoryUrl: 'https://github.com/acme/app' }, repositories: [] });
      const git = JSON.parse((await client.readResource({ uri: contextResourceUri(OWNED, 'git-status') })).contents[0]!.text as string) as Record<string, unknown>;
      expect(git).toMatchObject({ branch: 'main', counts: { unstaged: 1 }, diff: { unstaged: { bytes: 7 }, staged: { bytes: 7 } } });
      const agents = JSON.parse((await client.readResource({ uri: contextResourceUri(OWNED, 'agents') })).contents[0]!.text as string) as Record<string, unknown>;
      expect(agents).toEqual({ workspaceId: OWNED, agents: [{ agentId: 'agt_1', status: 'SUCCEEDED' }], more: false });
      const principals = new Set(calls.map((call) => JSON.stringify(call.principal)));
      expect(principals.size).toBe(1);
      expect([...principals][0]).not.toBe('null');
    } finally {
      await client.close();
    }
  });

  it('refuses a workspace the principal does not own and stops before any further read', async () => {
    const client = await connect(endpoint);
    try {
      calls.length = 0;
      await expect(client.readResource({ uri: contextResourceUri(FOREIGN, 'git-status') })).rejects.toThrow('Resource not found');
      expect(calls.map((call) => [call.operation, call.workspaceId])).toEqual([['workspace_status', FOREIGN]]);
    } finally {
      await client.close();
    }
  });

  it('refuses unauthenticated MCP requests before any prompt or resource is served', async () => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: contextResourceUri(OWNED, 'summary') } })
    });
    expect(response.status).toBe(401);
  });
});
