import { createHash, createPublicKey, randomBytes, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import { ChatGptPlanError, safeIdentifier } from './errors.js';

// The documented endpoints for open-source clients. They are constants: no setting can point a
// sign-in or a token at another host.
export const ISSUER = 'https://auth.openai.com';
export const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
export const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
export const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
export const RESOURCE = 'https://api.openai.com/v1';
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
export const CALLBACK_PATH = '/auth/callback';
export const DEFAULT_CALLBACK_PORT = 1455;
const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
/** This app's own name. It never presents itself as another client. */
const AGENT_NAME = 'Cloud Harness MCP';
const ATTEMPT_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 30_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The ID token is checked at sign-in and then discarded, so it is never stored or printed. */
export type TokenSet = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
};

export type Identity = { subject: string; email: string | undefined };

export type AuthorizedSession = TokenSet & Identity & { clientId: string };

const randomValue = (): string => randomBytes(32).toString('base64url');

async function call(fetcher: FetchLike, url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw new ChatGptPlanError('provider_unavailable', 'Could not reach OpenAI.');
  }
}

async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  const value = await response.json().catch(() => undefined) as unknown;
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const UNUSABLE_REFRESH_CODES = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused'
]);

async function tokenRequest(fetcher: FetchLike, form: Record<string, string>, now: number): Promise<TokenSet & { idToken: string | undefined }> {
  const response = await call(fetcher, TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString()
  });
  const body = await jsonBody(response);
  if (!response.ok) {
    const error = body['error'];
    const providerCode = safeIdentifier(typeof error === 'string' ? error : (error as { code?: unknown } | undefined)?.code);
    const details = { status: response.status, providerCode };
    if (providerCode && UNUSABLE_REFRESH_CODES.has(providerCode)) {
      throw new ChatGptPlanError('reauthorization_required', 'The sign-in is no longer valid. Connect again.', details);
    }
    throw new ChatGptPlanError(response.status >= 500 ? 'provider_unavailable' : 'provider_error', 'The OpenAI token request failed.', details);
  }
  const { access_token: accessToken, refresh_token: refreshToken, id_token: idToken, expires_in: expiresIn, scope } = body;
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || typeof expiresIn !== 'number' || !(expiresIn > 0)) {
    throw new ChatGptPlanError('provider_error', 'The OpenAI token response was incomplete.', { status: response.status });
  }
  return {
    accessToken,
    refreshToken,
    idToken: typeof idToken === 'string' ? idToken : undefined,
    expiresAt: now + expiresIn * 1_000,
    scopes: typeof scope === 'string' ? scope.split(' ').filter(Boolean) : []
  };
}

/** The discovery document's endpoints are used only while they stay on the issuer's origin. */
async function discoveredEndpoint(fetcher: FetchLike, name: 'jwks_uri' | 'revocation_endpoint'): Promise<string> {
  const response = await call(fetcher, DISCOVERY_URL);
  const value = response.ok ? (await jsonBody(response))[name] : undefined;
  if (typeof value !== 'string' || !value.startsWith(`${ISSUER}/`)) {
    throw new ChatGptPlanError('provider_error', `OpenAI discovery did not name a usable ${name}.`, { status: response.status });
  }
  return value;
}

function decodeSegment(segment: string | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(segment ?? '', 'base64url').toString('utf8')) as unknown;
    if (value !== null && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // Reported below with every other malformed token.
  }
  throw new ChatGptPlanError('identity_invalid', 'The ID token is malformed.');
}

async function validateIdToken(fetcher: FetchLike, idToken: string, expected: { clientId: string; nonce: string; now: number }): Promise<Identity> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new ChatGptPlanError('identity_invalid', 'The ID token is malformed.');
  const header = decodeSegment(parts[0]);
  const claims = decodeSegment(parts[1]);
  if (header['alg'] !== 'RS256') throw new ChatGptPlanError('identity_invalid', 'The ID token uses an unexpected algorithm.');
  const response = await call(fetcher, await discoveredEndpoint(fetcher, 'jwks_uri'));
  const keys = response.ok ? (await jsonBody(response))['keys'] : undefined;
  const key = Array.isArray(keys) ? (keys as JsonWebKey[]).find((candidate) => candidate['kid'] === header['kid'] && candidate.kty === 'RSA') : undefined;
  if (!key) throw new ChatGptPlanError('identity_invalid', 'The ID token signing key is unknown.');
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  if (!verifySignature('RSA-SHA256', signed, createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2]!, 'base64url'))) {
    throw new ChatGptPlanError('identity_invalid', 'The ID token signature is invalid.');
  }
  const seconds = expected.now / 1_000;
  const audience = Array.isArray(claims['aud']) ? claims['aud'] : [claims['aud']];
  if (claims['iss'] !== ISSUER || !audience.includes(expected.clientId) || claims['nonce'] !== expected.nonce ||
      typeof claims['exp'] !== 'number' || claims['exp'] < seconds - CLOCK_SKEW_SECONDS ||
      typeof claims['sub'] !== 'string' || claims['sub'] === '') {
    throw new ChatGptPlanError('identity_invalid', 'The ID token claims do not match this sign-in.');
  }
  return { subject: claims['sub'], email: typeof claims['email'] === 'string' ? claims['email'] : undefined };
}

/**
 * One sign-in attempt. Its state, nonce and PKCE verifier live only in memory and are spent by the
 * first callback that carries the right state, so a callback cannot be replayed.
 */
export class AuthorizationAttempt {
  private readonly state = randomValue();
  private readonly nonce = randomValue();
  private readonly verifier = randomValue();
  private readonly createdAt: number;
  private spent = false;

  constructor(private readonly input: {
    hostId: string;
    redirectUri: string;
    /** Set when this account already registered the client. */
    existing?: { clientId: string; subject: string } | undefined;
    fetcher?: FetchLike;
    now?: () => number;
  }) {
    const redirect = new URL(input.redirectUri);
    if (redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || redirect.pathname !== CALLBACK_PATH) {
      throw new ChatGptPlanError('authorization_invalid', `The redirect URI must be http://127.0.0.1:<port>${CALLBACK_PATH}.`);
    }
    this.createdAt = this.now();
  }

  private now(): number {
    return (this.input.now ?? Date.now)();
  }

  authorizationUrl(): string {
    const { existing, hostId, redirectUri } = this.input;
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: existing?.clientId ?? DYNAMIC_CLIENT_ID,
      // No `id_token_hint`: the URL is printed for the user, and a token must not be.
      ...(existing ? {} : { agent_name_hint: AGENT_NAME }),
      ext_agent_host_id: hostId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: SCOPES,
      resource: RESOURCE,
      state: this.state,
      nonce: this.nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(this.verifier).digest('base64url')
    }).toString();
    return url.toString();
  }

  /** `callbackUrl` is the full URL OpenAI redirected the browser to. */
  async complete(callbackUrl: string): Promise<AuthorizedSession> {
    let callback: URL;
    try {
      callback = new URL(callbackUrl);
    } catch {
      throw new ChatGptPlanError('authorization_invalid', 'The callback is not a URL.');
    }
    const expected = new URL(this.input.redirectUri);
    if (callback.origin !== expected.origin || callback.pathname !== expected.pathname) {
      throw new ChatGptPlanError('authorization_invalid', 'The callback does not match the redirect URI.');
    }
    if (this.spent) throw new ChatGptPlanError('authorization_replayed', 'This sign-in attempt was already used. Start again.');
    // A wrong state does not spend the attempt: a stray local request must not cancel the sign-in.
    if (callback.searchParams.get('state') !== this.state) {
      throw new ChatGptPlanError('authorization_invalid', 'The callback state does not match.');
    }
    this.spent = true;
    if (this.now() - this.createdAt > ATTEMPT_TTL_MS) {
      throw new ChatGptPlanError('authorization_expired', 'The sign-in attempt expired. Start again.');
    }
    const error = callback.searchParams.get('error');
    if (error !== null) {
      throw new ChatGptPlanError('authorization_denied', 'OpenAI did not authorize the sign-in.', { providerCode: safeIdentifier(error) });
    }
    const code = callback.searchParams.get('code');
    const issued = callback.searchParams.get('client_id');
    const existing = this.input.existing;
    if (existing && issued !== null && issued !== existing.clientId) {
      throw new ChatGptPlanError('authorization_invalid', 'The callback names a different client registration.');
    }
    const clientId = existing?.clientId ?? issued;
    if (!code || !clientId || clientId === DYNAMIC_CLIENT_ID) {
      throw new ChatGptPlanError('authorization_invalid', 'The callback has no authorization code or issued client ID.');
    }
    const fetcher = this.input.fetcher ?? fetch;
    const { idToken, ...tokens } = await tokenRequest(fetcher, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: this.verifier,
      redirect_uri: this.input.redirectUri,
      resource: RESOURCE
    }, this.now());
    try {
      if (!idToken) throw new ChatGptPlanError('identity_invalid', 'OpenAI returned no ID token.');
      const identity = await validateIdToken(fetcher, idToken, { clientId, nonce: this.nonce, now: this.now() });
      if (existing && identity.subject !== existing.subject) {
        throw new ChatGptPlanError('identity_invalid', 'A different account signed in than the one registered here.');
      }
      if (!tokens.scopes.includes(PLAN_SCOPE)) {
        throw new ChatGptPlanError('scope_not_granted', 'The sign-in did not grant ChatGPT plan usage.');
      }
      return { ...tokens, ...identity, clientId };
    } catch (error) {
      // A refused sign-in is not stored, so end the session it opened.
      await revokeRefreshToken(fetcher, clientId, tokens.refreshToken);
      throw error;
    }
  }
}

/** Standard refresh. `scope` is omitted so the grant is kept. */
export async function refreshTokens(fetcher: FetchLike, clientId: string, previous: TokenSet, now: number): Promise<TokenSet> {
  const next = await tokenRequest(fetcher, {
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: previous.refreshToken,
    resource: RESOURCE
  }, now);
  return {
    accessToken: next.accessToken,
    refreshToken: next.refreshToken,
    expiresAt: next.expiresAt,
    scopes: next.scopes.length > 0 ? next.scopes : previous.scopes
  };
}

/** Ends the renewable session. Returns false when OpenAI did not confirm it. */
export async function revokeRefreshToken(fetcher: FetchLike, clientId: string, refreshToken: string): Promise<boolean> {
  try {
    const response = await call(fetcher, await discoveredEndpoint(fetcher, 'revocation_endpoint'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId }).toString()
    });
    return response.status === 200;
  } catch {
    return false;
  }
}
