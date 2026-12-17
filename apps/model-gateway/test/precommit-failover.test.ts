import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import type { IncomingHttpHeaders, RequestListener } from 'node:http';
import { connect } from 'node:net';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadGatewayConfig } from '../src/config.js';
import { createGatewayRuntime, type GatewayRuntime } from '../src/gateway.js';
import { MAX_UPSTREAM_FAULTS, recordUpstreamStatus, createLeaseGrant } from '../src/lease-registry.js';
import type { BudgetReservation, GatewayConfig, GatewayProfile, LeaseIssueInput, Usage } from '../src/types.js';

/** As in model-gateway.test.ts: the fake providers need `openssl` for their certificate. */
const tlsFixturesUnavailable = process.platform === 'win32'
  && spawnSync('openssl', ['version'], { stdio: 'ignore' }).status !== 0;
const itWithTls = it.skipIf(tlsFixturesUnavailable);

let fixtureDirectory = '';
let credentialFile = '';
let certificateFile = '';
let privateKeyFile = '';
const runtimes: GatewayRuntime[] = [];
const tlsServers: TlsServer[] = [];
const AGENT_ID = 'agent_0123456789abcdefghij';

function profile(id: string, upstream: URL, overrides: Partial<GatewayProfile> = {}): GatewayProfile {
  return {
    id,
    provider: 'fake',
    model: 'shared-model',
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
      maxStreamLineBytes: 65_536
    },
    testOnly: true,
    allowPrivateUpstream: true,
    tlsCaFile: certificateFile,
    ...overrides
  };
}

/** A second account: the same kind of profile paid by another key. */
function otherAccount(id: string, upstream: URL, overrides: Partial<GatewayProfile> = {}): GatewayProfile {
  return profile(id, upstream, { credentialSecret: `other-${randomBytes(16).toString('hex')}`, ...overrides });
}

function issue(failoverProfileIds?: string[], profileId = 'primary'): LeaseIssueInput {
  return {
    leaseId: `lease-${randomBytes(16).toString('hex')}`,
    agentId: AGENT_ID,
    profileId,
    ttlMs: 30_000,
    maxInputTokens: 4_096,
    maxOutputTokens: 1_024,
    maxCostMicros: 1_000_000,
    ...(failoverProfileIds === undefined ? {} : { failoverProfileIds })
  };
}

type Provider = { upstream: URL; requests: () => number; models: string[]; headers: IncomingHttpHeaders[]; bodies: string[] };

async function fakeProvider(handler: RequestListener): Promise<Provider> {
  let requests = 0;
  const models: string[] = [];
  const headers: IncomingHttpHeaders[] = [];
  const bodies: string[] = [];
  const server = createTlsServer({ key: await readFile(privateKeyFile), cert: await readFile(certificateFile) }, (request, response) => {
    requests += 1;
    headers.push({ ...request.headers });
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      bodies.push(body);
      try { models.push(String((JSON.parse(body) as { model?: unknown }).model)); } catch { /* not JSON */ }
      handler(request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  tlsServers.push(server);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TLS server address unavailable');
  return { upstream: new URL(`https://127.0.0.1:${address.port}/v1/chat/completions`), requests: () => requests, models, headers, bodies };
}

function answer(status: number, body: string): RequestListener {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
  };
}

function controlSocketPath(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\model-gateway-${randomBytes(8).toString('hex')}`
    : join(tmpdir(), `model-gateway-${randomBytes(8).toString('hex')}.sock`);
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

async function gateway(
  profiles: GatewayProfile[],
  preCommitFailover: boolean,
  hooks?: Parameters<typeof createGatewayRuntime>[1]
): Promise<{ runtime: GatewayRuntime; baseUrl: string; controlSocket: string }> {
  const controlSocket = controlSocketPath();
  const config: GatewayConfig = {
    mode: 'test', host: '127.0.0.1', port: 0, controlSocket,
    profiles: new Map(profiles.map((entry) => [entry.id, entry])),
    preCommitFailover
  };
  const runtime = createGatewayRuntime(config, hooks, { info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  await runtime.listen();
  runtimes.push(runtime);
  const address = runtime.httpServer.address();
  if (address === null || typeof address === 'string') throw new Error('gateway address unavailable');
  return { runtime, baseUrl: `http://127.0.0.1:${address.port}`, controlSocket };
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

function send(baseUrl: string, input: LeaseIssueInput & { lease: string }, body = '{"messages":[],"max_tokens":64}', requestId = randomBytes(12).toString('base64url')): Promise<Response> {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${input.lease}`,
      'content-type': 'application/json',
      'x-agent-id': input.agentId,
      'x-model-profile': input.profileId,
      'x-request-id': requestId
    },
    body
  });
}

beforeAll(async () => {
  fixtureDirectory = await realpath(await mkdtemp(join(tmpdir(), 'model-gateway-failover-')));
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

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(tlsServers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

afterAll(async () => {
  await rm(fixtureDirectory, { recursive: true, force: true });
});

describe('pre-commit failover flag', () => {
  it('is off unless MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED is exactly true', async () => {
    const base = { MODEL_GATEWAY_MODE: 'test', MODEL_GATEWAY_DYNAMIC_MODE: 'true' };
    expect((await loadGatewayConfig(base)).preCommitFailover).toBe(false);
    expect((await loadGatewayConfig({ ...base, MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED: 'false' })).preCommitFailover).toBe(false);
    expect((await loadGatewayConfig({ ...base, MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED: 'true' })).preCommitFailover).toBe(true);
    await expect(loadGatewayConfig({ ...base, MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED: 'yes' })).rejects.toThrow(/must be true or false/u);
  });

  itWithTls('off, refuses a lease naming failover profiles and commits the single attempt as before', async () => {
    const primary = await fakeProvider(answer(503, '{"error":{"message":"down"}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], false);
    expect(() => running.runtime.issueLease(issue(['backup']))).toThrow('pre-commit failover is disabled');
    const refused = await control(running.controlSocket, { operation: 'issue', ...issue(['backup']) });
    expect(refused).toMatchObject({ ok: false, error: 'pre-commit failover is disabled' });

    const input = issue();
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":{"message":"down"}}');
    expect(backup.requests()).toBe(0);
  });
});

describe('lease failover validation', () => {
  itWithTls.each([
    ['the same credential', (upstream: URL) => profile('backup', upstream)],
    ['another route', (upstream: URL) => otherAccount('backup', upstream, { downstreamPath: '/v1/responses' })],
    ['another model', (upstream: URL) => otherAccount('backup', upstream, { model: 'other-model' })],
    ['another provider', (upstream: URL) => otherAccount('backup', upstream, { provider: 'other' })]
  ] as const)('refuses a failover profile with %s', async (_label, build) => {
    const provider = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', provider.upstream), build(provider.upstream)], true);
    expect(() => running.runtime.issueLease(issue(['backup']))).toThrow(/same credential|incompatible/u);
  });

  itWithTls('refuses unknown, repeated, self and too many failover profiles', async () => {
    const provider = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([
      profile('primary', provider.upstream),
      otherAccount('b1', provider.upstream), otherAccount('b2', provider.upstream), otherAccount('b3', provider.upstream)
    ], true);
    expect(() => running.runtime.issueLease(issue(['missing']))).toThrow(/unknown/u);
    expect(() => running.runtime.issueLease(issue(['b1', 'b1']))).toThrow('failoverProfileIds is invalid');
    expect(() => running.runtime.issueLease(issue(['primary']))).toThrow('failoverProfileIds is invalid');
    expect(() => running.runtime.issueLease(issue(['b1', 'b2', 'b3']))).toThrow('failoverProfileIds is invalid');
    expect(running.runtime.issueLease(issue(['b1', 'b2']))).toMatch(/^[A-Za-z0-9_-]{43,}$/u);
  });
});

describe('pre-commit failover', () => {
  itWithTls.each([401, 429, 500, 502, 503, 504, 529])('fails over from a provider %s before any byte reaches the agent', async (status) => {
    const primary = await fakeProvider(answer(status, '{"error":{"message":"primary failed"}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[{"message":{"content":"from backup"}}]}'));
    const recording = recordingHooks();
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true, recording.hooks);
    const input = issue(['backup']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('from backup');
    expect(text).not.toContain('primary failed');
    expect(primary.requests()).toBe(1);
    expect(backup.requests()).toBe(1);
    // Every candidate serves the same model, so a failover never substitutes another.
    expect(primary.models).toEqual(['shared-model']);
    expect(backup.models).toEqual(['shared-model']);
    // Two reservations on one grant: the failed attempt keeps its whole reservation, nothing resets.
    expect(recording.reserved).toHaveLength(2);
    await running.runtime.revokeAndDrain(input.leaseId);
    const settlement = running.runtime.leases.settlementFor(input.leaseId);
    expect(settlement?.requests).toBe(2);
    expect(settlement?.costMicros).toBeGreaterThanOrEqual(recording.reserved[0]!.costMicros + recording.reserved[1]!.costMicros);
  });

  itWithTls.each([400, 403, 404, 413, 422])('commits a provider %s without failing over', async (status) => {
    const primary = await fakeProvider(answer(status, '{"error":{"message":"bad request"}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true);
    const input = issue(['backup']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(status);
    expect(await response.text()).toContain('bad request');
    expect(backup.requests()).toBe(0);
  });

  itWithTls('commits the last candidate\'s own refusal and stops at the cap', async () => {
    const primary = await fakeProvider(answer(503, '{"error":{"message":"first"}}'));
    const second = await fakeProvider(answer(503, '{"error":{"message":"second"}}'));
    const third = await fakeProvider(answer(429, '{"error":{"message":"third"}}'));
    const running = await gateway([
      profile('primary', primary.upstream), otherAccount('second', second.upstream), otherAccount('third', third.upstream)
    ], true);
    const input = issue(['second', 'third']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(429);
    expect(response.headers.get('x-should-retry')).toBe('true');
    expect(await response.text()).toBe('{"error":{"message":"third"}}');
    expect([primary.requests(), second.requests(), third.requests()]).toEqual([1, 1, 1]);
  });

  itWithTls('never retries after the first byte was committed downstream', async () => {
    const primary = await fakeProvider((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', () => response.destroy());
    });
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true);
    const input = issue(['backup']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    expect(backup.requests()).toBe(0);
  });

  itWithTls('stops failing over when the grant cannot afford another attempt', async () => {
    const primary = await fakeProvider(answer(503, '{"error":{"message":"down"}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true);
    // Room for one reservation of this body, not two.
    const input = { ...issue(['backup']), maxInputTokens: 40 };
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    // The provider's own answer, not a budget refusal in its place.
    expect(response.status).toBe(503);
    expect(response.headers.get('x-should-retry')).toBe('true');
    expect(await response.text()).toBe('{"error":{"message":"down"}}');
    expect(primary.requests()).toBe(1);
    expect(backup.requests()).toBe(0);
  });

  itWithTls('reports a transport failure as itself when the next attempt cannot be reserved', async () => {
    const unreachable = await fakeProvider(answer(200, '{}'));
    const server = tlsServers.pop() as TlsServer;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', unreachable.upstream), otherAccount('backup', backup.upstream)], true);
    const input = { ...issue(['backup']), maxInputTokens: 40 };
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('model_gateway_failed');
    expect(backup.requests()).toBe(0);
  });

  itWithTls('sends each account only its own credential and otherwise the identical request', async () => {
    const primary = await fakeProvider(answer(503, '{"error":{}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const backupProfile = otherAccount('backup', backup.upstream, { sessionHeader: 'x-session-test' });
    const running = await gateway([profile('primary', primary.upstream, { sessionHeader: 'x-session-test' }), backupProfile], true);
    const input = issue(['backup']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(200);
    await response.text();
    const primaryKey = (await readFile(credentialFile, 'utf8')).trim();
    const backupKey = backupProfile.credentialSecret as string;
    const [sentPrimary, sentBackup] = [primary.headers[0]!, backup.headers[0]!];
    expect(sentPrimary.authorization).toBe(`Bearer ${primaryKey}`);
    expect(sentBackup.authorization).toBe(`Bearer ${backupKey}`);
    for (const [sent, foreign] of [[sentPrimary, backupKey], [sentBackup, primaryKey]] as const) {
      expect(JSON.stringify(sent)).not.toContain(foreign);
      expect(sent['x-api-key']).toBeUndefined();
    }
    const rest = (sent: IncomingHttpHeaders) => Object.fromEntries(Object.entries(sent).filter(([name]) => name !== 'authorization' && name !== 'host'));
    expect(rest(sentBackup)).toEqual(rest(sentPrimary));
    expect(sentPrimary['x-session-test']).toBe(AGENT_ID);
    expect(backup.bodies).toEqual(primary.bodies);
    expect(primary.bodies[0]).not.toContain(backupKey);
  });

  itWithTls.each(['cancellation', 'revocation'] as const)('stops at a %s that arrives between attempts, with both reservations kept', async (kind) => {
    const primary = await fakeProvider(answer(503, '{"error":{}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const input = issue(['backup']);
    const requestId = randomBytes(12).toString('base64url');
    const reserved: BudgetReservation[] = [];
    const holder: { running?: Awaited<ReturnType<typeof gateway>> } = {};
    const hooks = {
      reserve: async (reservation: BudgetReservation) => {
        reserved.push({ ...reservation });
        const running = holder.running;
        if (reserved.length !== 2 || !running) return;
        // Not awaited: a drain waits for this very request, which is still reserving.
        void (kind === 'cancellation' ? running.runtime.cancelAndDrain(requestId) : running.runtime.revokeAndDrain(input.leaseId));
        await new Promise((resolve) => setImmediate(resolve));
      },
      reconcile: () => undefined
    };
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true, hooks);
    holder.running = running;
    const lease = running.runtime.issueLease(input);
    const outcome = await send(running.baseUrl, { ...input, lease }, undefined, requestId).then(async (response) => ({ status: response.status, text: await response.text() }), () => undefined);
    // The agent saw no byte of either attempt: the connection closed, or the gateway's own refusal.
    if (outcome !== undefined) {
      expect(outcome.status).toBe(499);
      expect(outcome.text).not.toContain('choices');
    }
    expect(backup.requests()).toBe(0);
    expect(reserved).toHaveLength(2);
    await running.runtime.revokeAndDrain(input.leaseId);
    const settlement = running.runtime.leases.settlementFor(input.leaseId);
    expect(settlement?.requests).toBe(2);
    expect(settlement?.costMicros).toBe(reserved[0]!.costMicros + reserved[1]!.costMicros);
  });

  itWithTls('fails over when the provider cannot be reached, and records no provider fault for it', async () => {
    const unreachable = await fakeProvider(answer(200, '{}'));
    const server = tlsServers.pop() as TlsServer;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const backup = await fakeProvider(answer(200, '{"choices":[{"message":{"content":"from backup"}}]}'));
    const running = await gateway([profile('primary', unreachable.upstream), otherAccount('backup', backup.upstream)], true);
    const input = issue(['backup']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('from backup');
    expect(await control(running.controlSocket, { operation: 'upstream_faults', leaseId: input.leaseId })).toMatchObject({ sequence: 0, faults: [] });
  });

  itWithTls.each([
    ['a signed thinking block', { messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'sig' }] }] }],
    ['encrypted reasoning', { messages: [], reasoning: { encrypted_content: 'opaque' } }],
    ['a stored item reference', { messages: [{ type: 'item_reference', id: 'msg_1' }] }],
    ['a stored prompt', { messages: [], prompt: { id: 'pmpt_abc', version: '2' } }],
    ['a stored prompt id', { messages: [], metadata: { template: 'pmpt_abc' } }]
  ])('never fails over a request carrying %s', async (_label, payload) => {
    const primary = await fakeProvider(answer(503, '{"error":{"message":"down"}}'));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true);
    const input = issue(['backup']);
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) }, JSON.stringify({ ...payload, max_tokens: 64 }));
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":{"message":"down"}}');
    expect(backup.requests()).toBe(0);
  });

  itWithTls('refuses provider-stateful references before any attempt, so none is replayed across accounts', async () => {
    const primary = await fakeProvider(answer(503, '{}'));
    const backup = await fakeProvider(answer(200, '{}'));
    const responsesRoute = (upstream: URL) => new URL(upstream.href.replace('/v1/chat/completions', '/v1/responses'));
    const running = await gateway([
      profile('primary', responsesRoute(primary.upstream), { downstreamPath: '/v1/responses' }),
      otherAccount('backup', responsesRoute(backup.upstream), { downstreamPath: '/v1/responses' })
    ], true);
    const input = issue(['backup']);
    const lease = running.runtime.issueLease(input);
    const response = await fetch(`${running.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${lease}`, 'content-type': 'application/json',
        'x-agent-id': input.agentId, 'x-model-profile': input.profileId, 'x-request-id': randomBytes(12).toString('base64url')
      },
      body: JSON.stringify({ input: 'continue', previous_response_id: 'resp_123' })
    });
    expect(response.status).toBe(400);
    expect(primary.requests() + backup.requests()).toBe(0);
  });
});

describe('upstream fault relay', () => {
  itWithTls('records only provider 5xx statuses, per profile, and serves them over the control socket', async () => {
    let status = 503;
    const primary = await fakeProvider((request, response) => answer(status, '{"error":{}}')(request, response));
    const backup = await fakeProvider(answer(200, '{"choices":[]}'));
    const running = await gateway([profile('primary', primary.upstream), otherAccount('backup', backup.upstream)], true);
    const input = issue(['backup']);
    const lease = { ...input, lease: running.runtime.issueLease(input) };
    expect((await send(running.baseUrl, lease)).status).toBe(200);
    status = 429;
    expect((await send(running.baseUrl, lease)).status).toBe(200);

    const read = await control(running.controlSocket, { operation: 'upstream_faults', leaseId: input.leaseId, after: 0 });
    expect(read).toMatchObject({ ok: true, known: true, sequence: 1 });
    expect(read.faults).toEqual([expect.objectContaining({ sequence: 1, profileId: 'primary', status: 503 })]);
    const later = await control(running.controlSocket, { operation: 'upstream_faults', leaseId: input.leaseId, after: 1 });
    expect(later).toMatchObject({ ok: true, sequence: 1, faults: [] });
    // Still readable once the lease is retired, so a fault on the last turn is not lost.
    await running.runtime.revokeAndDrain(input.leaseId);
    expect(await control(running.controlSocket, { operation: 'upstream_faults', leaseId: input.leaseId })).toMatchObject({ known: true, sequence: 1 });
    expect(await control(running.controlSocket, { operation: 'upstream_faults', leaseId: 'lease-unknown' })).toMatchObject({ ok: true, known: false, faults: [] });
    expect(await control(running.controlSocket, { operation: 'upstream_faults', leaseId: input.leaseId, after: -1 })).toMatchObject({ ok: false });
  });

  itWithTls('never records the gateway\'s own failure as a provider fault', async () => {
    // A provider that is not listening: the gateway answers 502 itself.
    const closed = await fakeProvider(answer(200, '{}'));
    const server = tlsServers.pop() as TlsServer;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const running = await gateway([profile('primary', closed.upstream)], false);
    const input = issue();
    const response = await send(running.baseUrl, { ...input, lease: running.runtime.issueLease(input) });
    expect(response.status).toBe(502);
    expect(await control(running.controlSocket, { operation: 'upstream_faults', leaseId: input.leaseId })).toMatchObject({ sequence: 0, faults: [] });
  });

  it('keeps a bounded log of the newest faults', () => {
    const grant = createLeaseGrant({ agentId: AGENT_ID, profileId: 'primary', expiresAt: Date.now() + 1_000, inputTokens: 1, outputTokens: 1, costMicros: 0 });
    for (let index = 0; index < MAX_UPSTREAM_FAULTS + 5; index += 1) recordUpstreamStatus(grant, 'primary', 503, index);
    recordUpstreamStatus(grant, 'primary', 429, 0);
    recordUpstreamStatus(grant, 'primary', 499, 0);
    expect(grant.upstreamFaults.sequence).toBe(MAX_UPSTREAM_FAULTS + 5);
    expect(grant.upstreamFaults.entries).toHaveLength(MAX_UPSTREAM_FAULTS);
    expect(grant.upstreamFaults.entries[0]?.sequence).toBe(6);
  });

  it('drops a profile\'s unread faults once the provider answers that profile again', () => {
    const grant = createLeaseGrant({ agentId: AGENT_ID, profileId: 'primary', expiresAt: Date.now() + 1_000, inputTokens: 1, outputTokens: 1, costMicros: 0 });
    recordUpstreamStatus(grant, 'primary', 503, 1);
    recordUpstreamStatus(grant, 'backup', 502, 2);
    recordUpstreamStatus(grant, 'primary', 200, 3);
    expect(grant.upstreamFaults.entries).toEqual([{ sequence: 2, profileId: 'backup', status: 502, at: 2 }]);
    expect(grant.upstreamFaults.sequence).toBe(2);
  });
});
