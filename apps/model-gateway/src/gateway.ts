import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { DynamicGatewayRegistry } from './control.js';
import type { Server as NetServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { BudgetExhaustedError, ModelRequestError, noOpBudgetHooks, reconcileBudget, reserveBudget, settleFailedRequest, type BudgetHooks, type ReconcileResult } from './budget.js';
import { startControlServer } from './control.js';
import { failoverCompatible, LeaseRegistry, recordUpstreamStatus } from './lease-registry.js';
import { startUpstreamRequest, UpstreamError, UpstreamPreCommitFailure, type UpstreamHandle, type UpstreamResult } from './upstream.js';
import type {
  BudgetReservation,
  GatewayConfig,
  GatewayLogger,
  GatewayProfile,
  LeaseGrant,
  LeaseIssueInput
} from './types.js';

const FORBIDDEN_HEADERS = /^(?:proxy-authenticate|proxy-authorization|forwarded|x-forwarded-|x-real-ip|via|x-api-key|x-upstream)/iu;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const AGENT_ID_PATTERN = /^agent_[A-Za-z0-9_-]{20,80}$/;
const PROFILE_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;

/** Anthropic API versions the Messages route forwards; the first is sent when the caller names none. */
export const ANTHROPIC_VERSIONS: readonly string[] = Object.freeze(['2023-06-01']);
/**
 * Anthropic beta flags the Messages route forwards: exactly the flags the pinned
 * Claude Code release was seen sending (gateway tests). Any other flag is dropped.
 * The body checks in budget.ts, not this list, are what keep provider-run tools,
 * MCP servers and stored files out of a request.
 */
export const ANTHROPIC_BETAS: ReadonlySet<string> = new Set([
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'thinking-token-count-2026-05-13',
  'thinking-display-updates-2026-08-18',
  'effort-2025-11-24',
  'per-turn-control-2026-07-01',
  'mid-conversation-tool-changes-2026-07-01'
]);
const MAX_ANTHROPIC_BETA_BYTES = 1_024;

const consoleLogger: GatewayLogger = {
  info: (fields, message) => console.info(JSON.stringify({ level: 'info', message, ...fields })),
  warn: (fields, message) => console.warn(JSON.stringify({ level: 'warn', message, ...fields })),
  error: (fields, message) => console.error(JSON.stringify({ level: 'error', message, ...fields }))
};

interface ActiveRequest {
  handle?: UpstreamHandle | undefined;
  cancelled?: string;
  ready: Promise<void>;
  grant: LeaseGrant;
  abortPending(): void;
  markReady(): void;
}

export interface GatewayRuntime {
  httpServer: Server;
  leases: LeaseRegistry;
  issueLease(input: LeaseIssueInput): string;
  cancelAndDrain(requestId: string): Promise<boolean>;
  listen(): Promise<void>;
  revokeAndDrain(leaseId: string): Promise<boolean>;
  close(): Promise<void>;
}

function errorResponse(
  response: ServerResponse,
  status: number,
  code: string,
  message = code.replaceAll('_', ' '),
  details: Record<string, string | number> = {},
  retryable = false
): void {
  // A stream the upstream already ended with its own in-band error stays as sent.
  if (response.writableEnded) return;
  if (response.headersSent || response.destroyed) {
    response.destroy();
    return;
  }
  const body = Buffer.from(JSON.stringify({ error: { code, message, ...details } }));
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // Model clients retry only what this marks; a refusal by the gateway itself is final.
    'x-should-retry': retryable ? 'true' : 'false'
  });
  response.end(body);
}

/**
 * A provider connection that failed before any response arrived. A retry re-sends the whole
 * request as a new reservation, and nothing was streamed to the agent that it could repeat.
 */
function isRetryableTransportFailure(error: unknown): boolean {
  return error instanceof UpstreamError && error.usage === undefined && error.message.startsWith('upstream request failed:');
}

/**
 * Provider statuses a request may fail over from before commitment (ADR 0016 section 6): an
 * account signed out (401), throttled or out of quota (429), or a failed or unavailable provider
 * (500, 502, 503, 504, and Anthropic's 529 overloaded). Anything else is the request's own fault or
 * ambiguous, so it is committed as the provider sent it.
 */
const FAILOVER_STATUSES: ReadonlySet<number> = new Set([401, 429, 500, 502, 503, 504, 529]);

/** Keys that carry provider-issued state: encrypted reasoning, and thinking-block signatures. */
const PROVIDER_STATE_KEYS: ReadonlySet<string> = new Set(['encrypted_content', 'signature']);
/** Item and block types that refer to, or replay, state one account's provider issued. */
const PROVIDER_STATE_TYPES: ReadonlySet<string> = new Set(['item_reference', 'reasoning', 'compaction', 'thinking', 'redacted_thinking']);

/**
 * True when a request carries state a provider issued to one account: encrypted reasoning, a
 * signed or redacted thinking block, or a reference to a stored item. Such a request is never
 * failed over, because another account cannot validate it (ADR 0016 section 6: provider stateful
 * references are not replayed across accounts). Stored conversations, previous responses and file
 * ids are refused before this, in budget.ts. The body is already bounded in size.
 */
export function carriesProviderState(body: Record<string, unknown>): boolean {
  const pending: unknown[] = [body];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === null || typeof next !== 'object') continue;
    if (Array.isArray(next)) {
      pending.push(...next);
      continue;
    }
    for (const [key, value] of Object.entries(next)) {
      if (PROVIDER_STATE_KEYS.has(key) && value !== undefined && value !== null) return true;
      if (key === 'type' && typeof value === 'string' && PROVIDER_STATE_TYPES.has(value)) return true;
      // An OpenAI stored prompt is scoped to the account that saved it.
      if (key === 'prompt' && value !== null && typeof value === 'object' && !Array.isArray(value) && 'id' in value) return true;
      if (typeof value === 'string' && value.startsWith('pmpt_')) return true;
      if (value !== null && typeof value === 'object') pending.push(value);
    }
  }
  return false;
}

/** A failure that happened before any byte reached the agent and that another account may not share. */
function failsOverFrom(error: unknown): boolean {
  return error instanceof UpstreamPreCommitFailure || isRetryableTransportFailure(error);
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
}

function validateHeaders(request: IncomingMessage, maxHeaders: number, maxBytes: number): void {
  if (request.rawHeaders.length / 2 > maxHeaders) throw new Error('too many request headers');
  let bytes = 0;
  const sensitiveCounts: Record<string, number> = {};
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]?.toLowerCase() ?? '';
    const value = request.rawHeaders[index + 1] ?? '';
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value) + 4;
    if (FORBIDDEN_HEADERS.test(name)) throw new Error('forbidden request header');
    if (name === 'authorization' || name === 'x-agent-id' || name === 'x-model-profile' || name === 'x-request-id'
      || name === 'anthropic-version' || name === 'anthropic-beta') {
      sensitiveCounts[name] = (sensitiveCounts[name] ?? 0) + 1;
    }
  }
  if (bytes > maxBytes) throw new Error('request headers too large');
  // Lease, routing and protocol headers occur at most once; a missing lease is refused later as 401.
  if (Object.values(sensitiveCounts).some((count) => count !== 1)) throw new Error('required headers must occur exactly once');
  const contentType = headerValue(request, 'content-type');
  if (contentType === undefined || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) {
    throw new Error('content-type must be application/json');
  }
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = headerValue(request, 'content-length');
  if (declared !== undefined && (!/^\d+$/u.test(declared) || Number(declared) > maxBytes)) throw new Error('request body too large');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (bytes === 0) throw new Error('request body is required');
  return Buffer.concat(chunks, bytes);
}

/**
 * The Anthropic protocol headers the Messages route sends upstream: a known
 * `anthropic-version` (the default when absent) and the allowlisted subset of
 * `anthropic-beta`. No other client header reaches the provider.
 */
export function anthropicProtocolHeaders(request: IncomingMessage): Record<string, string> {
  const version = headerValue(request, 'anthropic-version') ?? ANTHROPIC_VERSIONS[0] as string;
  if (!ANTHROPIC_VERSIONS.includes(version)) throw new Error('unsupported anthropic-version');
  const beta = headerValue(request, 'anthropic-beta');
  if (beta !== undefined && Buffer.byteLength(beta) > MAX_ANTHROPIC_BETA_BYTES) throw new Error('anthropic-beta is too long');
  const betas = [...new Set((beta ?? '').split(',').map((flag) => flag.trim()).filter((flag) => ANTHROPIC_BETAS.has(flag)))];
  return { 'anthropic-version': version, ...(betas.length === 0 ? {} : { 'anthropic-beta': betas.join(',') }) };
}

function parseObjectBody(body: Buffer): Record<string, unknown> {
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error('request body must be valid UTF-8 JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('request body must be an object');
  const record = value as Record<string, unknown>;
  for (const forbidden of ['api_key', 'base_url', 'upstream_url', 'url', 'headers']) {
    if (forbidden in record) throw new Error('request body contains a forbidden routing or credential field');
  }
  return record;
}


export function createGatewayRuntime(
  config: GatewayConfig,
  hooks: BudgetHooks = noOpBudgetHooks,
  logger: GatewayLogger = consoleLogger
): GatewayRuntime {
  const leases = new LeaseRegistry();
  const active = new Map<string, ActiveRequest>();
  let controlServer: NetServer | undefined;
  const gatewayBootId = `boot_${randomBytes(12).toString('hex')}`;
  const registry: DynamicGatewayRegistry = {
    profiles: new Map(config.profiles),
    credentials: new Map(),
    snapshotDigest: '',
    gatewayBootId
  };
  const resolveProfile = (profileId: string): GatewayProfile | undefined => registry.profiles.get(profileId) ?? config.profiles.get(profileId);

  const cancelAndDrain = async (requestId: string): Promise<boolean> => {
    const request = active.get(requestId);
    if (!request) return false;
    request.cancelled = 'explicit cancellation';
    request.abortPending();
    await request.ready;
    if (request.handle) await request.handle.abort('explicit cancellation');
    return true;
  };

  const revokeAndDrain = async (leaseId: string): Promise<boolean> => {
    const binding = leases.bindingFor(leaseId);
    const revoked = leases.revoke(leaseId);
    if (!binding) return revoked;
    const requestIds = [...active.entries()]
      .filter(([, request]) => request.grant === binding)
      .map(([requestId]) => requestId);
    await Promise.all(requestIds.map((requestId) => cancelAndDrain(requestId)));
    return revoked;
  };

  const httpServer = createServer({ maxHeaderSize: 65_536, requestTimeout: 600_000, headersTimeout: 10_000 }, (request, response) => {
    void (async () => {
      if (request.method === 'GET' && request.url === '/healthz') {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end('{"ok":true}');
        return;
      }
      const profileId = headerValue(request, 'x-model-profile') ?? '';
      const agentId = headerValue(request, 'x-agent-id') ?? '';
      const profile = registry.profiles.get(profileId) ?? config.profiles.get(profileId);
      if (!profile || !PROFILE_ID_PATTERN.test(profileId) || !AGENT_ID_PATTERN.test(agentId)) {
        errorResponse(response, 401, 'invalid_gateway_lease');
        return;
      }
      if (request.method !== 'POST' || request.url !== profile.downstreamPath) {
        errorResponse(response, 404, 'unsupported_gateway_route');
        return;
      }
      const startedAt = Date.now();
      const requestId = headerValue(request, 'x-request-id') ?? randomUUID();
      if (!REQUEST_ID_PATTERN.test(requestId) || active.has(requestId)) {
        errorResponse(response, 409, 'invalid_request_id');
        return;
      }
      let protocolHeaders: Record<string, string> | undefined;
      try {
        validateHeaders(request, profile.limits.maxHeaders, profile.limits.maxHeaderBytes);
        if (profile.downstreamPath === '/v1/messages') protocolHeaders = anthropicProtocolHeaders(request);
      } catch {
        errorResponse(response, 400, 'invalid_request_headers');
        return;
      }
      const authorization = headerValue(request, 'authorization') ?? '';
      const match = /^Bearer ([A-Za-z0-9_-]{43,256})$/u.exec(authorization);
      if (!match?.[1]) {
        errorResponse(response, 401, 'invalid_gateway_lease');
        return;
      }
      let grant;
      try {
        grant = leases.consume(match[1], agentId, profileId);
      } catch {
        errorResponse(response, 401, 'invalid_gateway_lease');
        return;
      }
      let readyResolve: () => void = () => undefined;
      const current: ActiveRequest = {
        grant,
        ready: new Promise<void>((resolve) => { readyResolve = resolve; }),
        abortPending: () => request.destroy(new Error('explicit cancellation')),
        markReady: () => readyResolve()
      };
      // Before a failover attempt: a cancellation waits for the new attempt's handle, never the
      // spent one. A cancellation already waiting is released together with the new one.
      const rearm = (): void => {
        const previous = readyResolve;
        current.handle = undefined;
        current.ready = new Promise<void>((resolve) => { readyResolve = () => { previous(); resolve(); }; });
      };
      active.set(requestId, current);
      let reservation: BudgetReservation | undefined;
      let settled = false;
      const settle = (result: ReconcileResult): void => {
        settled = true;
        if (result.overrunCostMicros > 0) logger.warn({ requestId, agentId, profileId }, 'provider usage exceeded reservation');
      };
      const requestDeadline = setTimeout(() => {
        request.destroy(new Error('gateway request deadline exceeded'));
        response.destroy();
      }, profile.limits.deadlineMs);
      try {
        const rawBody = await readBoundedBody(request, profile.limits.maxRequestBytes);
        // The lease's own profile first, then its failover profiles while failover is enabled. A
        // profile a later snapshot removed or made incompatible is skipped, never failed over to.
        // A request carrying provider-issued state is never sent to another account.
        const failover = config.preCommitFailover === true && grant.failoverProfileIds.length > 0
          && !carriesProviderState(parseObjectBody(rawBody));
        const candidates = [profile, ...(failover ? grant.failoverProfileIds : [])
          .map((id) => resolveProfile(id))
          .filter((candidate): candidate is GatewayProfile => candidate !== undefined && failoverCompatible(profile, candidate))];
        let result: UpstreamResult | undefined;
        for (let attempt = 0; result === undefined; attempt += 1) {
          if (attempt > 0) {
            if (current.cancelled !== undefined) throw new Error(current.cancelled);
            rearm();
          }
          const target = candidates[attempt] as GatewayProfile;
          const next = candidates[attempt + 1];
          // An attempt is last when no candidate follows or the grant could not reserve the next one,
          // so the agent gets the provider's own answer, never a budget refusal in its place. Checked
          // on a copy of the grant, which already holds this attempt's reservation.
          const affordsNext = (): boolean => {
            if (next === undefined) return false;
            try {
              reserveBudget(parseObjectBody(rawBody), rawBody.byteLength, { ...grant, accounting: { ...grant.accounting } }, next);
              return true;
            } catch {
              return false;
            }
          };
          const last = next === undefined;
          // Each attempt parses the caller's body afresh, since a reservation rewrites it for its profile.
          const parsed = parseObjectBody(rawBody);
          // A fresh reservation on the same grant: a failed attempt keeps its whole reservation, so
          // every attempt is charged conservatively and the budget never resets across accounts.
          reservation = reserveBudget(parsed, rawBody.byteLength, grant, target);
          settled = false;
          await hooks.reserve(reservation);
          // A cancellation or revocation that arrived while reserving stops before any upstream call.
          if (current.cancelled !== undefined) throw new Error(current.cancelled);
          const outboundBody = Buffer.from(JSON.stringify(parsed));
          // The provider's own session header wins; the instance-wide one is the fallback.
          const sessionHeader = target.sessionHeader ?? config.sessionHeader;
          if (outboundBody.byteLength > target.limits.maxRequestBytes) throw new Error('clamped request body is too large');
          try {
            current.handle = await startUpstreamRequest({
              profile: target,
              body: outboundBody,
              downstream: response,
              requestId,
              maxOutputTokens: reservation.outputTokens,
              protocolHeaders,
              onUpstreamStatus: (status) => recordUpstreamStatus(grant, target.id, status, Date.now()),
              // The last candidate always commits, so the agent sees the provider's own answer.
              ...(last ? {} : { discardBeforeCommit: (status: number) => FAILOVER_STATUSES.has(status) && affordsNext() }),
              ...(sessionHeader === undefined ? {} : { sessionHeader, sessionId: agentId })
            });
            current.markReady();
            if (current.cancelled) await current.handle.abort(current.cancelled);
            result = await current.handle.result;
          } catch (error) {
            if (last || current.cancelled !== undefined || response.headersSent || response.destroyed || !failsOverFrom(error)) throw error;
            // A transport failure is reported as itself when the next attempt could not be reserved.
            if (!(error instanceof UpstreamPreCommitFailure) && !affordsNext()) throw error;
            settle(settleFailedRequest(reservation, undefined));
            logger.warn({
              requestId, agentId, profileId, attemptProfileId: target.id, attempt: attempt + 1,
              ...(error instanceof UpstreamPreCommitFailure ? { upstreamStatus: error.status } : {})
            }, 'model request failing over before commitment');
          }
        }
        if (reservation === undefined || result === undefined) throw new Error('model request made no attempt');
        const reconciled = reconcileBudget(reservation, result.usage);
        settle(reconciled);
        await hooks.reconcile(reservation, reconciled.charged);
        logger.info({ requestId, agentId, profileId, status: result.status, responseBytes: result.responseBytes, durationMs: Date.now() - startedAt }, 'model request completed');
      } catch (error) {
        current.markReady();
        // A failed or cancelled request keeps its whole reservation.
        if (reservation !== undefined && !settled) {
          settle(settleFailedRequest(reservation, error instanceof UpstreamError ? error.usage : undefined));
        }
        if (error instanceof ModelRequestError) {
          errorResponse(response, 400, 'invalid_model_request', error.message);
          logger.warn({ requestId, agentId, profileId, status: 400, durationMs: Date.now() - startedAt, reasonCode: 400 }, 'model request failed');
          return;
        }
        if (error instanceof BudgetExhaustedError) {
          errorResponse(response, 429, error.code, error.code + ': ' + error.message, {
            type: 'budget_exceeded',
            dimension: error.dimension,
            requested: error.requested,
            remaining: error.remaining,
            limit: error.limit,
            used: error.used
          });
          logger.warn({
            requestId, agentId, profileId, status: 429, durationMs: Date.now() - startedAt, reasonCode: 429,
            errorCode: error.code, remaining: error.remaining, requested: error.requested, limit: error.limit, used: error.used
          }, 'model request refused by lease budget');
          return;
        }
        const reason = error instanceof Error ? error.message : 'gateway request failed';
        const status = reason.includes('too large') || reason.includes('limit exceeded') ? 413 :
          reason.includes('request body') ? 400 :
          reason.includes('cancel') || reason.includes('downstream closed') ? 499 : 502;
        const code = status === 413 ? 'model_bound_exceeded' :
          status === 400 ? 'invalid_model_request' : 'model_gateway_failed';
        errorResponse(response, status, code, undefined, {}, status === 502 && isRetryableTransportFailure(error));
        const errorCode = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
        logger.warn({
          requestId,
          agentId,
          profileId,
          status,
          durationMs: Date.now() - startedAt,
          reasonCode: status,
          ...(errorCode ? { errorCode } : {})
        }, 'model request failed');
      } finally {
        clearTimeout(requestDeadline);
        active.delete(requestId);
      }
    })();
  });

  return {
    httpServer,
    leases,
    issueLease(input) {
      const profile = resolveProfile(input.profileId);
      if (!profile) throw new Error('unknown profile');
      return leases.issue(input, profile, { enabled: config.preCommitFailover === true, resolve: resolveProfile });
    },
    cancelAndDrain,
    revokeAndDrain,
    async listen() {
      controlServer = await startControlServer({ config, leases, cancelRequest: cancelAndDrain, revokeLease: revokeAndDrain, registry });
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(config.port, config.host, () => {
          httpServer.off('error', reject);
          resolve();
        });
      });
    },
    async close() {
      await Promise.all([...active.keys()].map((requestId) => cancelAndDrain(requestId)));
      await Promise.all([
        new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve())),
        controlServer === undefined
          ? Promise.resolve()
          : new Promise<void>((resolve, reject) => controlServer?.close((error) => error ? reject(error) : resolve()))
      ]);
      await rm(config.controlSocket, { force: true });
    }
  };
}
