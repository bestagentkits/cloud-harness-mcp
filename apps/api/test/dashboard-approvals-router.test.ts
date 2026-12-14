import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApprovalItemSchema,
  type ApprovalFeedRunnerRequest,
  type ApprovalFeedRunnerResponse,
  type ApiConfig,
  type RunnerPrincipalSelector,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { createDashboardRouter } from '../src/dashboard-router.js';
import type { DashboardRunnerClient } from '../src/dashboard-types.js';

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

const approvalId = `apv_${'a'.repeat(32)}`;
const otherId = `apv_${'f'.repeat(32)}`;
const digest = 'b'.repeat(64);
const weakeningDigest = 'c'.repeat(64);
const at = '2026-12-06T00:00:00.000Z';
const item = ApprovalItemSchema.parse({
  approvalId, kind: 'agent_action', state: 'PENDING', title: 'Agent action', summary: 'test held by a project rule',
  subject: { type: 'agent', id: `agent_${'d'.repeat(24)}` }, workspaceId: `ws_${'e'.repeat(24)}`, decidable: true, digest,
  dashboardUrl: '/dashboard/approvals', createdAt: at, expiresAt: '2026-12-06T01:00:00.000Z', decidedAt: null, rememberable: true, risk: null
});
const preview = {
  approvalId, scope: 'project', projectId: `prj_${'1'.repeat(32)}`, changes: [{ path: 'rules.test', before: null, after: 'allow' }],
  weakenings: ['allows test without approval'], weakeningDigest, expectedVersion: 2, scopeWarning: 'Every test action in this project will run without approval.'
};
const dataFor: Record<string, unknown> = {
  approval_feed_list: { items: [item], nextCursor: null },
  approval_feed_get: { item },
  approval_feed_decide: { item: { ...item, state: 'APPROVED', decidedAt: at, decidable: false }, rememberedRevisionId: null },
  approval_remember_preview: preview
};

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; json: any };
let server: Server;
let port: number;
let requests: ApprovalFeedRunnerRequest[];
let nextReply: ((request: ApprovalFeedRunnerRequest) => ApprovalFeedRunnerResponse) | undefined;

async function listen(client: DashboardRunnerClient): Promise<void> {
  const app = express();
  app.use((request: any, _response, next) => { request.auth = { token: 'cloudflare-access', clientId: 'operator', scopes: [], extra: { principal } }; next(); });
  app.use('/dashboard', createDashboardRouter(config, client));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  port = address.port;
}

const unused = async (): Promise<RunnerResponse> => ({ ok: true, message: 'ok', truncated: false, data: {} });

beforeEach(async () => {
  requests = [];
  nextReply = undefined;
  await listen({
    call: vi.fn(unused),
    callInternal: vi.fn(unused),
    callApprovalFeed: vi.fn(async (request: ApprovalFeedRunnerRequest): Promise<ApprovalFeedRunnerResponse> => {
      requests.push(request);
      return nextReply ? nextReply(request) : { ok: true, data: dataFor[request.operation] };
    })
  });
});

afterEach(async () => await new Promise<void>((resolve) => server.close(() => resolve())));

function send(path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: 'dashboard.example', ...options.headers };
    if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body));
    const request = httpRequest({ hostname: '127.0.0.1', port, path: `/dashboard${path}`, method: options.method ?? 'GET', headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, json });
      });
    });
    request.on('error', reject);
    request.end(options.body);
  });
}

async function mutationHeaders(): Promise<Record<string, string>> {
  const session = await send('/api/v1/session');
  const cookie = String((session.headers['set-cookie'] as string[] | undefined)?.[0]).split(';', 1)[0]!;
  return { origin: 'https://dashboard.example', cookie, 'content-type': 'application/json', 'x-csrf-token': session.json.csrfToken };
}

const decide = (headers: Record<string, string>, body: unknown = { decision: 'approve', digest }, id = approvalId) =>
  send(`/api/v1/approvals/${id}/decision`, { method: 'POST', headers, body: JSON.stringify(body) });
const rememberPreview = (headers: Record<string, string>, body: unknown = {}, id = approvalId) =>
  send(`/api/v1/approvals/${id}/remember-preview`, { method: 'POST', headers, body: JSON.stringify(body) });

describe('dashboard unified approvals BFF', () => {
  it('maps the read routes to their runner operations with the session principal', async () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['/api/v1/approvals', 'approval_feed_list', { limit: 50 }],
      ['/api/v1/approvals?state=PENDING&kind=agent_action&limit=10&cursor=abc_1', 'approval_feed_list', { state: 'PENDING', kind: 'agent_action', limit: 10, cursor: 'abc_1' }],
      [`/api/v1/approvals/${approvalId}`, 'approval_feed_get', { approvalId }]
    ];
    for (const [path, operation, input] of cases) {
      const response = await send(path);
      expect(response.status, path).toBe(200);
      expect(response.json.data, path).toEqual(dataFor[operation]);
      expect(requests.at(-1), path).toEqual({ version: 1, principal, operation, input });
    }
  });

  it('passes the owner-only agent action detail through and refuses an unbounded one', async () => {
    const detail = {
      kind: 'agent_action', actionClass: 'test', repository: 'acme/widgets', branch: null, command: ['npm', 'test'], commandTokenCount: 2,
      paths: ['src/a.ts'], pathCount: 1, payloadHash: digest, diff: { files: 1, additions: 3, deletions: 1 }
    };
    nextReply = () => ({ ok: true, data: { item, detail } });
    const shown = await send(`/api/v1/approvals/${approvalId}`);
    expect(shown.status).toBe(200);
    expect(shown.json.data).toEqual({ item, detail });
    nextReply = () => ({ ok: true, data: { item, detail: { ...detail, command: Array.from({ length: 33 }, () => 'x') } } });
    expect((await send(`/api/v1/approvals/${approvalId}`)).status).toBe(503);
    nextReply = () => ({ ok: true, data: { item, detail: { ...detail, content: 'file body' } } });
    expect((await send(`/api/v1/approvals/${approvalId}`)).status).toBe(503);
  });

  it('forwards a decision behind CSRF with the reviewed digest and the session principal', async () => {
    const headers = await mutationHeaders();
    const response = await decide(headers);
    expect(response.status).toBe(200);
    expect(response.json.data).toEqual(dataFor.approval_feed_decide);
    expect(requests.at(-1)).toEqual({ version: 1, principal, operation: 'approval_feed_decide', input: { approvalId, decision: 'approve', digest } });
    const before = requests.length;
    // A body cannot pick a principal, aim at another approval or skip the digest.
    expect((await decide(headers, { decision: 'approve', digest, principal: { kind: 'owner', ownerId: 'x' } })).status).toBe(400);
    expect(await decide(headers, { decision: 'approve', digest, approvalId: otherId })).toMatchObject({ status: 400, json: { error: 'path_id_mismatch' } });
    expect((await decide(headers, { decision: 'approve' })).status).toBe(400);
    expect((await decide(headers, { decision: 'maybe', digest })).status).toBe(400);
    expect((await decide(headers, undefined, 'apv_short')).status).toBe(400);
    expect(requests).toHaveLength(before);
  });

  it('remembers only with the previewed version and weakening digest, never with a client patch', async () => {
    const headers = await mutationHeaders();
    const shown = await rememberPreview(headers);
    expect(shown).toMatchObject({ status: 200, json: { data: preview } });
    expect(requests.at(-1)).toEqual({ version: 1, principal, operation: 'approval_remember_preview', input: { approvalId } });
    const remember = { expectedVersion: preview.expectedVersion, weakeningDigest };
    expect((await decide(headers, { decision: 'approve', digest, remember })).status).toBe(200);
    expect(requests.at(-1)?.input).toEqual({ approvalId, decision: 'approve', digest, remember });
    const before = requests.length;
    expect((await decide(headers, { decision: 'approve', digest, remember: { expectedVersion: 2 } })).status).toBe(400);
    expect((await decide(headers, { decision: 'approve', digest, remember: { ...remember, document: { version: 1, rules: { test: 'allow' } } } })).status).toBe(400);
    expect((await decide(headers, { decision: 'approve', digest, remember: { ...remember, weakeningDigest: 'short' } })).status).toBe(400);
    expect((await rememberPreview(headers, { changes: [] })).status).toBe(400);
    expect(requests).toHaveLength(before);
  });

  it('refuses a decision or preview without CSRF or Origin before reaching the runner', async () => {
    const headers = await mutationHeaders();
    expect((await decide({ ...headers, 'x-csrf-token': 'wrong' })).status).toBe(403);
    expect((await rememberPreview({ ...headers, 'x-csrf-token': 'wrong' })).status).toBe(403);
    const { origin: _origin, ...withoutOrigin } = headers;
    void _origin;
    expect((await decide(withoutOrigin)).status).toBe(403);
    expect((await decide({ ...headers, origin: 'https://evil.example' })).status).toBe(403);
    expect(requests).toHaveLength(0);
  });

  it('maps typed refusals, and another principal\'s approval reads as not found', async () => {
    const headers = await mutationHeaders();
    const cases: Array<[string, number]> = [
      ['APPROVAL_NOT_FOUND', 404], ['APPROVAL_ALREADY_DECIDED', 409], ['APPROVAL_STALE', 409], ['APPROVAL_NOT_DECIDABLE', 409],
      ['APPROVAL_EXPIRED', 410], ['REMEMBER_NOT_ALLOWED', 422], ['CONFLICT', 409], ['CONFIRMATION_REQUIRED', 428], ['FEATURE_DISABLED', 503]
    ];
    for (const [code, status] of cases) {
      nextReply = () => ({ ok: false, error: { code: code as never, message: `refused: ${code}` } });
      const response = await decide(headers);
      expect(response, code).toMatchObject({ status, json: { error: code.toLowerCase(), message: `refused: ${code}` } });
    }
    nextReply = () => ({ ok: false, error: { code: 'INTERNAL', message: 'database path /var/lib/x leaked' } });
    expect(await send('/api/v1/approvals')).toMatchObject({ status: 503, json: { error: 'internal', message: 'Approvals are temporarily unavailable.' } });
    nextReply = () => ({ ok: true, data: { items: 'nope' } });
    expect((await send('/api/v1/approvals')).status).toBe(503);
    // An item that is not in the strict projection (an extra field such as a command) is never passed on.
    nextReply = () => ({ ok: true, data: { item: { ...item, command: 'rm -rf /' } } });
    expect((await send(`/api/v1/approvals/${approvalId}`)).status).toBe(503);
  });

  it('rejects malformed list input locally and answers 503 without feed support', async () => {
    expect((await send('/api/v1/approvals?limit=1000')).status).toBe(400);
    expect((await send('/api/v1/approvals?state=REVOKED')).status).toBe(400);
    expect((await send('/api/v1/approvals?kind=secret')).status).toBe(400);
    expect((await send('/api/v1/approvals/not-an-id')).status).toBe(400);
    expect(requests).toHaveLength(0);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await listen({ call: vi.fn(unused), callInternal: vi.fn(unused) });
    expect((await send('/api/v1/approvals')).status).toBe(503);
  });
});
