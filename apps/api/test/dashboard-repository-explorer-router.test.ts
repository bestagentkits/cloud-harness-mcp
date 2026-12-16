import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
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

const SHA = 'a'.repeat(40);
const context = { provider: 'github', fullName: 'acme/widgets', repositoryUrl: 'https://github.com/acme/widgets.git', githubRepositoryId: 4242 };
const success = (output: unknown): RunnerResponse => ({ ok: true, message: 'ok', truncated: false, data: { output: JSON.stringify(output), repositoryContext: context } });

type Reply = { status: number; json: any };
let server: Server;
let port: number;
let call: ReturnType<typeof vi.fn<DashboardRunnerClient['call']>>;
let authenticated: boolean;

beforeEach(async () => {
  authenticated = true;
  call = vi.fn<DashboardRunnerClient['call']>(async () => success({}));
  const app = express();
  app.use((request: any, _response, next) => {
    if (authenticated) request.auth = { token: 'cloudflare-access', clientId: 'operator', scopes: [], extra: { principal } };
    next();
  });
  app.use('/dashboard', createDashboardRouter(config, { call }));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  port = address.port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function get(path: string, method = 'GET'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path: `/dashboard/api/v1/repository-explorer${path}`, method, headers: { host: 'dashboard.example' } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: response.statusCode ?? 0, json });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

describe('Dashboard repository explorer BFF', () => {
  it('serves repository_info as an allowlisted projection for the session principal', async () => {
    call.mockResolvedValueOnce(success({ id: 4242, fullName: 'acme/widgets', defaultBranch: 'main', visibility: 'private', revision: null, headSha: SHA, url: 'https://github.com/acme/widgets', extra: 'dropped' }));

    const reply = await get('/info?repository=acme/widgets');

    expect(reply.status).toBe(200);
    expect(call).toHaveBeenCalledWith('github_read', { repository: 'acme/widgets', action: 'repository_info' }, principal);
    expect(reply.json.data).toEqual({
      repository: { fullName: 'acme/widgets', githubRepositoryId: 4242 },
      info: { id: 4242, fullName: 'acme/widgets', defaultBranch: 'main', visibility: 'private', revision: null, headSha: SHA }
    });
  });

  it('lists the root as the top level of one bounded tree_list, pinned to the commit', async () => {
    call.mockResolvedValueOnce(success({
      commitSha: SHA, exists: true, truncated: true,
      entries: [{ path: 'src', type: 'dir', sha: 'b', size: null }, { path: 'src/index.ts', type: 'file', sha: 'c', size: 10 }, { path: 'README.md', type: 'file', sha: 'd', size: 5 }]
    }));

    const reply = await get(`/tree?repository=acme/widgets&sha=${SHA}`);

    expect(call).toHaveBeenCalledWith('github_read', { repository: 'acme/widgets', action: 'tree_list', sha: SHA, maxEntries: 10_000 }, principal);
    expect(reply.json.data.tree).toEqual({
      path: '', commitSha: SHA, exists: true, truncated: true,
      entries: [{ name: 'src', path: 'src', type: 'dir', size: null }, { name: 'README.md', path: 'README.md', type: 'file', size: 5 }]
    });
  });

  it('lists a subdirectory exactly with file_read', async () => {
    call.mockResolvedValueOnce(success({ commitSha: SHA, exists: true, type: 'dir', entriesTruncated: false, entries: [{ name: 'index.ts', path: 'src/index.ts', type: 'file', size: 10, sha: 'c' }] }));

    const reply = await get(`/tree?repository=acme/widgets&sha=${SHA}&path=src`);

    expect(call).toHaveBeenCalledWith('github_read', { repository: 'acme/widgets', action: 'file_read', sha: SHA, path: 'src' }, principal);
    expect(reply.json.data.tree.entries).toEqual([{ name: 'index.ts', path: 'src/index.ts', type: 'file', size: 10 }]);
  });

  it('pages file content with the runner cursor', async () => {
    call.mockResolvedValueOnce(success({ path: 'a.ts', commitSha: SHA, exists: true, type: 'file', sha: 'e', size: 4, contentStatus: 'text', offset: 2, content: 'cd', nextCursor: null }));

    const reply = await get(`/file?repository=acme/widgets&sha=${SHA}&path=a.ts&cursor=next-page`);

    expect(call).toHaveBeenCalledWith('github_read', { repository: 'acme/widgets', action: 'file_read', sha: SHA, path: 'a.ts', cursor: 'next-page' }, principal);
    expect(reply.json.data.file).toEqual({ path: 'a.ts', commitSha: SHA, exists: true, type: 'file', size: 4, contentStatus: 'text', offset: 2, content: 'cd', nextCursor: null });
  });

  it('runs a code search page with a fixed limit and drops result URLs', async () => {
    call.mockResolvedValueOnce(success({
      searchedRef: 'default_branch', totalCount: 1, startIndex: 0, resultsReturned: 1, nextCursor: null, truncated: false, truncation: {},
      items: [{ path: 'a.ts', name: 'a.ts', sha: 'e', url: 'https://api.github.com/x', fragments: ['needle'], fragmentsTruncated: false }]
    }));

    const reply = await get('/search?repository=acme/widgets&query=needle');

    expect(call).toHaveBeenCalledWith('github_read', { repository: 'acme/widgets', action: 'code_search', query: 'needle', limit: 20 }, principal);
    expect(reply.json.data.search.items).toEqual([{ path: 'a.ts', name: 'a.ts', fragmentsTruncated: false, fragments: ['needle'] }]);
  });

  it('refuses a malformed repository, an unpinned tree read, and a repeated query value before the runner', async () => {
    expect((await get('/info?repository=https://gitlab.com/acme/widgets')).status).toBe(400);
    expect((await get('/tree?repository=acme/widgets')).status).toBe(400);
    expect((await get(`/tree?repository=acme/widgets&sha=${SHA}&path=../etc`)).status).toBe(400);
    expect((await get('/info?repository=acme/widgets&repository=acme/other')).status).toBe(400);
    expect(call).not.toHaveBeenCalled();
  });

  it('requires a dashboard session and serves reads only', async () => {
    authenticated = false;
    expect((await get('/info?repository=acme/widgets')).status).toBe(401);
    authenticated = true;
    // No write route exists: a POST is refused (by the mutation checks, then by the missing route).
    expect([403, 404]).toContain((await get('/info?repository=acme/widgets', 'POST')).status);
    expect(call).not.toHaveBeenCalled();
  });

  it('maps a moved repository and a rate limit without forwarding runner text', async () => {
    call.mockResolvedValueOnce({
      ok: false, message: 'x', truncated: false,
      error: { code: 'CONFLICT', message: 'REPOSITORY_MOVED: GitHub repository acme/widgets was renamed ... secret-detail', retryable: false, repository: 'acme/gadgets' }
    });
    const moved = await get('/info?repository=acme/widgets');
    expect(moved.status).toBe(409);
    expect(moved.json).toEqual({ error: 'repository_moved', message: expect.any(String), retryable: false, repository: 'acme/gadgets' });
    expect(JSON.stringify(moved.json)).not.toContain('secret-detail');

    call.mockResolvedValueOnce({ ok: false, message: 'x', truncated: false, error: { code: 'GITHUB_RATE_LIMITED', message: 'raw', retryable: true, retryAfterMs: 30_000 } as never });
    const limited = await get('/search?repository=acme/widgets&query=needle');
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ error: 'github_rate_limited', retryable: true, retryAfterMs: 30_000 });
  });
});
