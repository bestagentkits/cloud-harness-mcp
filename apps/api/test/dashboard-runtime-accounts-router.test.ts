import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
import { createDashboardRouter } from '../src/dashboard-router.js';
import type { DashboardRunnerClient } from '../src/dashboard-types.js';

const principal: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'operator' };
const config: ApiConfig = {
  host: '127.0.0.1', port: 3000, authMode: 'cloudflare-access', ownerId: 'owner',
  accessIssuer: 'https://team.cloudflareaccess.com', accessAudience: 'audience',
  accessJwksUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs', runnerUrl: 'http://runner:3001',
  apiKeyAuthEnabled: true, apiKeyGatewayAccessAudience: 'api-key-audience',
  apiKeyGatewayServiceSubject: 'cf-service:d29ya2Vy', apiKeyGatewayPublicUrl: 'https://api.example/mcp',
  runnerToken: 'runner-token-that-is-longer-than-32-characters', publicHosts: ['dashboard.example'],
  allowedOrigins: ['https://dashboard.example'], requestTimeoutMs: 2_000, maxBodyBytes: 65_536,
  mcpGatewayTimeoutMs: 30_000, mcpGatewayMaxResponseBytes: 262_144, mcpGatewayMaxToolsPerServer: 500,
  mcpGatewayMaxSchemaBytes: 65_536, mcpGatewayMaxCatalogBytes: 2_097_152, mcpGatewayMaxTraceRows: 20_000,
  mcpGatewayMaxConnections: 32, mcpGatewayAllowInsecureHttp: false, mcpGatewayAllowPrivateEndpoints: false
};

const CONNECTION = `acct_${'a'.repeat(24)}`;
const CREDENTIAL = `cred_${'c'.repeat(24)}`;
const SIGN_IN = `signin_${'s'.repeat(24)}`;
const LEAK = 'sk-leaked-key-must-not-reach-the-browser';
const account = {
  connectionId: CONNECTION, provider: 'openai', runtimeKinds: ['codex'], authMode: 'native-subscription', credentialId: null,
  status: 'auth_required', grantRevision: 1, lastVerifiedAt: null, displayLabel: 'Plus', createdAt: 1, updatedAt: 1,
  // A runner field outside the projection never reaches the browser.
  ownership: { kind: 'personal', principalId: 'user-1' }, apiKey: LEAK
};
const signIn = {
  signInId: SIGN_IN, connectionId: CONNECTION, runtime: 'codex', state: 'awaiting_user',
  verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345', failure: null,
  startedAt: 1, expiresAt: 900_001, updatedAt: 2, token: LEAK
};

const quotaWindow = {
  scope: 'account', model: null, windowType: 'rolling', windowSeconds: 18_000, used: null, remaining: 0, unit: 'percent', resetAt: 5_000,
  source: 'response-headers', observedAt: 4_000, freshness: 'fresh', confidence: 'high', exhausted: true, connectionId: CONNECTION, raw: LEAK
};
const health = {
  tracking: true,
  accounts: [{
    connectionId: CONNECTION, standing: 'QUOTA_EXHAUSTED', cooldownUntil: 3_000,
    // The breaker key and last failing run are runner-only; a stray field never reaches the browser.
    circuit: { state: 'open', failures: 3, openUntil: 6_000, key: 'user-1\u0000openai', lastRun: LEAK },
    quota: [quotaWindow], ownerId: 'user-1'
  }]
};

type Reply = { status: number; text: string; json: Record<string, unknown> };
let server: Server;
let port: number;
let calls: Array<{ operation: string; input: Record<string, unknown>; principal: RunnerPrincipalSelector }>;

beforeEach(async () => {
  calls = [];
  const runner: DashboardRunnerClient = {
    call: vi.fn(),
    callInternal: vi.fn(async (operation, input, selected): Promise<RunnerResponse> => {
      calls.push({ operation, input, principal: selected });
      const ok = (data: unknown): RunnerResponse => ({ ok: true, message: 'ok', truncated: false, data });
      switch (operation) {
        case 'runtime_account_list': return ok({ accounts: [account], nativeSignIn: { codex: 'available', 'claude-code': 'unsupported', extra: LEAK }, signIns: [signIn], health });
        case 'agent_launch_options': return ok({
          runtimes: [{ runtime: 'codex', enabled: true, available: false, unavailableReason: 'unsupported-version', cliVersion: '0.1.0', supportedVersions: { min: '0.170.0', maxExclusive: '0.180.0' }, adapterRevision: 2, modelApis: ['openai-responses'], reason: LEAK, image: LEAK }],
          nativeLogin: { codex: true, 'claude-code': false, extra: LEAK },
          accountAdmission: true,
          homeRoot: LEAK
        });
        case 'runtime_account_create': return ok({ account });
        case 'runtime_account_revoke': return ok({ account: { ...account, status: 'revoked', grantRevision: 2 }, cleanupPending: false });
        case 'runtime_account_delete':
          if (input.expectedGrantRevision === 9) {
            return { ok: false, message: 'stale', truncated: false, error: { code: 'CONFLICT', message: 'runtime account connection is at grant revision 2 but the change expected 9', retryable: false } };
          }
          return ok({ deleted: true });
        case 'runtime_account_signin_start':
        case 'runtime_account_signin_status':
        case 'runtime_account_signin_cancel': return ok({ signIn });
        default: return { ok: false, message: 'missing', truncated: false, error: { code: 'NOT_FOUND', message: 'runtime account connection was not found', retryable: false } };
      }
    }),
    callApiKeys: vi.fn()
  };
  const app = express();
  app.use((request: express.Request, _response, next) => {
    (request as unknown as { auth: Record<string, unknown> }).auth = { token: 'cloudflare-access', clientId: 'operator', scopes: [], extra: { principal } };
    next();
  });
  app.use('/dashboard', createDashboardRouter(config, runner));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  port = address.port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function request(path: string, options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  const session = await new Promise<{ token: string; cookie: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/dashboard/api/v1/session', method: 'GET', headers: { host: 'dashboard.example' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ token: JSON.parse(data).csrfToken, cookie: res.headers['set-cookie']?.[0] ?? '' }));
    });
    req.on('error', reject);
    req.end();
  });
  return await new Promise<Reply>((resolve, reject) => {
    const isMutation = !['GET', 'HEAD'].includes(options.method ?? 'GET');
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers: Record<string, string> = {
      host: 'dashboard.example', origin: 'https://dashboard.example', cookie: session.cookie,
      ...(isMutation ? { 'content-type': 'application/json', 'x-csrf-token': session.token } : {}),
      ...(body ? { 'content-length': String(Buffer.byteLength(body)) } : {}),
      ...options.headers
    };
    const req = httpRequest({ host: '127.0.0.1', port, path: `/dashboard/api/v1${path}`, method: options.method ?? 'GET', headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(data); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 500, text: data, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Dashboard runtime accounts routes', () => {
  it('lists accounts and sign-ins through the redacted projection only', async () => {
    const reply = await request('/runtime-accounts');
    expect(reply.status).toBe(200);
    expect(calls[0]).toMatchObject({ operation: 'runtime_account_list', input: {}, principal });
    expect(reply.text).not.toContain(LEAK);
    expect(reply.text).not.toContain('ownership');
    expect(reply.text).not.toContain('user-1');
    expect(reply.json.data).toMatchObject({
      accounts: [{ connectionId: CONNECTION, status: 'auth_required', grantRevision: 1 }],
      nativeSignIn: { codex: 'available', 'claude-code': 'unsupported' },
      signIns: [{ signInId: SIGN_IN, userCode: 'ABCD-12345' }]
    });
    const projectedWindow = Object.fromEntries(Object.entries(quotaWindow).filter(([key]) => key !== 'connectionId' && key !== 'raw'));
    expect((reply.json.data as { health: unknown }).health).toEqual({
      tracking: true,
      accounts: [{
        connectionId: CONNECTION, standing: 'QUOTA_EXHAUSTED', cooldownUntil: 3_000,
        circuit: { state: 'open', failures: 3, openUntil: 6_000 }, quota: [projectedWindow]
      }]
    });
  });

  it('reads the agent launch options through a projection that drops probe text and paths', async () => {
    const reply = await request('/agent-launch-options');
    expect(reply.status).toBe(200);
    expect(calls[0]).toMatchObject({ operation: 'agent_launch_options', input: {}, principal });
    expect(reply.text).not.toContain(LEAK);
    expect(reply.json.data).toEqual({
      runtimes: [{ runtime: 'codex', enabled: true, available: false, unavailableReason: 'unsupported-version', cliVersion: '0.1.0', supportedVersions: { min: '0.170.0', maxExclusive: '0.180.0' }, adapterRevision: 2, modelApis: ['openai-responses'] }],
      nativeLogin: { codex: true, 'claude-code': false },
      accountAdmission: true
    });
  });

  it('creates an API-key account by credential id and forwards no key', async () => {
    const reply = await request('/runtime-accounts', {
      method: 'POST', body: { authMode: 'api-key', credentialId: CREDENTIAL, runtimeKinds: ['codex'], displayLabel: 'Work key' }
    });
    expect(reply.status).toBe(200);
    expect(calls[0]).toMatchObject({ operation: 'runtime_account_create', input: { authMode: 'api-key', credentialId: CREDENTIAL } });
    expect(reply.text).not.toContain(LEAK);
  });

  it('refuses a raw key in the create body before reaching the runner', async () => {
    const reply = await request('/runtime-accounts', {
      method: 'POST', body: { authMode: 'api-key', credentialId: CREDENTIAL, runtimeKinds: ['codex'], displayLabel: 'Work key', apiKey: LEAK }
    });
    expect(reply.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('requires the CSRF header on every mutation', async () => {
    for (const [method, path, body] of [
      ['POST', '/runtime-accounts', { authMode: 'native-subscription', runtime: 'codex', displayLabel: 'Plus' }],
      ['POST', `/runtime-accounts/${CONNECTION}/revoke`, { expectedGrantRevision: 1 }],
      ['DELETE', `/runtime-accounts/${CONNECTION}`, { expectedGrantRevision: 1 }],
      ['POST', `/runtime-accounts/${CONNECTION}/sign-in`, {}],
      ['POST', `/runtime-account-sign-ins/${SIGN_IN}/cancel`, {}]
    ] as const) {
      const reply = await request(path, { method, body, headers: { 'x-csrf-token': 'wrong' } });
      expect(reply.status, `${method} ${path}`).toBe(403);
    }
    expect(calls).toHaveLength(0);
  });

  it('revokes and deletes fenced on the grant revision, with the path id', async () => {
    const revoked = await request(`/runtime-accounts/${CONNECTION}/revoke`, { method: 'POST', body: { expectedGrantRevision: 1 } });
    expect(revoked.status).toBe(200);
    expect(calls[0]).toMatchObject({ operation: 'runtime_account_revoke', input: { connectionId: CONNECTION, expectedGrantRevision: 1 } });
    expect(revoked.json.data).toMatchObject({ account: { status: 'revoked', grantRevision: 2 }, cleanupPending: false });
    const stale = await request(`/runtime-accounts/${CONNECTION}`, { method: 'DELETE', body: { expectedGrantRevision: 9 } });
    expect(stale.status).toBe(409);
    expect(stale.text).toContain('grant revision');
    const mismatch = await request(`/runtime-accounts/${CONNECTION}`, { method: 'DELETE', body: { connectionId: `acct_${'b'.repeat(24)}`, expectedGrantRevision: 1 } });
    expect(mismatch.status).toBe(400);
    const malformed = await request('/runtime-accounts/not-an-account/revoke', { method: 'POST', body: { expectedGrantRevision: 1 } });
    expect(malformed.status).toBe(400);
  });

  it('starts, reads and cancels a sign-in, relaying only the URL and code', async () => {
    const started = await request(`/runtime-accounts/${CONNECTION}/sign-in`, { method: 'POST', body: {} });
    expect(started.status).toBe(200);
    expect(calls[0]).toMatchObject({ operation: 'runtime_account_signin_start', input: { connectionId: CONNECTION } });
    expect(started.text).not.toContain(LEAK);
    const read = await request(`/runtime-account-sign-ins/${SIGN_IN}`);
    expect(calls[1]).toMatchObject({ operation: 'runtime_account_signin_status', input: { signInId: SIGN_IN } });
    expect(read.json.data).toMatchObject({ signIn: { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345' } });
    const cancelled = await request(`/runtime-account-sign-ins/${SIGN_IN}/cancel`, { method: 'POST', body: {} });
    expect(cancelled.status).toBe(200);
    expect(calls[2]).toMatchObject({ operation: 'runtime_account_signin_cancel', input: { signInId: SIGN_IN } });
  });
});
