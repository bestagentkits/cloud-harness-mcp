import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
import { createDashboardRouter, DASHBOARD_MISSION_EDIT_OPERATIONS, DASHBOARD_MISSION_READ_OPERATIONS } from '../src/dashboard-router.js';
import type { DashboardRunnerClient } from '../src/dashboard-types.js';

// The Dashboard assistant starts a mission through one BFF route. It accepts only a root mission in
// the path's workspace, behind the session cookie, CSRF token and Origin check of every mutation.

const principal: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'operator' };
const config = {
  host: '127.0.0.1', port: 3000, authMode: 'cloudflare-access', ownerId: 'owner',
  accessIssuer: 'https://team.cloudflareaccess.com', accessAudience: 'audience',
  accessJwksUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs', runnerUrl: 'http://runner:3001',
  runnerToken: 'runner-token-that-is-longer-than-32-characters', publicHosts: ['dashboard.example'],
  allowedOrigins: ['https://dashboard.example'], requestTimeoutMs: 2_000, maxBodyBytes: 65_536,
  mcpGatewayTimeoutMs: 30_000, mcpGatewayMaxResponseBytes: 262_144, mcpGatewayMaxToolsPerServer: 500,
  mcpGatewayMaxSchemaBytes: 65_536, mcpGatewayMaxCatalogBytes: 2_097_152, mcpGatewayMaxTraceRows: 20_000,
  mcpGatewayMaxConnections: 32, mcpGatewayAllowInsecureHttp: false, mcpGatewayAllowPrivateEndpoints: false,
  apiKeyAuthEnabled: false, automationsEnabled: false
} as ApiConfig;

const ws = `ws_${'a'.repeat(24)}`;
const agentId = `agent_${'b'.repeat(24)}`;
const budget = { maxCostMicros: 20_000_000, maxInputTokens: 2_000_000, maxOutputTokens: 200_000, maxDurationSeconds: 3_600, maxConcurrentChildren: 4 };
const body = {
  prompt: 'Fix the flaky test and explain the cause.',
  idempotencyKey: 'dashboard-mission-0001',
  proxyOperations: [...DASHBOARD_MISSION_READ_OPERATIONS],
  mission: { budget },
  ttlSeconds: 3_600,
  maxCostMicros: 5_000_000
};

let server: Server;
let port: number;
let calls: Array<{ operation: string; input: Record<string, unknown> }>;
let reply: RunnerResponse;

beforeEach(async () => {
  calls = [];
  reply = { ok: true, message: 'ok', truncated: false, data: { agentId, status: 'STARTING', generation: 1, replayed: false, internal: 'never shown' } };
  const call = vi.fn(async (operation: string, input: Record<string, unknown>) => { calls.push({ operation, input }); return reply; });
  const runner: DashboardRunnerClient = { call: call as never, callInternal: call as never };
  const app = express();
  app.use((request: any, _response, next) => { request.auth = { token: 'cloudflare-access', clientId: 'operator', scopes: [], extra: { principal } }; next(); });
  app.use('/dashboard', createDashboardRouter(config, runner));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  port = address.port;
});

afterEach(async () => await new Promise<void>((resolve) => server.close(() => resolve())));

function send(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; json: any }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path: `/dashboard${path}`, method: options.method ?? 'GET', headers: { host: 'dashboard.example', ...options.headers, ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode ?? 0, headers: response.headers, json: text ? JSON.parse(text) : undefined });
      });
    });
    request.on('error', reject); request.end(options.body);
  });
}

async function mutationHeaders(): Promise<Record<string, string>> {
  const session = await send('/api/v1/session');
  const cookie = String((session.headers['set-cookie'] as string[])[0]).split(';', 1)[0];
  return { origin: 'https://dashboard.example', cookie, 'content-type': 'application/json', 'x-csrf-token': session.json.csrfToken };
}

const start = async (headers: Record<string, string>, payload: unknown = body) =>
  await send(`/api/v1/workspaces/${ws}/missions`, { method: 'POST', headers, body: JSON.stringify(payload) });

describe('dashboard mission start route', () => {
  it('forwards a root mission spawn in the path workspace and projects only the spawn summary', async () => {
    const reply = await start(await mutationHeaders());
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({ data: { agentId, status: 'STARTING', generation: 1, replayed: false }, truncated: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.operation).toBe('agent_spawn');
    expect(calls[0]!.input).toMatchObject({ ...body, workspaceId: ws });
    for (const key of ['parentAgentId', 'continueFrom', 'preset', 'ship', 'remediate', 'projectId']) expect(calls[0]!.input).not.toHaveProperty(key);
  });

  it('refuses a start without CSRF, with a foreign or missing Origin, or without a session, before the runner', async () => {
    const headers = await mutationHeaders();
    expect((await start({ ...headers, 'x-csrf-token': 'wrong' })).status).toBe(403);
    const { 'x-csrf-token': _csrf, ...withoutCsrf } = headers;
    void _csrf;
    expect((await start(withoutCsrf)).status).toBe(403);
    expect((await start({ ...headers, origin: 'https://evil.example' })).status).toBe(403);
    const { origin: _origin, ...withoutOrigin } = headers;
    void _origin;
    expect((await start(withoutOrigin)).status).toBe(403);
    const { cookie: _cookie, ...withoutCookie } = headers;
    void _cookie;
    expect([401, 403]).toContain((await start(withoutCookie)).status);
    expect(calls).toEqual([]);
  });

  it.each([
    ['parentAgentId', `agent_${'c'.repeat(24)}`],
    ['continueFrom', `agent_${'c'.repeat(24)}`],
    ['preset', 'full-autonomy'],
    ['ship', { baseBranch: 'main' }],
    ['remediate', { runId: 'run' }],
    ['projectId', `prj_${'1'.repeat(32)}`],
    ['isolation', 'worktree']
  ])('refuses a body that sets %s', async (key, value) => {
    const reply = await start(await mutationHeaders(), { ...body, [key]: value });
    expect(reply.status).toBe(400);
    expect(reply.json.error).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it('refuses a start without a mission budget or with an invalid one', async () => {
    const headers = await mutationHeaders();
    const { mission: _mission, ...noMission } = body;
    void _mission;
    expect((await start(headers, noMission)).status).toBe(400);
    expect((await start(headers, { ...body, mission: { budget: { ...budget, maxConcurrentChildren: 99 } } })).status).toBe(400);
    expect((await start(headers, { ...body, proxyOperations: [] })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('accepts only the read or the edit operation set the Dashboard offers', async () => {
    const headers = await mutationHeaders();
    const edit = [...DASHBOARD_MISSION_EDIT_OPERATIONS].reverse();
    expect((await start(headers, { ...body, proxyOperations: edit })).status).toBe(200);
    for (const operations of [
      [...DASHBOARD_MISSION_READ_OPERATIONS, 'git_push'],
      [...DASHBOARD_MISSION_READ_OPERATIONS, 'files_write'],
      DASHBOARD_MISSION_READ_OPERATIONS.slice(1),
      [...DASHBOARD_MISSION_READ_OPERATIONS.slice(1), 'files_list', 'files_list'],
      [...DASHBOARD_MISSION_EDIT_OPERATIONS, 'github_action'],
      'files_list'
    ]) {
      const reply = await start(headers, { ...body, proxyOperations: operations });
      expect(reply.status).toBe(400);
      expect(reply.json.error).toBe('invalid_request');
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input.proxyOperations).toEqual(edit);
  });

  it('refuses a body that names another workspace', async () => {
    const reply = await start(await mutationHeaders(), { ...body, workspaceId: `ws_${'z'.repeat(24)}` });
    expect(reply.status).toBe(400);
    expect(reply.json.error).toBe('path_id_mismatch');
    expect(calls).toEqual([]);
  });

  it('passes a runner refusal through without starting anything else', async () => {
    reply = { ok: false, message: 'autonomy is off', truncated: false, error: { code: 'FEATURE_DISABLED', message: 'autonomy is off', retryable: false } } as RunnerResponse;
    const response = await start(await mutationHeaders());
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(1);
  });
});
