import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
import { createDashboardRouter } from '../src/dashboard-router.js';
import type { DashboardRunnerClient } from '../src/dashboard-types.js';

// The Dashboard's "Run Pi agent" route is a thin BFF over `agent_spawn`: the session cookie and CSRF
// header gate it, the URL names the workspace, the body is the strict contract, and every admission
// decision (network posture, ACTIVE profile, operations and budget ceilings) stays in the runner.

const owner: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'operator' };
const intruder: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'someone-else' };
const config: ApiConfig = {
  host: '127.0.0.1', port: 3000, authMode: 'cloudflare-access', ownerId: 'owner',
  accessIssuer: 'https://team.cloudflareaccess.com', accessAudience: 'audience',
  accessJwksUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs', runnerUrl: 'http://runner:3001',
  apiKeyAuthEnabled: false, runnerToken: 'runner-token-that-is-longer-than-32-characters', publicHosts: ['dashboard.example'],
  allowedOrigins: ['https://dashboard.example'], requestTimeoutMs: 2_000, maxBodyBytes: 65_536,
  mcpGatewayTimeoutMs: 30_000, mcpGatewayMaxResponseBytes: 262_144, mcpGatewayMaxToolsPerServer: 500,
  mcpGatewayMaxSchemaBytes: 65_536, mcpGatewayMaxCatalogBytes: 2_097_152, mcpGatewayMaxTraceRows: 20_000,
  mcpGatewayMaxConnections: 32, mcpGatewayAllowInsecureHttp: false, mcpGatewayAllowPrivateEndpoints: false
};

const ws = `ws_${'a'.repeat(24)}`;
const agentId = `agent_${'b'.repeat(24)}`;
const path = `/api/v1/workspaces/${ws}/agents`;
const validBody = {
  prompt: 'Summarise the README.',
  profileId: 'coding-fast',
  proxyOperations: ['files_list', 'files_read'],
  idempotencyKey: 'dashboard-spawn-0001',
  ttlSeconds: 600,
  maxCostMicros: 2_000_000
};

let httpServer: Server;
let port: number;
let calls: Array<{ operation: string; input: Record<string, unknown>; principal: RunnerPrincipalSelector }>;
let reply: RunnerResponse;

beforeEach(async () => {
  calls = [];
  reply = { ok: true, message: 'Agent spawn accepted', truncated: false, data: { agentId, status: 'SPAWNING', generation: 1, replayed: false, ownerId: 'principal-secret' } };
  const call = async (operation: string, input: Record<string, unknown>, principal: RunnerPrincipalSelector): Promise<RunnerResponse> => {
    calls.push({ operation, input, principal });
    return reply;
  };
  const runner: DashboardRunnerClient = { call: vi.fn(call), callInternal: vi.fn(call) } as unknown as DashboardRunnerClient;
  const app = express();
  app.use((request: any, _response, next) => {
    const header = request.headers['x-test-principal'];
    const selected = header === 'none' ? undefined : header === 'intruder' ? intruder : owner;
    if (selected) request.auth = { token: 'cloudflare-access', clientId: 'operator', scopes: [], extra: { principal: selected } };
    next();
  });
  app.use('/dashboard', createDashboardRouter(config, runner));
  httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const address = httpServer.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  port = address.port;
});

afterEach(async () => await new Promise<void>((resolve) => httpServer.close(() => resolve())));

function send(target: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: Record<string, unknown>; json: any }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path: `/dashboard${target}`, method: options.method ?? 'GET', headers: { host: 'dashboard.example', ...options.headers, ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}) } }, (response) => {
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

async function spawn(body: unknown, extraHeaders: Record<string, string> = {}) {
  const headers = { ...(await mutationHeaders()), ...extraHeaders };
  return await send(path, { method: 'POST', headers, body: JSON.stringify(body) });
}

describe('dashboard agent spawn route', () => {
  it('forwards the contract body to agent_spawn with the path workspace and the session principal', async () => {
    const response = await spawn(validBody);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.operation).toBe('agent_spawn');
    expect(calls[0]!.principal).toEqual(owner);
    // The contract defaults fill the omitted caps; nothing else is added, least of all operations.
    expect(calls[0]!.input).toEqual({
      ...validBody, workspaceId: ws,
      maxOutputBytes: 262_144, maxInputTokens: 200_000, maxOutputTokens: 32_000
    });
    // Only the spawn acknowledgement leaves the BFF.
    expect(response.json).toEqual({ data: { agentId, status: 'SPAWNING', generation: 1, replayed: false }, truncated: false });
  });

  it('passes a replayed acknowledgement through so a retried submission lands on the same agent', async () => {
    reply = { ok: true, message: 'Agent spawn replayed', truncated: false, data: { agentId, status: 'RUNNING', generation: 1, replayed: true } };
    const response = await spawn(validBody);
    expect(response.json.data).toEqual({ agentId, status: 'RUNNING', generation: 1, replayed: true });
  });

  it('refuses a request without the CSRF header or session cookie before the runner sees it', async () => {
    const headers = await mutationHeaders();
    const { 'x-csrf-token': _token, ...withoutToken } = headers;
    void _token;
    const noToken = await send(path, { method: 'POST', headers: withoutToken, body: JSON.stringify(validBody) });
    expect(noToken.status).toBe(403);
    const { cookie: _cookie, ...withoutCookie } = headers;
    void _cookie;
    const noCookie = await send(path, { method: 'POST', headers: withoutCookie, body: JSON.stringify(validBody) });
    expect(noCookie.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('refuses a foreign or missing Origin with a valid session and CSRF header before the runner sees it', async () => {
    const foreign = await spawn(validBody, { origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    const { origin: _origin, ...withoutOrigin } = await mutationHeaders();
    void _origin;
    const missing = await send(path, { method: 'POST', headers: withoutOrigin, body: JSON.stringify(validBody) });
    expect(missing.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('refuses another principal riding the owner session, and a request with no principal', async () => {
    const intruding = await spawn(validBody, { 'x-test-principal': 'intruder' });
    expect(intruding.status).toBe(401);
    const anonymous = await spawn(validBody, { 'x-test-principal': 'none' });
    expect(anonymous.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('refuses a body that names a different workspace than the URL', async () => {
    const response = await spawn({ ...validBody, workspaceId: `ws_${'c'.repeat(24)}` });
    expect(response.status).toBe(400);
    expect(response.json.error).toBe('path_id_mismatch');
    expect(calls).toEqual([]);
  });

  it.each([
    ['no proxy operations', { ...validBody, proxyOperations: undefined }],
    ['an empty operation list', { ...validBody, proxyOperations: [] }],
    ['an operation agents cannot hold', { ...validBody, proxyOperations: ['files_read', 'bash'] }],
    ['a repeated operation', { ...validBody, proxyOperations: ['files_read', 'files_read'] }],
    ['no idempotency key', { ...validBody, idempotencyKey: undefined }],
    ['an empty prompt', { ...validBody, prompt: '' }],
    ['a cost cap above the contract bound', { ...validBody, maxCostMicros: 1_000_000_001 }],
    ['a TTL below the contract bound', { ...validBody, ttlSeconds: 5 }],
    ['an unknown field', { ...validBody, ownerId: 'someone-else' }],
    ['a parent agent', { ...validBody, parentAgentId: 'agent_0123456789abcdef0123' }],
    ['a continuation', { ...validBody, continueFrom: 'agent_0123456789abcdef0123' }],
    ['a capability preset', { ...validBody, preset: 'full-autonomy' }],
    ['a ship request', { ...validBody, ship: { verifyCommand: 'npm test', baseBranch: 'main' } }],
    ['an unknown engine', { ...validBody, runtime: 'gpt-engineer' }],
    ['a malformed account connection id', { ...validBody, runtime: 'codex', accountConnectionId: 'cred_0123456789abcdef0123' }],
    ['a repository-context override', { ...validBody, repositoryContext: 'all' }],
    ['a mission root', { ...validBody, mission: { goal: 'ship it' } }],
    ['an isolation choice', { ...validBody, isolation: 'worktree' }],
    ['a project', { ...validBody, projectId: 'prj_0123456789abcdef0123' }],
    ['an environment', { ...validBody, environmentId: 'env_0123456789abcdef0123' }],
    ['a dependency bootstrap', { ...validBody, dependencyBootstrap: true }],
    ['an output byte bound', { ...validBody, maxOutputBytes: 1024 }]
  ])('refuses %s before the runner sees it', async (_label, body) => {
    const response = await spawn(body);
    expect(response.status).toBe(400);
    expect(response.json.error).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it('projects a run record as its version, revision, mode and opaque account only', async () => {
    const connection = `acct_${'d'.repeat(24)}`;
    reply = { ok: true, message: 'Agent status', truncated: false, data: {
      agentId, workspaceId: ws, status: 'RUNNING', generation: 1, ownerId: 'principal-secret', runtime: 'codex',
      runRecord: { runtime: 'codex', cliVersion: '0.178.0', adapterRevision: 2, credentialMode: 'native-subscription', accountConnectionId: connection, homePath: '/var/lib/secret-home', ownerId: 'principal-secret' }
    } };
    const response = await send(`/api/v1/agents/${agentId}`);
    expect(response.status).toBe(200);
    expect(calls[0]!.operation).toBe('agent_status');
    expect(response.json.data.runtime).toBe('codex');
    expect(response.json.data.runRecord).toEqual({ runtime: 'codex', cliVersion: '0.178.0', adapterRevision: 2, credentialMode: 'native-subscription', accountConnectionId: connection });
    expect(JSON.stringify(response.json)).not.toMatch(/secret/);
  });

  it('forwards the chosen engine and runtime account, leaving their admission to the runner', async () => {
    const accountConnectionId = `acct_${'c'.repeat(24)}`;
    const response = await spawn({ ...validBody, runtime: 'codex', accountConnectionId });
    expect(response.status).toBeLessThan(400);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.operation).toBe('agent_spawn');
    expect(calls[0]!.input).toMatchObject({ runtime: 'codex', accountConnectionId, workspaceId: ws });
  });

  it('passes a runtime account refusal through with the account reason', async () => {
    const message = 'AUTH_REQUIRED: the runtime account is not signed in';
    reply = { ok: false, message: 'refused', truncated: false, error: { code: 'AUTHORIZATION_REQUIRED', message, retryable: false } };
    const response = await spawn({ ...validBody, runtime: 'codex', accountConnectionId: `acct_${'c'.repeat(24)}` });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.json.message).toBe(message);
  });

  it('leaves the profile choice to the runner when the body names none, so the owner default applies', async () => {
    const response = await spawn({ ...validBody, profileId: undefined });
    expect(response.status).toBeLessThan(400);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).not.toHaveProperty('profileId');
  });

  it('passes a runner admission refusal through with its remedy and no expansion of what was asked', async () => {
    reply = { ok: false, message: 'refused', truncated: false, error: { code: 'INVALID_INPUT', message: 'requested proxy operation exceeds the selected profile', retryable: false } };
    const response = await spawn({ ...validBody, proxyOperations: ['files_read', 'files_write'] });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({ error: 'invalid_input', message: 'requested proxy operation exceeds the selected profile' });
    expect(calls[0]!.input.proxyOperations).toEqual(['files_read', 'files_write']);
  });

  it('passes the network-posture refusal through as a conflict that names the remedy', async () => {
    const message = 'agents require a network-disabled workspace; open a separate workspace with networkProfile "network-none"';
    reply = { ok: false, message: 'refused', truncated: false, error: { code: 'CONFLICT', message, retryable: false } };
    const response = await spawn(validBody);
    expect(response.status).toBe(409);
    expect(response.json).toEqual({ error: 'conflict', message });
  });

  it('keeps gateway and internal failure detail out of the browser', async () => {
    reply = { ok: false, message: 'refused', truncated: false, error: { code: 'UNAVAILABLE', message: 'model gateway reconciliation failed: connect ECONNREFUSED 10.0.0.7:3210', retryable: true } };
    const unavailable = await spawn(validBody);
    expect(unavailable.status).toBe(503);
    expect(unavailable.json.message).toBe('The agent runtime or model gateway is temporarily unavailable. Retry with the same request.');
    expect(JSON.stringify(unavailable.json)).not.toContain('10.0.0.7');

    reply = { ok: false, message: 'refused', truncated: false, error: { code: 'INTERNAL_ERROR', message: 'persisted active agent count exceeds configured workspace capacity', retryable: false } };
    const internal = await spawn(validBody);
    expect(internal.status).toBe(500);
    expect(internal.json).toEqual({ error: 'internal_error', message: 'The agent could not be started.' });
  });

  it('reports a missing or foreign workspace as not found', async () => {
    reply = { ok: false, message: 'refused', truncated: false, error: { code: 'NOT_FOUND', message: 'workspace was not found', retryable: false } };
    const response = await spawn(validBody);
    expect(response.status).toBe(404);
  });
});
