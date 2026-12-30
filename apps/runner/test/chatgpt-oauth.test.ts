import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveDeploymentProfile } from '@cloud-harness/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatGptCredentialStore } from '../src/chatgpt-oauth/credential-store.js';
import { evaluateChatGptEligibility } from '../src/chatgpt-oauth/eligibility.js';
import { ChatGptPlanError } from '../src/chatgpt-oauth/errors.js';
import { AuthorizationAttempt, ISSUER, TOKEN_URL, type FetchLike } from '../src/chatgpt-oauth/oauth.js';
import { toPlanRequest } from '../src/chatgpt-oauth/responses.js';
import { ChatGptPlanService } from '../src/chatgpt-oauth/session.js';
import { chatGptCommand, readCallback } from '../src/cli/chatgpt-oauth.js';
import { main } from '../src/cli/cloud-harness.js';
import { SecretKeyring } from '../src/secret-keyring.js';

const ENABLED = { CHATGPT_OAUTH_ENABLED: 'true', CHATGPT_OAUTH_DEPLOYMENT: 'local' };
const REDIRECT = 'http://127.0.0.1:1455/auth/callback';
const CLIENT_ID = 'oaiapp_test';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

type Call = { url: string; form: Record<string, string>; body: unknown; authorization: string | null };

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });

const sse = (...events: unknown[]) => new Response(events.map((event) => `event: x\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(''));

const completed = { type: 'response.completed', response: { usage: { input_tokens: 7, output_tokens: 3 } } };

function idToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signed = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
  return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')}`;
}

/** A stand-in for auth.openai.com and api.openai.com. Token values are synthetic. */
function fakeOpenAi() {
  const calls: Call[] = [];
  const state = {
    nonce: '',
    now: 1_800_000_000_000,
    subject: 'user-1',
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    refreshes: 0,
    refreshFailure: undefined as Response | undefined,
    api: undefined as ((call: Call) => Response) | undefined,
    claims: {} as Record<string, unknown>
  };
  const fetcher: FetchLike = async (url, init) => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    const form = url.startsWith(ISSUER) ? Object.fromEntries(new URLSearchParams(raw)) : {};
    const call: Call = {
      url,
      form,
      body: url.startsWith(ISSUER) || raw === '' ? undefined : JSON.parse(raw) as unknown,
      authorization: new Headers(init?.headers).get('authorization')
    };
    calls.push(call);
    expect(init?.redirect).toBe('error');
    if (url.endsWith('/.well-known/openid-configuration')) {
      return json({ jwks_uri: `${ISSUER}/jwks`, revocation_endpoint: `${ISSUER}/revoke` });
    }
    if (url === `${ISSUER}/jwks`) return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
    if (url === `${ISSUER}/revoke`) return new Response(null, { status: 200 });
    if (url === TOKEN_URL) {
      if (form['grant_type'] === 'refresh_token') {
        if (state.refreshFailure) return state.refreshFailure.clone();
        state.refreshes += 1;
        // Slow enough that concurrent callers overlap the refresh.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return json({ access_token: `access-${state.refreshes}`, refresh_token: `refresh-${state.refreshes}`, expires_in: 3600 });
      }
      return json({
        access_token: 'access-0', refresh_token: 'refresh-0', expires_in: 3600, scope: state.scope,
        id_token: idToken({ iss: ISSUER, aud: CLIENT_ID, sub: state.subject, email: 'a@example.com', nonce: state.nonce, exp: state.now / 1_000 + 3600, ...state.claims })
      });
    }
    return state.api?.(call) ?? sse(completed);
  };
  return { calls, state, fetcher };
}

let directory: string;
let stores: ChatGptCredentialStore[];
let provider: ReturnType<typeof fakeOpenAi>;

const keyring = () => new SecretKeyring(1, [{ version: 1, key: Buffer.alloc(32, 7) }]);

function openStore(): ChatGptCredentialStore {
  const store = new ChatGptCredentialStore(join(directory, 'state', 'chatgpt-oauth.db'), keyring());
  stores.push(store);
  return store;
}

function service(environment: Record<string, string> = ENABLED, store = openStore()): ChatGptPlanService {
  return new ChatGptPlanService({ store, environment, fetcher: provider.fetcher, now: () => provider.state.now });
}

/** The callback OpenAI would send for the URL this attempt opened. */
function callbackFor(authorizationUrl: string, extra: Record<string, string> = {}): string {
  const sent = new URL(authorizationUrl).searchParams;
  provider.state.nonce = sent.get('nonce')!;
  const url = new URL(sent.get('redirect_uri')!);
  url.search = new URLSearchParams({ code: 'code-1', state: sent.get('state')!, client_id: CLIENT_ID, ...extra }).toString();
  return url.toString();
}

async function connect(plan: ChatGptPlanService, principal = 'owner'): Promise<void> {
  const attempt = plan.startAuthorization(principal, REDIRECT);
  await plan.completeAuthorization(principal, attempt, callbackFor(attempt.authorizationUrl()));
}

const rejection = async (promise: Promise<unknown>): Promise<ChatGptPlanError> => {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ChatGptPlanError);
  return error as ChatGptPlanError;
};

const revoked = () => provider.calls.filter((call) => call.url === `${ISSUER}/revoke`).map((call) => call.form['token']);

const ask = { model: 'gpt-test', input: [{ role: 'user', content: 'hi' }] };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'chatgpt-oauth-'));
  stores = [];
  provider = fakeOpenAi();
});

afterEach(() => {
  for (const store of stores) {
    try { store.close(); } catch { /* A command under test already closed it. */ }
  }
  rmSync(directory, { recursive: true, force: true });
});

describe('ChatGPT plan eligibility gate', () => {
  it.each([
    ['nothing set', {}],
    ['flag only', { CHATGPT_OAUTH_ENABLED: 'true' }],
    ['deployment only', { CHATGPT_OAUTH_DEPLOYMENT: 'local' }],
    ['a truthy but inexact flag', { ...ENABLED, CHATGPT_OAUTH_ENABLED: '1' }],
    ['a hosted deployment value', { ...ENABLED, CHATGPT_OAUTH_DEPLOYMENT: 'hosted' }],
    ['cloudflare-access', { ...ENABLED, AUTH_MODE: 'cloudflare-access' }],
    ['oidc', { ...ENABLED, AUTH_MODE: 'oidc' }],
    ['a public host', { ...ENABLED, API_PUBLIC_HOSTS: 'localhost,harness.example.com' }]
  ])('refuses %s', (_label, environment) => {
    expect(evaluateChatGptEligibility(environment).eligible).toBe(false);
  });

  it('allows an opted-in local owner-bearer instance', () => {
    expect(evaluateChatGptEligibility({ ...ENABLED, AUTH_MODE: 'owner-bearer', API_PUBLIC_HOSTS: 'localhost,127.0.0.1:3000' })).toEqual({ eligible: true });
  });

  it('is never turned on by a deployment profile', () => {
    for (const profile of ['minimal', 'standard', 'autonomous']) {
      const resolved = resolveDeploymentProfile({ CLOUD_HARNESS_PROFILE: profile });
      expect(evaluateChatGptEligibility(resolved.environment).eligible).toBe(false);
    }
  });

  it('stops a connected account when the gate closes, before any request leaves', async () => {
    const environment: Record<string, string> = { ...ENABLED };
    const plan = service(environment);
    await connect(plan);
    delete environment['CHATGPT_OAUTH_ENABLED'];
    const before = provider.calls.length;
    expect((await rejection(plan.createResponse('owner', ask))).code).toBe('not_eligible');
    expect((await rejection(plan.listModels('owner'))).code).toBe('not_eligible');
    expect(() => plan.startAuthorization('owner', REDIRECT)).toThrow(/not available/u);
    expect(provider.calls.length).toBe(before);
    expect(await plan.disconnect('owner')).toEqual({ disconnected: true, revocationConfirmed: true });
  });
});

describe('ChatGPT sign-in', () => {
  it('sends the documented authorization request and a matching PKCE exchange', async () => {
    const plan = service();
    const attempt = plan.startAuthorization('owner', REDIRECT);
    const sent = new URL(attempt.authorizationUrl()).searchParams;
    expect(Object.fromEntries(sent)).toMatchObject({
      client_id: 'dynamic_agent_client', agent_name_hint: 'Cloud Harness MCP', response_type: 'code',
      redirect_uri: REDIRECT, resource: 'https://api.openai.com/v1', code_challenge_method: 'S256'
    });
    expect(sent.get('scope')).toContain('chatgpt.tokens.use.direct');
    expect(sent.get('ext_agent_host_id')).toMatch(/^urn:uuid:/u);
    await plan.completeAuthorization('owner', attempt, callbackFor(attempt.authorizationUrl()));
    const exchange = provider.calls.find((call) => call.url === TOKEN_URL)!.form;
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(exchange['code_verifier']!).digest('base64url')).toBe(sent.get('code_challenge'));
    expect(exchange).toMatchObject({ client_id: CLIENT_ID, redirect_uri: REDIRECT });
    expect(exchange).not.toHaveProperty('client_secret');
    expect(plan.status('owner')).toMatchObject({ state: 'connected', email: 'a@example.com' });
  });

  it('spends an attempt once, so a replayed callback is refused', async () => {
    const plan = service();
    const attempt = plan.startAuthorization('owner', REDIRECT);
    const callback = callbackFor(attempt.authorizationUrl());
    await plan.completeAuthorization('owner', attempt, callback);
    expect((await rejection(attempt.complete(callback))).code).toBe('authorization_replayed');
    expect(provider.calls.filter((call) => call.url === TOKEN_URL)).toHaveLength(1);
  });

  it.each([
    ['a wrong state', { state: 'other' }, 'authorization_invalid'],
    ['a denial', { error: 'access_denied' }, 'authorization_denied'],
    ['no issued client', { client_id: 'dynamic_agent_client' }, 'authorization_invalid']
  ])('refuses %s without exchanging a code', async (_label, extra, code) => {
    const attempt = service().startAuthorization('owner', REDIRECT);
    expect((await rejection(attempt.complete(callbackFor(attempt.authorizationUrl(), extra)))).code).toBe(code);
    expect(provider.calls).toHaveLength(0);
  });

  it('refuses a callback on another address and an expired attempt', async () => {
    let now = 0;
    const attempt = new AuthorizationAttempt({ hostId: 'urn:uuid:x', redirectUri: REDIRECT, now: () => now });
    const callback = callbackFor(attempt.authorizationUrl());
    expect((await rejection(attempt.complete(callback.replace('127.0.0.1', 'localhost')))).code).toBe('authorization_invalid');
    now = 11 * 60_000;
    expect((await rejection(attempt.complete(callback))).code).toBe('authorization_expired');
    expect(() => new AuthorizationAttempt({ hostId: 'h', redirectUri: 'https://harness.example.com/auth/callback' })).toThrow(/127\.0\.0\.1/u);
  });

  it.each([
    ['audience', { aud: 'other' }],
    ['nonce', { nonce: 'other' }],
    ['issuer', { iss: 'https://evil.example' }],
    ['expiry', { exp: 1 }]
  ])('refuses an ID token with the wrong %s and stores nothing', async (_label, claims) => {
    provider.state.claims = claims;
    const plan = service();
    expect((await rejection(connect(plan))).code).toBe('identity_invalid');
    expect(plan.status('owner')).toEqual({ state: 'disconnected' });
    expect(revoked()).toEqual(['refresh-0']);
  });

  it('refuses a sign-in that did not grant plan usage', async () => {
    provider.state.scope = 'openid profile email offline_access';
    const plan = service();
    expect((await rejection(connect(plan))).code).toBe('scope_not_granted');
    expect(plan.status('owner')).toEqual({ state: 'disconnected' });
    expect(revoked()).toEqual(['refresh-0']);
  });

  it('keeps the client and host IDs after disconnect and refuses another account', async () => {
    const plan = service();
    const first = new URL(plan.startAuthorization('owner', REDIRECT).authorizationUrl()).searchParams.get('ext_agent_host_id');
    await connect(plan);
    await plan.disconnect('owner');
    expect(plan.status('owner')).toMatchObject({ state: 'reauthorization_required' });
    const again = new URL(plan.startAuthorization('owner', REDIRECT).authorizationUrl()).searchParams;
    expect(again.get('client_id')).toBe(CLIENT_ID);
    expect(again.get('ext_agent_host_id')).toBe(first);
    expect(again.has('agent_name_hint')).toBe(false);
    provider.state.subject = 'someone-else';
    expect((await rejection(connect(plan))).code).toBe('identity_invalid');
  });
});

describe('ChatGPT token lifecycle', () => {
  it('revokes the live sign-in that a reconnect replaces', async () => {
    const plan = service();
    await connect(plan);
    expect(revoked()).toEqual([]);
    provider.state.now += 3600_000;
    await plan.createResponse('owner', ask);
    await connect(plan);
    expect(revoked()).toEqual(['refresh-1']);
    expect(plan.status('owner')).toMatchObject({ state: 'connected' });
  });

  it('replaces the stored registration on request, keeping it until the new sign-in succeeds', async () => {
    const plan = service();
    await connect(plan);
    provider.state.subject = 'someone-else';
    provider.state.claims = { aud: 'oaiapp_next' };
    const attempt = plan.startAuthorization('owner', REDIRECT, { newClient: true });
    const sent = new URL(attempt.authorizationUrl()).searchParams;
    expect(sent.get('client_id')).toBe('dynamic_agent_client');
    await plan.completeAuthorization('owner', attempt, callbackFor(attempt.authorizationUrl(), { client_id: 'oaiapp_next' }));
    expect(provider.calls.filter((call) => call.url === `${ISSUER}/revoke`).map((call) => call.form['client_id'])).toEqual([CLIENT_ID]);
    expect(new URL(plan.startAuthorization('owner', REDIRECT).authorizationUrl()).searchParams.get('client_id')).toBe('oaiapp_next');
  });

  it('refreshes once when concurrent callers, on two store handles, find the token expiring', async () => {
    const first = service();
    await connect(first);
    const second = service();
    provider.state.now += 3600_000;
    await Promise.all([first.createResponse('owner', ask), second.createResponse('owner', ask), first.createResponse('owner', ask)]);
    expect(provider.state.refreshes).toBe(1);
    const bearers = provider.calls.filter((call) => call.url.endsWith('/responses')).map((call) => call.authorization);
    expect(bearers).toEqual(['Bearer access-1', 'Bearer access-1', 'Bearer access-1']);
  });

  it('uses the rotated refresh token after a restart', async () => {
    const store = openStore();
    const plan = service(ENABLED, store);
    await connect(plan);
    provider.state.now += 3600_000;
    await plan.listModels('owner').catch(() => undefined);
    store.close();
    provider.state.now += 3600_000;
    await service().createResponse('owner', ask);
    const refreshes = provider.calls.filter((call) => call.form['grant_type'] === 'refresh_token');
    expect(refreshes.map((call) => call.form['refresh_token'])).toEqual(['refresh-0', 'refresh-1']);
    expect(refreshes[0]!.form).not.toHaveProperty('scope');
  });

  it('requires a new sign-in after a terminal refresh error', async () => {
    const plan = service();
    await connect(plan);
    provider.state.now += 3600_000;
    provider.state.refreshFailure = json({ error: 'refresh_token_reused' }, 400);
    expect((await rejection(plan.createResponse('owner', ask))).code).toBe('reauthorization_required');
    expect(plan.status('owner')).toMatchObject({ state: 'reauthorization_required' });
  });

  it('keeps the credentials when the token endpoint is briefly down', async () => {
    const plan = service();
    await connect(plan);
    provider.state.now += 3600_000;
    provider.state.refreshFailure = json({}, 503);
    expect((await rejection(plan.createResponse('owner', ask))).code).toBe('provider_unavailable');
    provider.state.refreshFailure = undefined;
    await plan.createResponse('owner', ask);
    expect(plan.status('owner')).toMatchObject({ state: 'connected' });
  });

  it('isolates principals, including a row copied between them', async () => {
    const store = openStore();
    const plan = service(ENABLED, store);
    await connect(plan, 'alice');
    expect(plan.status('bob')).toEqual({ state: 'disconnected' });
    expect((await rejection(plan.createResponse('bob', ask))).code).toBe('not_connected');
    const { DatabaseSync } = await import('node:sqlite');
    const database = new DatabaseSync(join(directory, 'state', 'chatgpt-oauth.db'));
    database.exec("INSERT INTO accounts SELECT 'bob', key_version, nonce, ciphertext, auth_tag FROM accounts WHERE principal_id = 'alice'");
    database.close();
    expect(() => plan.status('bob')).toThrow();
  });

  it('writes no token or email in the clear and keeps the files private', async () => {
    const plan = service();
    await connect(plan);
    const stateDirectory = join(directory, 'state');
    for (const name of readdirSync(stateDirectory)) {
      const content = readFileSync(join(stateDirectory, name)).toString('latin1');
      for (const secret of ['access-0', 'refresh-0', 'a@example.com']) expect(content).not.toContain(secret);
    }
    if (process.platform !== 'win32') expect(statSync(join(stateDirectory, 'chatgpt-oauth.db')).mode & 0o777).toBe(0o600);
  });
});

describe('ChatGPT plan requests', () => {
  it('rewrites a request into the accepted shape', () => {
    const tool = { type: 'function', name: 'files_read', parameters: {} };
    const request = toPlanRequest({
      model: 'gpt-test', store: true, stream: false, max_output_tokens: 100, temperature: 1, user: 'u',
      input: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'hi' }], tools: [tool]
    });
    expect(request).toEqual({
      model: 'gpt-test', store: false, stream: true,
      input: [{ type: 'additional_tools', role: 'developer', tools: [tool] }, { role: 'developer', content: 'rules' }, { role: 'user', content: 'hi' }]
    });
  });

  it.each([
    ['previous_response_id', { previous_response_id: 'resp_1' }],
    ['background', { background: true }],
    ['a hosted tool', { tools: [{ type: 'file_search' }] }],
    ['tool_search', { tools: [{ type: 'tool_search' }] }]
  ])('refuses %s', (_label, extra) => {
    expect(() => toPlanRequest({ ...ask, ...extra })).toThrow(ChatGptPlanError);
  });

  it('collects streamed text, tool calls and usage', async () => {
    const plan = service();
    await connect(plan);
    provider.state.api = () => sse(
      { type: 'response.output_text.delta', delta: 'Hel' },
      { type: 'response.output_text.delta', delta: 'lo' },
      { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'harness_ping', arguments: '{}' } },
      completed
    );
    expect(await plan.createResponse('owner', ask)).toEqual({
      text: 'Hello', toolCalls: [{ callId: 'c1', name: 'harness_ping', arguments: '{}' }], usage: { inputTokens: 7, outputTokens: 3 }
    });
  });

  it('lists only the models the account may show', async () => {
    const plan = service();
    await connect(plan);
    provider.state.api = () => json({ models: [{ slug: 'a', display_name: 'A', visibility: 'list' }, { slug: 'b', visibility: 'hide' }] });
    expect(await plan.listModels('owner')).toEqual([{ slug: 'a', displayName: 'A' }]);
  });

  it.each([
    [401, {}, 'provider_unauthorized'],
    [403, { detail: 'region' }, 'provider_forbidden'],
    [403, { error: { code: 'subscription_sharing_user_not_eligible' } }, 'provider_forbidden'],
    [429, { error: { code: 'subscription_sharing_usage_limit_exceeded' } }, 'quota_exceeded'],
    [400, { error: { code: 'subscription_sharing_unsupported_capability' } }, 'unsupported_request'],
    [503, {}, 'provider_unavailable']
  ])('maps HTTP %s to %o without retrying or echoing the body', async (status, body, code) => {
    const plan = service();
    await connect(plan);
    provider.state.api = () => json({ ...body, echoed: 'access-0' }, status, { 'x-request-id': 'req_1' });
    const error = await rejection(plan.createResponse('owner', ask));
    expect(error).toMatchObject({ code, status, requestId: 'req_1' });
    expect(`${error.message} ${error.stack}`).not.toContain('access-0');
    expect(provider.calls.filter((call) => call.url.endsWith('/responses'))).toHaveLength(1);
  });

  it.each([
    ['quota after the stream began', [{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }], 'quota_exceeded'],
    ['an unnamed failure', [{ type: 'response.failed', response: {} }], 'response_failed'],
    ['an incomplete response', [{ type: 'response.incomplete' }], 'response_failed'],
    ['a truncated stream', [{ type: 'response.output_text.delta', delta: 'par' }], 'stream_interrupted']
  ])('does not report %s as success', async (_label, events, code) => {
    const plan = service();
    await connect(plan);
    provider.state.api = () => sse(...events);
    expect((await rejection(plan.createResponse('owner', ask))).code).toBe(code);
  });
});

describe('cloud-harness chatgpt', () => {
  const run = async (argv: string[], environment: Record<string, string> = ENABLED) => {
    let text = '';
    const output = { out: (value: string) => { text += value; }, err: (value: string) => { text += value; } };
    const code = await chatGptCommand(argv, output, environment, {
      openStore,
      fetcher: provider.fetcher,
      readCallback: async (_redirect, _manual, url) => callbackFor(url)
    });
    return { code, text };
  };

  beforeEach(() => { provider.state.now = Date.now(); });

  it('connects, verifies a harmless tool call and disconnects without printing a token', async () => {
    provider.state.api = (call) => call.url.endsWith('/models')
      ? json({ models: [{ slug: 'gpt-test', display_name: 'GPT Test', visibility: 'list' }] })
      : sse({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c', name: 'harness_ping', arguments: '{}' } }, completed);
    let transcript = '';
    for (const argv of [['connect'], ['status'], ['models'], ['verify', '--model', 'gpt-test'], ['disconnect']]) {
      const result = await run(argv);
      expect(result.code, result.text).toBe(0);
      transcript += result.text;
    }
    expect(transcript).toContain('tool call received; tokens in/out 7/3');
    expect(transcript).toContain('Disconnected and revoked.');
    for (const secret of ['access-0', 'refresh-0', 'code-1']) expect(transcript).not.toContain(secret);
  });

  it('is refused by default through the main CLI and opens no store', async () => {
    let text = '';
    const output = { out: (value: string) => { text += value; }, err: (value: string) => { text += value; } };
    expect(await main(['chatgpt', 'connect'], output, {})).toBe(1);
    expect(text).toContain('chatgpt: disabled.');
  });

  it('keeps its store beside the runner state database, using the runner keyring', async () => {
    vi.stubEnv('STATE_DB', join(directory, 'runner', 'harness.db'));
    vi.stubEnv('RUNNER_TOKEN', 'runner-service-token-value-0123456789ab');
    vi.stubEnv('SECRET_KEYRING', JSON.stringify({ activeVersion: 1, keys: [{ version: 1, key: Buffer.alloc(32, 7).toString('base64') }] }));
    let text = '';
    const output = { out: (value: string) => { text += value; }, err: (value: string) => { text += value; } };
    expect(await chatGptCommand(['status'], output, ENABLED), text).toBe(0);
    expect(text).toBe('disconnected\n');
    expect(statSync(join(directory, 'runner', 'chatgpt-oauth.db')).isFile()).toBe(true);
    vi.unstubAllEnvs();
  });

  it('prints usage for an unknown command or a verify without a model', async () => {
    expect((await run(['token'])).code).toBe(2);
    expect((await run(['verify'])).code).toBe(2);
  });

  it('accepts only the loopback callback that carries the state', async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => resolve(free));
      });
    });
    const redirect = `http://127.0.0.1:${port}/auth/callback`;
    let listening: () => void;
    const ready = new Promise<void>((resolve) => { listening = resolve; });
    const pending = readCallback(redirect, false, `https://auth.openai.com/x?state=good`, { out: () => listening(), err: () => undefined });
    await ready;
    const malformed = await new Promise<number>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '//[' }, (response) => { response.resume(); resolve(response.statusCode!); }).on('error', reject);
    });
    expect(malformed).toBe(404);
    expect((await fetch(`${redirect}?state=bad&code=x`)).status).toBe(404);
    expect((await fetch(`${redirect}?state=good&code=y`)).status).toBe(200);
    expect(await pending).toBe(`${redirect}?state=good&code=y`);
  });
});
