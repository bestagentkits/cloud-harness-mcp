import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import { request as httpRequest, type RequestListener, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forwardableRetryAfter } from '../src/upstream.js';
import { assertProductionHostname, isUnsafeAddress, loadGatewayConfig, readExactSecret } from '../src/config.js';
import { createLeaseGrant, LeaseRegistry } from '../src/lease-registry.js';
import { ANTHROPIC_BETAS, createGatewayRuntime, type GatewayRuntime } from '../src/gateway.js';
import { reserveBudget } from '../src/budget.js';
import { startUpstreamRequest } from '../src/upstream.js';
import { symlinksSupported } from '../../runner/test/platform-support.js';
import type { BudgetReservation, GatewayConfig, GatewayLogger, GatewayProfile, LeaseIssueInput, Usage } from '../src/types.js';

/**
 * The fake provider's TLS certificate comes from `openssl`, which Windows hosts rarely have on PATH, so
 * the tests that start a fake provider skip there without it. Linux always runs them.
 */
const tlsFixturesUnavailable = process.platform === 'win32'
  && spawnSync('openssl', ['version'], { stdio: 'ignore' }).status !== 0;
const itWithTls = it.skipIf(tlsFixturesUnavailable);

let fixtureDirectory = '';
let credentialFile = '';
let certificateFile = '';
let privateKeyFile = '';
const runtimes: GatewayRuntime[] = [];
const tlsServers: TlsServer[] = [];

function profile(upstream: URL, limits: Partial<GatewayProfile['limits']> = {}): GatewayProfile {
  return {
    id: 'fake-test-only',
    provider: 'fake',
    model: 'fixed-model',
    downstreamPath: '/v1/chat/completions',
    upstream,
    credentialFile,
    credentialHeader: 'authorization',
    credentialScheme: 'Bearer',
    inputMicrosPerMillionTokens: 1_000,
    outputMicrosPerMillionTokens: 2_000,
    limits: {
      maxRequestBytes: 65_536,
      maxResponseBytes: 1_048_576,
      maxHeaderBytes: 8_192,
      maxHeaders: 24,
      deadlineMs: 5_000,
      maxInputTokens: 4_096,
      maxOutputTokens: 1_024,
      maxCostMicros: 1_000_000,
      maxStreamLineBytes: 65_536,
      ...limits
    },
    testOnly: true,
    allowPrivateUpstream: true,
    tlsCaFile: certificateFile
  };
}

function grant(profileId: string, inputTokens: number, outputTokens: number, costMicros: number) {
  return createLeaseGrant({ agentId: issue().agentId, profileId, expiresAt: Date.now() + 1_000, inputTokens, outputTokens, costMicros });
}

type ActivatedLease = LeaseIssueInput & { lease: string };

function issue(profileId = 'fake-test-only'): LeaseIssueInput {
  return {
    leaseId: `lease-${randomBytes(16).toString('hex')}`,
    agentId: 'agent_0123456789abcdefghij',
    profileId,
    ttlMs: 30_000,
    maxInputTokens: 4_096,
    maxOutputTokens: 1_024,
    maxCostMicros: 1_000_000
  };
}

function activate(runtime: GatewayRuntime, input: LeaseIssueInput): ActivatedLease {
  return { ...input, lease: runtime.issueLease(input) };
}

async function fakeProvider(handler: RequestListener): Promise<{ server: TlsServer; upstream: URL }> {
  const server = createTlsServer({ key: await readFile(privateKeyFile), cert: await readFile(certificateFile) }, handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  tlsServers.push(server);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TLS server address unavailable');
  return { server, upstream: new URL(`https://127.0.0.1:${address.port}/v1/chat/completions`) };
}

async function gateway(
  gatewayProfile: GatewayProfile,
  hooks?: Parameters<typeof createGatewayRuntime>[1],
  logger: GatewayLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  extraConfig: Partial<GatewayConfig> = {}
): Promise<{ runtime: GatewayRuntime; baseUrl: string }> {
  const controlSocket = process.platform === 'win32'
    ? `\\\\.\\pipe\\model-gateway-${randomBytes(8).toString('hex')}`
    : join(tmpdir(), `model-gateway-${randomBytes(8).toString('hex')}.sock`);
  const config: GatewayConfig = {
    mode: 'test', host: '127.0.0.1', port: 0, controlSocket,
    profiles: new Map([[gatewayProfile.id, gatewayProfile]]),
    ...extraConfig
  };
  const runtime = createGatewayRuntime(config, hooks, logger);
  await runtime.listen();
  runtimes.push(runtime);
  const address = runtime.httpServer.address();
  if (address === null || typeof address === 'string') throw new Error('gateway address unavailable');
  return { runtime, baseUrl: `http://127.0.0.1:${address.port}` };
}

function controlSocketPath(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\model-gateway-${randomBytes(8).toString('hex')}`
    : join(tmpdir(), `model-gateway-${randomBytes(8).toString('hex')}.sock`);
}

async function control(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let reply = '';
    socket.on('data', (chunk: Buffer) => { reply += chunk.toString('utf8'); });
    socket.on('end', () => { try { resolve(JSON.parse(reply) as Record<string, unknown>); } catch (error) { reject(error); } });
    socket.on('error', reject);
    socket.end(`${JSON.stringify(payload)}\n`);
  });
}

function recordingHooks() {
  const reserved: BudgetReservation[] = [];
  const reconciled: Usage[] = [];
  return {
    reserved,
    reconciled,
    hooks: {
      reserve: (reservation: BudgetReservation) => { reserved.push({ ...reservation }); },
      reconcile: (_reservation: BudgetReservation, actual: Usage) => { reconciled.push(actual); }
    }
  };
}

// 2 micros per input token, 8 per output token, 0.5 per cache read, 4 per cache write.
function pricedProfile(upstream: URL, overrides: Partial<GatewayProfile> = {}): GatewayProfile {
  return {
    ...profile(upstream),
    inputMicrosPerMillionTokens: 2_000_000,
    outputMicrosPerMillionTokens: 8_000_000,
    cacheReadMicrosPerMillionTokens: 500_000,
    cacheWriteMicrosPerMillionTokens: 4_000_000,
    ...overrides
  };
}

function headers(grant: ActivatedLease): Record<string, string> {
  return {
    authorization: `Bearer ${grant.lease}`,
    'content-type': 'application/json',
    'x-agent-id': grant.agentId,
    'x-model-profile': grant.profileId,
    'x-request-id': randomBytes(12).toString('base64url')
  };
}

beforeAll(async () => {
  fixtureDirectory = await realpath(await mkdtemp(join(tmpdir(), 'model-gateway-tls-')));
  credentialFile = join(fixtureDirectory, 'provider-api-key');
  certificateFile = join(fixtureDirectory, 'server-cert.pem');
  privateKeyFile = join(fixtureDirectory, 'server-key.pem');
  await writeFile(credentialFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  if (tlsFixturesUnavailable) return;
  const generated = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=fake-provider',
    '-addext', 'subjectAltName=DNS:fake-provider,DNS:localhost,IP:127.0.0.1',
    '-keyout', privateKeyFile,
    '-out', certificateFile
  ], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  if (generated.status !== 0) throw new Error(`openssl test fixture generation failed: ${generated.stderr.trim()}`);
});

afterAll(async () => {
  await rm(fixtureDirectory, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(tlsServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe('model gateway security boundary', () => {
  it('uses a lease once to activate one agent/profile binding and rejects revoked replay', () => {
    const registry = new LeaseRegistry({ now: () => 1_000 });
    const configured = profile(new URL('https://localhost:443/v1/chat/completions'));
    const grant = issue();
    const lease = registry.issue(grant, configured);
    expect(() => registry.consume(lease, 'agent_wrongwrongwrongwrongxxxx', grant.profileId)).toThrow('binding mismatch');
    expect(registry.consume(lease, grant.agentId, grant.profileId).agentId).toBe(grant.agentId);
    expect(registry.consume(lease, grant.agentId, grant.profileId).agentId).toBe(grant.agentId);
    expect(registry.revoke(grant.leaseId)).toBe(true);
    expect(() => registry.consume(lease, grant.agentId, grant.profileId)).toThrow('revoked or expired');
  });

  it.skipIf(!symlinksSupported)('rejects secret-file path escapes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'model-gateway-secret-'));
    try {
      const target = join(directory, 'credential');
      const escaped = join(directory, 'credential-link');
      await writeFile(target, 'test-only-secret-value');
      await symlink(target, escaped);
      await expect(readExactSecret(escaped)).rejects.toThrow('symlink');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects private, link-local, loopback, and custom internal production upstreams', () => {
    for (const host of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', 'provider.internal', 'localhost', 'singlelabel']) {
      expect(() => assertProductionHostname(host)).toThrow();
    }
    expect(() => assertProductionHostname('api.openai.com')).not.toThrow();
  });

  it('refuses only the special-purpose /24s inside 192.0.0.0/16 and 198.51.0.0/16', () => {
    for (const address of ['192.0.0.1', '192.0.2.1', '198.51.100.1']) expect(isUnsafeAddress(address), address).toBe(true);
    for (const address of ['192.0.78.9', '192.0.32.10', '198.51.0.1']) expect(isUnsafeAddress(address), address).toBe(false);
  });

  it('refuses IPv6 prefixes that embed or tunnel an IPv4 address in every text form', () => {
    for (const address of [
      '64:ff9b::a9fe:a9fe', '64:ff9b:0:0:0:0:a9fe:a9fe', '64:FF9B::169.254.169.254', '0064:ff9b:0000::0a00:0001',
      '64:ff9b:1::1', '64:ff9b:1:abcd::a9fe:a9fe', '64:ff9b::1%eth0', '2002:a9fe:a9fe::1', '2002::', '2002:0808:0808:0:0:0:0:1',
      '::ffff:169.254.169.254', '::ffff:808:808', '0:0:0:0:0:ffff:a9fe:a9fe', '::a9fe:a9fe', '::8.8.8.8',
      '::ffff:0:a9fe:a9fe', '2001:0:4136:e378::1', '2001:0000:4136:e378:8000:63bf:3fff:fdd2', '::', '::1', 'fe80::1%eth0'
    ]) {
      expect(isUnsafeAddress(address), address).toBe(true);
    }
    for (const address of [
      '2606:4700::6810:84e5', '64:ff9c::1', '64:ff9b:0:1::1', '2003::1', '2001:4860:4860::8888', '2001:1::1', '1::ffff:808:808'
    ]) {
      expect(isUnsafeAddress(address), address).toBe(false);
    }
  });

  // The upstream request loads the fake provider's CA file before it resolves the address.
  itWithTls('checks a bracketed IPv6 upstream literal before connecting', async () => {
    const configured: GatewayProfile = {
      ...profile(new URL('https://[64:ff9b::a9fe:a9fe]/v1/chat/completions')),
      credentialSecret: 'test-only-secret-value',
      allowPrivateUpstream: false
    };
    // The address check runs before the downstream response is touched.
    const downstream = {} as ServerResponse;
    await expect(startUpstreamRequest({
      profile: configured, body: Buffer.from('{}'), downstream, requestId: 'req-literal', maxOutputTokens: 1
    })).rejects.toThrow('unsafe upstream address');
  });

  it('writes the output cap as max_completion_tokens for OpenAI chat profiles', () => {
    const configured = { ...profile(new URL('https://localhost:443/v1/chat/completions')), provider: 'openai' };
    const body: Record<string, unknown> = { max_tokens: 40, max_completion_tokens: 30, messages: [] };
    const reservation = reserveBudget(body, 100, grant(configured.id, 100, 500, 1_000), configured);
    expect(reservation.outputTokens).toBe(30);
    expect(body).toMatchObject({ max_completion_tokens: 30, stream: true });
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('writes max_completion_tokens for any provider whose upstream is api.openai.com', () => {
    for (const configured of [
      { ...profile(new URL('https://api.openai.com/v1/chat/completions')), provider: 'custom' },
      { ...profile(new URL('https://llm.example.net/v1/chat/completions')), provider: 'OpenAI' }
    ]) {
      const body: Record<string, unknown> = { max_tokens: 25, messages: [] };
      reserveBudget(body, 100, grant(configured.id, 100, 500, 1_000), configured);
      expect(body).toMatchObject({ max_completion_tokens: 25 });
      expect(body).not.toHaveProperty('max_tokens');
    }
  });

  it('drops both chat output aliases on the responses path', () => {
    const configured: GatewayProfile = {
      ...profile(new URL('https://api.openai.com/v1/responses')), provider: 'openai', downstreamPath: '/v1/responses'
    };
    const body: Record<string, unknown> = { max_tokens: 40, max_completion_tokens: 30, max_output_tokens: 50, input: [] };
    const reservation = reserveBudget(body, 100, grant(configured.id, 100, 500, 1_000), configured);
    expect(reservation.outputTokens).toBe(50);
    expect(body).toMatchObject({ max_output_tokens: 50, stream: true });
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(body).not.toHaveProperty('stream_options');
  });

  it('writes the output cap as max_tokens for other chat providers', () => {
    const configured = profile(new URL('https://localhost:443/v1/chat/completions'));
    const body: Record<string, unknown> = { max_tokens: 40, max_completion_tokens: 30, messages: [] };
    const reservation = reserveBudget(body, 100, grant(configured.id, 100, 500, 1_000), configured);
    expect(reservation.outputTokens).toBe(30);
    expect(body).toMatchObject({ max_tokens: 30, stream: true });
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it('clamps model and output tokens before reserving cost', () => {
    const configured = profile(new URL('https://localhost:443/v1/chat/completions'));
    const body: Record<string, unknown> = { model: 'caller-model', max_tokens: 999_999, messages: [] };
    const reservation = reserveBudget(body, 100, grant(configured.id, 100, 17, 1_000), configured);
    expect(body).toMatchObject({ model: 'fixed-model', max_tokens: 17, stream: true });
    expect(reservation.outputTokens).toBe(17);
    expect(reservation.costMicros).toBeLessThanOrEqual(1_000);
  });

  it('reports the lease limit and what it had already reserved for each exhausted dimension', () => {
    const configured = profile(new URL('https://localhost:443/v1/chat/completions'));

    // Nothing reserved yet, so `used` is zero and `used + remaining` is the whole bound.
    const fresh = grant(configured.id, 100, 500, 1_000);
    expect(() => reserveBudget({ messages: [] }, 200, fresh, configured)).toThrowError(
      expect.objectContaining({ dimension: 'input_tokens', limit: 100, used: 0, remaining: 100 })
    );

    // After one reservation the bound is partly spent, so the refusal names both numbers.
    const spent = grant(configured.id, 100, 500, 1_000);
    reserveBudget({ messages: [], max_tokens: 1 }, 40, spent, configured);
    expect(() => reserveBudget({ messages: [] }, 200, spent, configured)).toThrowError(
      expect.objectContaining({ dimension: 'input_tokens', limit: 100, used: 40, remaining: 60 })
    );

    // The cost dimension reports the lease's cost bound the same way. At this refusal the remaining
    // cost already excludes this request's input, so `used` is what the lease would hold once that
    // input is charged: the bound is fully spoken for.
    const tight = grant(configured.id, 100_000, 500, 1);
    expect(() => reserveBudget({ messages: [], max_tokens: 500 }, 40, tight, configured)).toThrowError(
      expect.objectContaining({ dimension: 'cost', limit: 1, remaining: 0, used: 1 })
    );
  });

  itWithTls('names the exhausted lease bound in structured refusal fields without calling the provider', async () => {
    let providerCalls = 0;
    const provider = await fakeProvider((_request, response) => { providerCalls += 1; response.end(); });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, { ...issue(), maxInputTokens: 10 });
    const refused = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(200) }], max_tokens: 20 })
    });
    expect(refused.status).toBe(429);
    const body = await refused.json() as { error: Record<string, unknown> };
    expect(body.error).toMatchObject({ code: 'model_input_budget_exhausted', dimension: 'input_tokens', remaining: 10 });
    expect(body.error.requested).toBeGreaterThan(10);
    // The bound and what it had already reserved, so a caller can tell raising the bound from
    // narrowing its requests without guessing from `remaining` alone.
    expect(body.error).toMatchObject({ limit: 10, used: 0 });
    expect(providerCalls).toBe(0);
    // A lease budget refusal is final: a model client must not retry it as provider throttling.
    expect(refused.headers.get('x-should-retry')).toBe('false');
  });

  itWithTls('rejects hostile routing headers without consuming the lease', async () => {
    const provider = await fakeProvider((_request, response) => response.end());
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const rejected = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: { ...headers(grant), 'x-forwarded-host': 'metadata.google.internal' }, body: '{"messages":[]}'
    });
    expect(rejected.status).toBe(400);
    expect(running.runtime.leases.consume(grant.lease, grant.agentId, grant.profileId)).toBeDefined();
  });

  itWithTls('has no caller-selected path or upstream URL', async () => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.end();
    });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const wrongPath = await fetch(`${running.baseUrl}/v1/arbitrary`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    });
    expect(wrongPath.status).toBe(404);
    const callerUpstream = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"url":"https://metadata.google.internal/"}'
    });
    expect(callerUpstream.status).toBe(400);
    expect(providerRequests).toBe(0);
  });

  itWithTls('sends max_completion_tokens upstream for an OpenAI dynamic profile', async () => {
    let received: Record<string, unknown> = {};
    const provider = await fakeProvider((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
      });
    });
    const controlSocket = process.platform === 'win32'
      ? `\\\\.\\pipe\\model-gateway-${randomBytes(8).toString('hex')}`
      : join(tmpdir(), `model-gateway-${randomBytes(8).toString('hex')}.sock`);
    const running = await gateway(profile(provider.upstream), { reserve: vi.fn(), reconcile: vi.fn() }, undefined, {
      controlSocket, tlsCaFile: certificateFile
    });
    const applied = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = connect(controlSocket);
      let reply = '';
      socket.on('data', (chunk: Buffer) => { reply += chunk.toString('utf8'); });
      socket.on('end', () => { try { resolve(JSON.parse(reply) as Record<string, unknown>); } catch (error) { reject(error); } });
      socket.on('error', reject);
      socket.end(`${JSON.stringify({
        operation: 'apply_snapshot',
        credentials: { cred_openai: { provider: 'openai', authMode: 'bearer', secret: 'sk-dynamic-openai-test-key' } },
        profiles: {
          rev_openai: {
            credentialId: 'cred_openai', model: 'gpt-5.2', downstreamPath: '/v1/chat/completions',
            upstreamUrl: provider.upstream.href, limits: { maxInputTokens: 4_096, maxOutputTokens: 1_024, maxCostMicros: 1_000_000 }
          }
        }
      })}\n`);
    });
    expect(applied.ok).toBe(true);
    const grant = activate(running.runtime, issue('rev_openai'));
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":20}'
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(received).toMatchObject({ model: 'gpt-5.2', max_completion_tokens: 20, stream: true });
    expect(received).not.toHaveProperty('max_tokens');
  });

  itWithTls('forwards the configured provider session header with the calling agent id', async () => {
    let receivedSession = '';
    let receivedUserAgent = '';
    const provider = await fakeProvider((_request, response) => {
      receivedSession = String(_request.headers['x-opencode-session'] ?? '');
      receivedUserAgent = String(_request.headers['user-agent'] ?? '');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
    });
    const running = await gateway(profile(provider.upstream), { reserve: vi.fn(), reconcile: vi.fn() }, undefined, {
      sessionHeader: 'x-opencode-session'
    });
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":20}'
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(receivedSession).toBe('agent_0123456789abcdefghij');
    expect(receivedUserAgent).toContain('cloud-harness-model-gateway');

    let unconfiguredSession: string | undefined;
    const plainProvider = await fakeProvider((_request, response) => {
      unconfiguredSession = _request.headers['x-opencode-session'] as string | undefined;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
    });
    const plain = await gateway(profile(plainProvider.upstream), { reserve: vi.fn(), reconcile: vi.fn() });
    await fetch(`${plain.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(activate(plain.runtime, issue())), body: '{"messages":[],"max_tokens":20}'
    }).then((plainResponse) => plainResponse.text());
    expect(unconfiguredSession).toBeUndefined();
  });

  itWithTls('sends a provider session header from the snapshot before the instance-wide one', async () => {
    const received: Array<Record<string, string | string[] | undefined>> = [];
    const provider = await fakeProvider((request, response) => {
      received.push({ ...request.headers });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
    });
    const snapshot = {
      operation: 'apply_snapshot',
      credentials: {
        cred_opencode: { provider: 'opencode-go', authMode: 'bearer', secret: 'sk-dynamic-opencode-test-key', sessionHeader: 'x-opencode-session' },
        cred_openai: { provider: 'openai', authMode: 'bearer', secret: 'sk-dynamic-openai-test-key' }
      },
      profiles: Object.fromEntries((['opencode', 'openai'] as const).map((name) => [`rev_${name}`, {
        credentialId: `cred_${name}`, model: 'kimi-k2.5', downstreamPath: '/v1/chat/completions',
        upstreamUrl: provider.upstream.href, limits: { maxInputTokens: 4_096, maxOutputTokens: 1_024, maxCostMicros: 1_000_000 }
      }]))
    };
    const send = async (extraConfig: Partial<GatewayConfig>): Promise<void> => {
      const controlSocket = controlSocketPath();
      const running = await gateway(profile(provider.upstream), { reserve: vi.fn(), reconcile: vi.fn() }, undefined, {
        controlSocket, tlsCaFile: certificateFile, ...extraConfig
      });
      expect((await control(controlSocket, snapshot)).ok).toBe(true);
      for (const profileId of ['rev_opencode', 'rev_openai']) {
        const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
          method: 'POST', headers: headers(activate(running.runtime, issue(profileId))), body: '{"messages":[],"max_tokens":20}'
        });
        expect(response.status).toBe(200);
        await response.text();
      }
    };

    // No instance-wide header: only the provider that requires one gets it.
    await send({});
    expect(received[0]?.['x-opencode-session']).toBe('agent_0123456789abcdefghij');
    expect(received[1]).not.toHaveProperty('x-opencode-session');
    expect(Object.keys(received[1] ?? {}).filter((name) => name.includes('session'))).toEqual([]);

    // With an instance-wide header, the provider's own header still wins and the rest fall back.
    await send({ sessionHeader: 'x-custom' });
    expect(received[2]?.['x-opencode-session']).toBe('agent_0123456789abcdefghij');
    expect(received[2]).not.toHaveProperty('x-custom');
    expect(received[3]?.['x-custom']).toBe('agent_0123456789abcdefghij');
    expect(received[3]).not.toHaveProperty('x-opencode-session');
  });

  itWithTls('applies the same session header precedence on the Responses path', async () => {
    const received: Array<Record<string, string | string[] | undefined>> = [];
    const provider = await fakeProvider((request, response) => {
      received.push({ ...request.headers });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`);
    });
    const controlSocket = controlSocketPath();
    const running = await gateway(profile(provider.upstream), { reserve: vi.fn(), reconcile: vi.fn() }, undefined, {
      controlSocket, tlsCaFile: certificateFile, sessionHeader: 'x-custom'
    });
    const responsesUpstream = new URL(provider.upstream.href.replace('/v1/chat/completions', '/v1/responses'));
    const applied = await control(controlSocket, {
      operation: 'apply_snapshot',
      credentials: {
        cred_opencode: { provider: 'opencode-go', authMode: 'bearer', secret: 'sk-dynamic-opencode-test-key', sessionHeader: 'x-opencode-session' },
        cred_openai: { provider: 'openai', authMode: 'bearer', secret: 'sk-dynamic-openai-test-key' }
      },
      profiles: Object.fromEntries((['opencode', 'openai'] as const).map((name) => [`rev_${name}`, {
        credentialId: `cred_${name}`, model: 'kimi-k2.5', downstreamPath: '/v1/responses',
        upstreamUrl: responsesUpstream.href, limits: { maxInputTokens: 4_096, maxOutputTokens: 1_024, maxCostMicros: 1_000_000 }
      }]))
    });
    expect(applied.ok).toBe(true);
    for (const profileId of ['rev_opencode', 'rev_openai']) {
      const response = await fetch(`${running.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(activate(running.runtime, issue(profileId))), body: '{"input":"hi","max_output_tokens":20}'
      });
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(received[0]?.['x-opencode-session']).toBe('agent_0123456789abcdefghij');
    expect(received[0]).not.toHaveProperty('x-custom');
    expect(received[1]?.['x-custom']).toBe('agent_0123456789abcdefghij');
    expect(received[1]).not.toHaveProperty('x-opencode-session');
  });

  it('rejects a session header that collides with a header the gateway sets itself', async () => {
    await expect(loadGatewayConfig({ MODEL_GATEWAY_MODE: 'test', MODEL_GATEWAY_SESSION_HEADER: 'authorization' }))
      .rejects.toThrow('MODEL_GATEWAY_SESSION_HEADER must not be authorization');
    await expect(loadGatewayConfig({ MODEL_GATEWAY_MODE: 'test', MODEL_GATEWAY_SESSION_HEADER: 'X-Opencode-Session' }))
      .rejects.toThrow('MODEL_GATEWAY_SESSION_HEADER must be a lowercase header name');
  });

  itWithTls('streams bounded output, reconciles usage, and never discloses provider credentials or headers', async () => {
    const credential = (await readFile(credentialFile, 'utf8')).trim();
    let receivedAuthorization = '';
    let providerCalls = 0;
    const provider = await fakeProvider((request, response) => {
      providerCalls += 1;
      receivedAuthorization = request.headers.authorization ?? '';
      response.writeHead(200, { 'content-type': 'text/event-stream', 'x-provider-secret': 'hidden' });
      if (providerCalls === 1) {
        response.end('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
      } else {
        const split = Math.floor(credential.length / 2);
        response.write(`data: {"leak":"${credential.slice(0, split)}`);
        response.end(`${credential.slice(split)}"}\n\n`);
      }
    });
    const reconcile = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const running = await gateway(profile(provider.upstream), { reserve: vi.fn(), reconcile }, logger);
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":20}'
    });
    const output = await response.text();
    expect(response.status, JSON.stringify(logger.warn.mock.calls)).toBe(200);
    expect(response.headers.get('x-provider-secret')).toBeNull();
    expect(`${output}${JSON.stringify([...response.headers])}`).not.toContain(credential);
    expect(receivedAuthorization).toBe(`Bearer ${credential}`);
    expect(reconcile).toHaveBeenCalledWith(expect.anything(), {
      inputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0, costMicros: 2
    });
    await expect(fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":20}'
    }).then((leakResponse) => leakResponse.text())).rejects.toThrow();
    const logOutput = JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    expect(logOutput).not.toContain(credential);
    expect(logOutput).not.toContain('x-provider-secret');
    expect(logOutput).not.toContain('messages');
  });

  itWithTls('aborts and drains upstream when bounded streaming output is exceeded', async () => {
    let upstreamClosed = false;
    const provider = await fakeProvider((_request, response) => {
      response.on('close', () => { upstreamClosed = true; });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${'x'.repeat(4_096)}`);
    });
    const running = await gateway(profile(provider.upstream, { maxResponseBytes: 256, maxStreamLineBytes: 128 }));
    const grant = activate(running.runtime, issue());
    await expect(fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    }).then((response) => response.text())).rejects.toThrow();
    await vi.waitFor(() => expect(upstreamClosed).toBe(true));
  });

  itWithTls.each([
    ['the response byte limit', 413, { maxResponseBytes: 256 }, () => `data: ${'x'.repeat(512)}\n\n`],
    ['the stream line limit', 413, { maxStreamLineBytes: 128 }, () => `data: ${'x'.repeat(256)}\n\n`],
    ['an unterminated stream line', 413, { maxStreamLineBytes: 128 }, () => 'x'.repeat(256)],
    ['a credential disclosure', 502, {}, async () => `data: {"leak":"${(await readFile(credentialFile, 'utf8')).trim()}"}\n\n`]
  ] as const)('fails a stream cut off at %s even when the body ends in the same write', async (_label, status, limits, body) => {
    const payload = await body();
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(payload);
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const running = await gateway(profile(provider.upstream, limits), undefined, logger);
    const grant = activate(running.runtime, issue());
    await expect(fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    }).then((response) => response.text())).rejects.toThrow();
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ status }), 'model request failed'));
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'model request completed');
  });

  itWithTls.each([
    ['a rate-limit delay in seconds', 429, '7', '7'],
    ['an unavailable refusal with an HTTP date', 503, 'Wed, 21 Oct 2026 07:28:00 GMT', 'Wed, 21 Oct 2026 07:28:00 GMT'],
    ['a delay on a status that does not take one', 500, '7', null],
    ['a value that is neither seconds nor a date', 429, '7; injected=1', null]
  ] as const)('forwards a provider Retry-After only for %s', async (_label, status, sent, expected) => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json', 'retry-after': sent, 'x-provider-secret-header': 'kept upstream' });
      response.end('{"error":{"message":"slow down"}}');
    });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    });
    expect(response.status).toBe(status);
    expect(response.headers.get('retry-after')).toBe(expected);
    expect(response.headers.get('x-provider-secret-header')).toBeNull();
    expect(await response.text()).toBe('{"error":{"message":"slow down"}}');
  });

  itWithTls.each([
    [429, 'true'],
    [502, 'true'],
    [503, 'true'],
    [500, 'false'],
    [400, 'false'],
    [401, 'false']
  ] as const)('marks a provider %s response retryable only when it is transient', async (status, expected) => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'true' });
      response.end('{"error":{"message":"provider said no"}}');
    });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    });
    expect(response.status).toBe(status);
    // The gateway decides; a provider's own retry marker is never forwarded.
    expect(response.headers.get('x-should-retry')).toBe(expected);
    await response.text();
  });

  itWithTls('leaves a successful provider response without a retry marker', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"choices":[]}');
    });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-should-retry')).toBeNull();
    await response.text();
  });

  itWithTls('marks a provider connection that fails before any response retryable', async () => {
    const provider = await fakeProvider((request) => { request.socket.destroy(); });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[]}'
    });
    expect(response.status).toBe(502);
    expect(response.headers.get('x-should-retry')).toBe('true');
    expect(await response.json()).toMatchObject({ error: { code: 'model_gateway_failed' } });
  });

  itWithTls('marks gateway refusals of a malformed request final', async () => {
    let providerCalls = 0;
    const provider = await fakeProvider((_request, response) => { providerCalls += 1; response.end(); });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: 'not json'
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('x-should-retry')).toBe('false');
    expect(providerCalls).toBe(0);
  });

  itWithTls.each([
    ['a terminated usage line', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5000}}\n\ndata: [DONE]\n\n', true],
    ['a final unterminated usage line', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5000}}', true],
    ['a body that ends in the same write as the usage line', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5000}}\n\ndata: [DONE]\n\n', false]
  ])('ends a stream past the output token cap with an in-band bound error (%s)', async (_label, tail, split) => {
    const head = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[{"delta":';
    const rest = `{"content":"!"}}]}\n\n${tail}`;
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!split) {
        response.end(`${head}${rest}`);
        return;
      }
      response.write(head);
      setTimeout(() => response.end(rest), 10);
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const running = await gateway(profile(provider.upstream), undefined, logger);
    const grant = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":20}'
    });
    const events = (await response.text()).split(/\n\n+/u).filter((event) => event.length > 0);
    expect(response.status).toBe(200);
    expect(events.slice(0, 3)).toEqual([
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      'data: {"choices":[{"delta":{"content":"!"}}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5000}}'
    ]);
    expect(events).toHaveLength(4);
    const [eventLine, dataLine] = events[3]!.split('\n');
    expect(eventLine).toBe('event: error');
    expect(JSON.parse(dataLine!.slice('data: '.length))).toEqual({
      type: 'error',
      error: { code: 'model_bound_exceeded', type: 'model_bound_exceeded', message: 'model_bound_exceeded: model output bound exceeded' }
    });
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ status: 413 }), 'model request failed'));
  });

  itWithTls('cuts off a non-SSE response past the output token cap', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"partial":true}\n');
      setTimeout(() => response.end('{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5000}}\n'), 10);
    });
    const running = await gateway(profile(provider.upstream));
    const grant = activate(running.runtime, issue());
    await expect(fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":20}'
    }).then((response) => response.text())).rejects.toThrow();
  });

  itWithTls('aborts and drains upstream on explicit cancel, disconnect, and lease revocation', async () => {
    let closeCount = 0;
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.on('close', () => { closeCount += 1; });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[]}\n\n');
    });
    const running = await gateway(profile(provider.upstream));
    const explicit = activate(running.runtime, issue());
    const explicitRequestId = 'explicit-cancel-123';
    const pending = fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: { ...headers(explicit), 'x-request-id': explicitRequestId }, body: '{"messages":[]}'
    }).then((response) => response.text()).catch(() => undefined);
    await vi.waitFor(() => expect(providerRequests).toBe(1));
    await vi.waitFor(() => expect(running.runtime.cancelAndDrain(explicitRequestId)).resolves.toBe(true));
    await pending;

    const disconnected = activate(running.runtime, issue());
    const disconnectedRequest = httpRequest(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: headers(disconnected)
    });
    const disconnectedDone = new Promise<void>((resolve) => {
      disconnectedRequest.once('close', resolve);
      disconnectedRequest.once('error', () => resolve());
    });
    disconnectedRequest.end('{"messages":[]}');
    await vi.waitFor(() => expect(providerRequests).toBe(2));
    disconnectedRequest.destroy();
    await disconnectedDone;
    await vi.waitFor(() => expect(closeCount).toBe(2));

    const revoked = activate(running.runtime, issue());
    const revokedPending = fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(revoked), body: '{"messages":[]}'
    }).then((response) => response.text()).catch(() => undefined);
    await vi.waitFor(() => expect(providerRequests).toBe(3));
    await expect(running.runtime.revokeAndDrain(revoked.leaseId)).resolves.toBe(true);
    await revokedPending;
    expect(closeCount).toBe(3);
    const replay = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(revoked), body: '{"messages":[]}'
    });
    expect(replay.status).toBe(401);
  });

  itWithTls.each([
    [401, 'invalid_api_key'],
    [429, 'rate_limit_exceeded'],
    [500, 'server_error']
  ])('passes a provider %i refusal to the agent unchanged, charges its reservation and keeps the lease usable for a retry', async (status, code) => {
    let providerRequests = 0;
    const provider = await fakeProvider((request, response) => {
      providerRequests += 1;
      request.resume();
      request.on('end', () => {
        if (providerRequests === 1) {
          response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
          response.end(JSON.stringify({ error: { code, message: `provider refused: ${code}` } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
      });
    });
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream), recording.hooks);
    const grant = activate(running.runtime, issue());
    const refused = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":10}'
    });
    expect(refused.status).toBe(status);
    // The provider's delay reaches the agent only on a rate-limit refusal.
    expect(refused.headers.get('retry-after')).toBe(status === 429 ? '1' : null);
    expect(await refused.json()).toEqual({ error: { code, message: `provider refused: ${code}` } });
    // A refusal reports no usage, and the provider may still have billed it, so the lease is
    // charged the whole reservation rather than nothing.
    await vi.waitFor(() => expect(recording.reconciled).toHaveLength(1));
    const reservation = recording.reserved[0]!;
    expect(recording.reconciled[0]).toMatchObject({
      inputTokens: reservation.inputTokens, outputTokens: reservation.outputTokens, costMicros: reservation.costMicros
    });
    expect(reservation.costMicros).toBeGreaterThan(0);
    // The refusal does not revoke the lease: the agent retries on it.
    const retried = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":10}'
    });
    expect(retried.status).toBe(200);
    await retried.text();
    expect(providerRequests).toBe(2);
  });

  itWithTls('never lets a provider refusal that echoes the provider key reach the agent or the logs', async () => {
    const providerKey = (await readFile(credentialFile, 'utf8')).trim();
    let providerRequests = 0;
    let receivedAuthorization: string | undefined;
    const provider = await fakeProvider((request, response) => {
      providerRequests += 1;
      receivedAuthorization = request.headers.authorization;
      request.resume();
      request.on('end', () => {
        if (providerRequests === 1) {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'invalid_api_key', message: `Incorrect API key provided: ${request.headers.authorization}` } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}');
      });
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const running = await gateway(profile(provider.upstream), undefined, logger);
    const grant = activate(running.runtime, issue());
    const outcome = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":10}'
    }).then(
      async (response) => ({ status: response.status, headers: [...response.headers.entries()], body: await response.text().catch(() => '') }),
      (error: unknown) => ({ failed: error instanceof Error ? `${error.message}: ${String(error.cause)}` : String(error) })
    );
    // The provider really did receive and echo the key, so the checks below can fail.
    expect(receivedAuthorization).toBe(`Bearer ${providerKey}`);
    // The gateway holds back the bytes that could start the key and closes the connection once
    // the key appears: the agent gets no part of the refusal.
    expect(outcome).toEqual({ failed: expect.stringContaining('fetch failed') });
    expect(JSON.stringify(outcome)).not.toContain(providerKey);
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
    expect(JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls])).not.toContain(providerKey);
    const retried = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body: '{"messages":[],"max_tokens":10}'
    });
    expect(retried.status).toBe(200);
    await retried.text();
    expect(providerRequests).toBe(2);
  });
});

describe('model gateway usage accounting', () => {
  const chatBody = '{"messages":[],"max_tokens":20}';

  itWithTls('charges cached usage from a final SSE chunk split across TCP writes', async () => {
    const usageChunk = `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 30, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 4 } }
    })}\n\ndata: [DONE]\n\n`;
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      const parts = [usageChunk.slice(0, 17), usageChunk.slice(17, 61), usageChunk.slice(61)];
      const writeNext = (): void => {
        const part = parts.shift();
        if (part === undefined) {
          response.end();
          return;
        }
        response.write(part);
        setTimeout(writeNext, 15);
      };
      setTimeout(writeNext, 15);
    });
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream), recording.hooks);
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())), body: chatBody
    });
    expect(response.status).toBe(200);
    await response.text();
    // 16 uncached x 2 + 10 read x 0.5 + 4 written x 4 + 5 output x 8
    await vi.waitFor(() => expect(recording.reconciled).toEqual([{
      inputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 4, outputTokens: 5, reasoningTokens: 0, costMicros: 93
    }]));
  });

  itWithTls('charges Responses usage nested under response.usage in response.completed', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', usage: null } })}\n\n`);
      response.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}\n\n`);
      response.end(`event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: {
          id: 'resp_1',
          usage: { input_tokens: 30, input_tokens_details: { cached_tokens: 10 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 } }
        }
      })}\n\n`);
    });
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream, { downstreamPath: '/v1/responses' }), recording.hooks);
    const response = await fetch(`${running.baseUrl}/v1/responses`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())), body: '{"input":"hi","max_output_tokens":20}'
    });
    expect(response.status).toBe(200);
    await response.text();
    await vi.waitFor(() => expect(recording.reconciled).toEqual([{
      inputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 2, costMicros: 20 * 2 + 5 + 5 * 8
    }]));
    expect(recording.reserved[0]?.costMicros).toBeGreaterThan(85);
  });

  itWithTls('charges the reservation when the stream ends without usage', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
    });
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream), recording.hooks);
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())), body: chatBody
    });
    expect(response.status).toBe(200);
    await response.text();
    const reservation = recording.reserved[0];
    await vi.waitFor(() => expect(recording.reconciled).toEqual([{
      inputTokens: reservation?.inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0,
      outputTokens: reservation?.outputTokens, reasoningTokens: 0, costMicros: reservation?.costMicros
    }]));
  });

  itWithTls('charges the reservation when a malformed usage line follows a valid one', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\n');
      response.end('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":-3}}\n\ndata: [DONE]\n\n');
    });
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream), recording.hooks);
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())), body: chatBody
    });
    expect(response.status).toBe(200);
    await response.text();
    const reservation = recording.reserved[0];
    await vi.waitFor(() => expect(recording.reconciled).toEqual([expect.objectContaining({
      inputTokens: reservation?.inputTokens, outputTokens: reservation?.outputTokens, costMicros: reservation?.costMicros
    })]));
  });

  itWithTls('refuses provider-hosted tools with a message naming the tool type', async () => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.end();
    });
    const running = await gateway(pricedProfile(provider.upstream, { downstreamPath: '/v1/responses' }));
    const response = await fetch(`${running.baseUrl}/v1/responses`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())),
      body: JSON.stringify({ input: 'hi', tools: [{ type: 'web_search_preview' }] })
    });
    expect(response.status).toBe(400);
    const payload = await response.json() as { error: { code: string; message: string } };
    expect(payload.error).toMatchObject({ code: 'invalid_model_request', message: expect.stringContaining('web_search_preview') });
    expect(providerRequests).toBe(0);
  });

  itWithTls.each([0, 1.5, '100'])('refuses max_tokens %j as an invalid request naming the field', async (maxTokens) => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.end();
    });
    const running = await gateway(pricedProfile(provider.upstream));
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())),
      body: JSON.stringify({ messages: [], max_tokens: maxTokens })
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: 'invalid_model_request', message: 'max_tokens must be a positive integer' } });
    expect(providerRequests).toBe(0);
  });

  itWithTls.each([
    ['input token', { maxInputTokens: 1 }],
    ['input cost', { maxCostMicros: 1 }],
    ['output cost', { maxCostMicros: 70 }]
  ])('refuses a request the lease %s budget cannot cover with a structured budget refusal', async (_budget, lease) => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.end();
    });
    const running = await gateway(pricedProfile(provider.upstream));
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(activate(running.runtime, { ...issue(), ...lease })),
      body: '{"messages":[],"max_tokens":100}'
    });
    expect(response.status).toBe(429);
    const payload = await response.json() as { error: { code: string; type: string; message: string } };
    // The refusal code also leads the message, which is all some provider SDKs pass on.
    const expectedCode = _budget === 'input token' ? 'model_input_budget_exhausted' : 'model_cost_budget_exhausted';
    expect(payload.error).toMatchObject({ code: expectedCode, type: 'budget_exceeded' });
    expect(payload.error.message).toContain(expectedCode);
    expect(providerRequests).toBe(0);
  });

  itWithTls('never reserves more than the lease cap across concurrent requests', async () => {
    const pending: Array<() => void> = [];
    const provider = await fakeProvider((_request, response) => {
      pending.push(() => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\n');
      });
    });
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream), recording.hooks);
    const grant = activate(running.runtime, { ...issue(), maxCostMicros: 1_500 });
    const body = '{"messages":[],"max_tokens":100}';
    const requests = [0, 1].map(() => fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers(grant), body
    }));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const reservedTotal = recording.reserved.reduce((total, reservation) => total + reservation.costMicros, 0);
    expect(reservedTotal).toBeLessThanOrEqual(1_500);
    // The second request only gets the output the first one left affordable.
    expect(recording.reserved.map((reservation) => reservation.outputTokens).sort((a, b) => b - a)).toEqual([100, 55]);
    for (const release of pending) release();
    for (const response of await Promise.all(requests)) {
      expect(response.status).toBe(200);
      await response.text();
    }
  });

  itWithTls('returns a settlement on revoke that counts a cancelled in-flight request at its reservation', async () => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[]}\n\n');
    });
    const socketPath = controlSocketPath();
    const recording = recordingHooks();
    const running = await gateway(pricedProfile(provider.upstream), recording.hooks, undefined, { controlSocket: socketPath });
    const input = issue();
    const issued = await control(socketPath, { operation: 'issue', ...input });
    expect(issued).toMatchObject({ ok: true, gatewayBootId: expect.stringMatching(/^boot_/) });
    const pendingRequest = fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers({ ...input, lease: String(issued.lease) }), body: chatBody
    }).then((response) => response.text()).catch(() => undefined);
    await vi.waitFor(() => expect(providerRequests).toBe(1));

    const revoked = await control(socketPath, { operation: 'revoke', leaseId: input.leaseId });
    await pendingRequest;
    const reservation = recording.reserved[0];
    expect(revoked).toMatchObject({
      ok: true,
      revoked: true,
      gatewayBootId: issued.gatewayBootId,
      settlement: {
        leaseId: input.leaseId,
        reason: 'revoked',
        initialCostMicros: 1_000_000,
        costMicros: reservation?.costMicros,
        overrunCostMicros: 0,
        promptTokens: reservation?.inputTokens,
        outputTokens: reservation?.outputTokens,
        requests: 1,
        requestsWithoutUsage: 1
      }
    });
    expect(recording.reconciled).toEqual([]);
    // Revoking again is idempotent.
    await expect(control(socketPath, { operation: 'revoke', leaseId: input.leaseId }))
      .resolves.toMatchObject({ ok: true, revoked: false, settlement: revoked.settlement });
  });

  itWithTls('returns the settlement of an expired lease on revoke', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n');
    });
    const socketPath = controlSocketPath();
    const running = await gateway(pricedProfile(provider.upstream), undefined, undefined, { controlSocket: socketPath });
    const input = { ...issue(), ttlMs: 1_000 };
    const issued = await control(socketPath, { operation: 'issue', ...input });
    const response = await fetch(`${running.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: headers({ ...input, lease: String(issued.lease) }), body: chatBody
    });
    expect(response.status).toBe(200);
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await expect(control(socketPath, { operation: 'revoke', leaseId: input.leaseId })).resolves.toMatchObject({
      ok: true,
      revoked: false,
      settlement: { reason: 'expired', costMicros: 5 * 2 + 2 * 8, promptTokens: 5, outputTokens: 2, requests: 1, requestsWithoutUsage: 0 }
    });
  });

  itWithTls('refuses stateful Responses fields with a message naming the field', async () => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.end();
    });
    const running = await gateway(pricedProfile(provider.upstream, { downstreamPath: '/v1/responses' }));
    const grant = activate(running.runtime, issue());
    for (const [field, value] of [['previous_response_id', 'resp_1'], ['conversation', 'conv_1'], ['prompt', { id: 'pmpt_1' }]] as const) {
      const response = await fetch(`${running.baseUrl}/v1/responses`, {
        method: 'POST', headers: headers(grant), body: JSON.stringify({ input: 'hi', [field]: value })
      });
      expect(response.status).toBe(400);
      const payload = await response.json() as { error: { code: string; message: string } };
      expect(payload.error.code).toBe('invalid_model_request');
      expect(payload.error.message).toContain(field);
    }
    expect(providerRequests).toBe(0);
  });
});

describe('forwardableRetryAfter', () => {
  it('keeps bounded seconds and IMF-fixdates on 429 and 503 only', () => {
    expect(forwardableRetryAfter(429, ' 120 ')).toBe('120');
    expect(forwardableRetryAfter(503, 'Wed, 21 Oct 2026 07:28:00 GMT')).toBe('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(forwardableRetryAfter(200, '5')).toBeUndefined();
    expect(forwardableRetryAfter(429, undefined)).toBeUndefined();
    expect(forwardableRetryAfter(429, ['5', '6'])).toBeUndefined();
    expect(forwardableRetryAfter(429, '1234567890')).toBeUndefined();
    expect(forwardableRetryAfter(429, '-1')).toBeUndefined();
    expect(forwardableRetryAfter(429, 'Wed, 99 Foo 2026 07:28:00 GMT')).toBeUndefined();
  });

  it('normalises a delay and refuses dates a lenient parser would shift', () => {
    expect(forwardableRetryAfter(429, '0007')).toBe('7');
    for (const shifted of [
      'Wed, 31 Feb 2026 07:28:00 GMT',
      'Wed, 21 Oct 2026 24:00:00 GMT',
      'Wed, 21 Oct 2026 23:59:60 GMT',
      'Wed, 21 Oct 0000 07:28:00 GMT',
      'Thu, 21 Oct 2026 07:28:00 GMT',
      'Xyz, 21 Oct 2026 07:28:00 GMT',
      'Wed, 21 oct 2026 07:28:00 GMT'
    ]) expect(forwardableRetryAfter(503, shifted)).toBeUndefined();
  });
});

describe('model gateway Anthropic Messages route', () => {
  /** The beta flags Claude Code 2.1.348 sends in API-key mode for every model, captured against a loopback stub. */
  const CLAUDE_CODE_BETAS = [
    'claude-code-20250219', 'interleaved-thinking-2025-05-14', 'context-management-2025-06-27',
    'thinking-token-count-2026-05-13', 'thinking-display-updates-2026-08-18'
  ];
  /** Flags it adds for some models (effort control, per-turn control, tool changes mid-conversation). */
  const CLAUDE_CODE_MODEL_BETAS = ['effort-2025-11-24', 'per-turn-control-2026-07-01', 'mid-conversation-tool-changes-2026-07-01'
  ];
  const messagesBody = (extra: Record<string, unknown> = {}): string => JSON.stringify({
    model: 'claude-requested', max_tokens: 32_000, messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'mcp__cloudharness__files_read', description: 'read', input_schema: { type: 'object' } }],
    ...extra
  });
  const messagesProfile = (upstream: URL, overrides: Partial<GatewayProfile> = {}): GatewayProfile => pricedProfile(
    new URL(upstream.href.replace('/v1/chat/completions', '/v1/messages')),
    { downstreamPath: '/v1/messages', credentialHeader: 'x-api-key', credentialScheme: '', ...overrides }
  );
  const sse = (events: Array<Record<string, unknown>>): string => events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const START = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 10, cache_creation_input_tokens: 4, cache_read_input_tokens: 20, output_tokens: 1 } } };
  const DELTA = { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } };
  // 10 uncached x 2 + 20 read x 0.5 + 4 written x 4 + 5 output x 8
  const CHARGED = { inputTokens: 34, cacheReadTokens: 20, cacheWriteTokens: 4, outputTokens: 5, reasoningTokens: 0, costMicros: 86 };

  it('allows every beta flag the pinned Claude Code release sends', () => {
    for (const flag of [...CLAUDE_CODE_BETAS, ...CLAUDE_CODE_MODEL_BETAS]) expect(ANTHROPIC_BETAS.has(flag), flag).toBe(true);
  });

  itWithTls('streams with the provider key, vetted protocol headers and merged Messages usage', async () => {
    const seen: Array<{ url: string | undefined; headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
    const provider = await fakeProvider((request, response) => {
      let raw = '';
      request.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
      request.on('end', () => {
        seen.push({ url: request.url, headers: { ...request.headers }, body: JSON.parse(raw) as Record<string, unknown> });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(sse([START, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }, DELTA, { type: 'message_stop' }]));
      });
    });
    const recording = recordingHooks();
    const running = await gateway(messagesProfile(provider.upstream, { limits: { ...profile(provider.upstream).limits, maxOutputTokens: 4_096 } }), recording.hooks);
    const response = await fetch(`${running.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        ...headers(activate(running.runtime, { ...issue(), maxOutputTokens: 4_096 })),
        'anthropic-beta': [...CLAUDE_CODE_BETAS, 'mcp-client-2025-04-04', 'files-api-2025-04-14'].join(','),
        'x-claude-code-session-id': 'session-not-forwarded'
      },
      body: messagesBody({ stream: true, thinking: { type: 'enabled', budget_tokens: 31_999 } })
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('message_stop');
    await vi.waitFor(() => expect(recording.reconciled).toEqual([CHARGED]));
    const upstream = seen[0];
    expect(upstream?.url).toBe('/v1/messages');
    expect(upstream?.headers['x-api-key']).toBe((await readFile(credentialFile, 'utf8')).trim());
    expect(upstream?.headers.authorization).toBeUndefined();
    expect(upstream?.headers['anthropic-version']).toBe('2023-06-01');
    expect(upstream?.headers['anthropic-beta']).toBe(CLAUDE_CODE_BETAS.join(','));
    expect(upstream?.headers['x-claude-code-session-id']).toBeUndefined();
    // The profile's 4,096-token output cap replaces the requested 32,000, and thinking stays below it.
    expect(upstream?.body).toMatchObject({ model: 'fixed-model', max_tokens: 4_096, stream: true, thinking: { type: 'enabled', budget_tokens: 4_095 } });
  });

  itWithTls('answers a non-streaming request with JSON and charges its usage', async () => {
    let streamed: unknown;
    const provider = await fakeProvider((request, response) => {
      let raw = '';
      request.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
      request.on('end', () => {
        streamed = (JSON.parse(raw) as Record<string, unknown>).stream;
        response.writeHead(200, { 'content-type': 'application/json' });
        // Pretty-printed across lines, with a line longer than one stream line may be.
        response.end(JSON.stringify({
          id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(300) }], stop_reason: 'end_turn',
          usage: { input_tokens: 10, cache_creation_input_tokens: 4, cache_read_input_tokens: 20, output_tokens: 5 }
        }, null, 2));
      });
    });
    const recording = recordingHooks();
    const running = await gateway(messagesProfile(provider.upstream, { limits: { ...profile(provider.upstream).limits, maxStreamLineBytes: 128 } }), recording.hooks);
    const response = await fetch(`${running.baseUrl}/v1/messages`, {
      method: 'POST', headers: headers(activate(running.runtime, issue())), body: messagesBody({ max_tokens: 20 })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect((await response.json() as { type: string }).type).toBe('message');
    expect(streamed).toBe(false);
    await vi.waitFor(() => expect(recording.reconciled).toEqual([CHARGED]));
  });

  itWithTls('settles a stream that ends before message_stop as failed, keeping its reservation', async () => {
    const provider = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(sse([START, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'o' } }]));
    });
    const recording = recordingHooks();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const running = await gateway(messagesProfile(provider.upstream), recording.hooks, logger);
    const lease = activate(running.runtime, issue());
    const response = await fetch(`${running.baseUrl}/v1/messages`, { method: 'POST', headers: headers(lease), body: messagesBody({ stream: true, max_tokens: 20 }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('message_start');
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ status: 502 }), 'model request failed'));
    expect(recording.reconciled).toEqual([]);
    expect(running.runtime.leases.bindingFor(lease.leaseId)?.remainingCostMicros).toBe(lease.maxCostMicros - (recording.reserved[0]?.costMicros ?? 0));
  });

  itWithTls('refuses provider-run tools, MCP servers, remote media and unknown protocol versions before any upstream call', async () => {
    let providerRequests = 0;
    const provider = await fakeProvider((_request, response) => {
      providerRequests += 1;
      response.writeHead(500).end();
    });
    const running = await gateway(messagesProfile(provider.upstream));
    const send = async (body: string, extra: Record<string, string> = {}): Promise<Response> => fetch(`${running.baseUrl}/v1/messages`, {
      method: 'POST', headers: { ...headers(activate(running.runtime, issue())), ...extra }, body
    });
    for (const body of [
      messagesBody({ tools: [{ type: 'web_search_20250305', name: 'web_search' }] }),
      messagesBody({ tools: [{ type: 'bash_20250124', name: 'bash' }] }),
      messagesBody({ tools: [{ description: 'nameless', input_schema: { type: 'object' } }] }),
      messagesBody({ mcp_servers: [{ type: 'url', url: 'https://mcp.example.test', name: 'x' }] }),
      messagesBody({ container: 'container_1' }),
      messagesBody({ service_tier: 'auto' }),
      messagesBody({ service_tier: 'priority' }),
      messagesBody({ stream: 'yes' }),
      messagesBody({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }] }] }),
      messagesBody({ messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_1' } }] }] })
    ]) {
      const response = await send(body);
      expect(response.status, body).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('invalid_model_request');
    }
    const badVersion = await send(messagesBody(), { 'anthropic-version': '2099-01-01' });
    expect(badVersion.status).toBe(400);
    expect(((await badVersion.json()) as { error: { code: string } }).error.code).toBe('invalid_request_headers');
    const smuggledKey = await send(messagesBody(), { 'x-api-key': 'client-supplied' });
    expect(smuggledKey.status).toBe(400);
    expect(providerRequests).toBe(0);
  });

  it('accepts only the standard service tier on the Messages route', () => {
    const configured = messagesProfile(new URL('https://localhost/v1/messages'));
    const body: Record<string, unknown> = { max_tokens: 100, messages: [], service_tier: 'standard_only' };
    expect(() => reserveBudget(body, 100, grant(configured.id, 4_096, 1_024, 1_000_000_000), configured)).not.toThrow();
  });

  it('refuses a static Messages profile that sends its key as authorization', async () => {
    const raw = {
      id: 'messages-bearer', provider: 'anthropic', model: 'claude', downstreamPath: '/v1/messages',
      upstreamUrl: 'https://api.anthropic.com/v1/messages', credentialFile: '/run/model-gateway-secrets/provider-api-key',
      credentialHeader: 'authorization', credentialScheme: 'Bearer', pricing: {}, limits: {}, testOnly: false, allowPrivateUpstream: false
    };
    await expect(loadGatewayConfig({ MODEL_GATEWAY_MODE: 'production', MODEL_GATEWAY_PROFILES_JSON: JSON.stringify([raw]) }))
      .rejects.toThrow('profiles[0] on /v1/messages must use the x-api-key credential header');
  });

  it('keeps a thinking budget below the reserved output cap and turns thinking off below its minimum', () => {
    const configured = messagesProfile(new URL('https://localhost/v1/chat/completions'));
    const kept: Record<string, unknown> = { max_tokens: 500, messages: [], thinking: { type: 'enabled', budget_tokens: 400 } };
    reserveBudget(kept, 100, grant(configured.id, 4_096, 1_024, 1_000_000_000), configured);
    expect(kept.thinking).toEqual({ type: 'enabled', budget_tokens: 400 });
    const capped: Record<string, unknown> = { max_tokens: 800, messages: [], thinking: { type: 'enabled', budget_tokens: 800 } };
    reserveBudget(capped, 100, grant(configured.id, 4_096, 1_024, 1_000_000_000), configured);
    expect(capped.thinking).toEqual({ type: 'disabled' });
    expect(capped.max_tokens).toBe(800);
    expect(capped.stream).toBe(false);
  });
});
