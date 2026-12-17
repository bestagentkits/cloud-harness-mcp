import { readFile } from 'node:fs/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, ServerResponse } from 'node:http';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isUnsafeAddress, readExactSecret } from './config.js';
import { usageFromProvider } from './budget.js';
import { carriesUsage } from './usage-normalizer.js';
import type { GatewayProfile, Usage } from './types.js';

export interface UpstreamResult {
  status: number;
  responseBytes: number;
  usage?: Usage;
}

/** An upstream failure; carries the usage the provider reported before the gateway aborted, if any. */
export class UpstreamError extends Error {
  constructor(message: string, readonly usage?: Usage) {
    super(message);
  }
}

/**
 * The provider answered with an error status that the caller chose to fail over from before
 * anything was written downstream. The response was discarded unread, so the agent saw nothing.
 */
export class UpstreamPreCommitFailure extends Error {
  constructor(readonly status: number) {
    super(`upstream answered ${status} before commitment`);
  }
}

export interface UpstreamHandle {
  result: Promise<UpstreamResult>;
  abort(reason: string): Promise<void>;
}

/** URL.hostname keeps the brackets around an IPv6 literal; address checks need the bare address. */
function upstreamHost(profile: GatewayProfile): string {
  const hostname = profile.upstream.hostname;
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

async function resolveAddress(profile: GatewayProfile): Promise<{ address: string; family: 4 | 6 }> {
  const host = upstreamHost(profile);
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!profile.allowPrivateUpstream && isUnsafeAddress(host)) throw new Error('unsafe upstream address');
    return { address: host, family: literalFamily };
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error('upstream hostname did not resolve');
  const selected = addresses.find(({ address }) => profile.allowPrivateUpstream || !isUnsafeAddress(address));
  if (!selected) throw new Error('upstream hostname resolved only to unsafe addresses');
  if (selected.family !== 4 && selected.family !== 6) throw new Error('upstream hostname resolved to an unsupported address family');
  return { address: selected.address, family: selected.family };
}

/**
 * Ends a stream that crossed the output token cap with the gateway's own bound error, which
 * both provider SDKs raise as an error carrying `model_bound_exceeded`. The leading blank
 * lines close the event in flight so the error is its own event.
 */
const OUTPUT_BOUND_EVENT = Buffer.from(`\n\nevent: error\ndata: ${JSON.stringify({
  type: 'error',
  error: { code: 'model_bound_exceeded', type: 'model_bound_exceeded', message: 'model_bound_exceeded: model output bound exceeded' }
})}\n\n`);

function endsWithPrefixOf(bytes: Buffer, secret: Buffer): boolean {
  for (let length = Math.min(bytes.byteLength, secret.byteLength - 1); length > 0; length -= 1) {
    if (bytes.subarray(bytes.byteLength - length).equals(secret.subarray(0, length))) return true;
  }
  return false;
}

/**
 * Reads usage from one stream line. `malformed` marks a line that carries a
 * usage object the normaliser rejects.
 */
function extractUsageFromLine(line: string, profile: GatewayProfile): { usage?: Usage; malformed: boolean } {
  const payload = line.startsWith('data:') ? line.slice(5).trimStart() : line;
  if (payload.length === 0 || payload === '[DONE]' || payload[0] !== '{') return { malformed: false };
  let event: unknown;
  try {
    event = JSON.parse(payload) as unknown;
  } catch {
    return { malformed: false };
  }
  const usage = usageFromProvider(event, profile);
  return usage === undefined ? { malformed: carriesUsage(event) } : { usage, malformed: false };
}

/** One stream line or JSON body read for usage and, on the Messages route, completion. */
interface LineRead {
  usage?: Usage;
  malformed: boolean;
  /** The provider marked the answer complete: `message_stop`, or a whole `message` document. */
  completed?: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Reads usage from Anthropic Messages events. `message_start` carries the prompt
 * and cache counts under `message.usage`; `message_delta` carries cumulative
 * counts that may name only `output_tokens`. The fields are merged per request,
 * later values replacing earlier ones, so the final usage keeps the prompt counts.
 */
function messagesUsageReader(profile: GatewayProfile): (payload: string) => LineRead {
  let merged: Record<string, unknown> | undefined;
  return (payload) => {
    const text = payload.startsWith('data:') ? payload.slice(5).trimStart() : payload;
    if (text.length === 0 || text[0] !== '{') return { malformed: false };
    let event: Record<string, unknown> | undefined;
    try {
      event = record(JSON.parse(text) as unknown);
    } catch {
      return { malformed: false };
    }
    if (event === undefined) return { malformed: false };
    const completed = event.type === 'message_stop' || (event.type === 'message' && typeof event.stop_reason === 'string');
    const reported = record(event.usage) ?? record(record(event.message)?.usage);
    if (reported === undefined) {
      const malformed = event.usage !== undefined && event.usage !== null;
      return completed ? { malformed, completed } : { malformed };
    }
    merged = { ...merged };
    for (const [key, value] of Object.entries(reported)) if (value !== null && value !== undefined) merged[key] = value;
    const usage = usageFromProvider({ usage: merged }, profile);
    const read: LineRead = usage === undefined ? { malformed: true } : { usage, malformed: false };
    return completed ? { ...read, completed } : read;
  };
}

export async function startUpstreamRequest(options: {
  profile: GatewayProfile;
  body: Buffer;
  downstream: ServerResponse;
  requestId: string;
  maxOutputTokens: number;
  sessionHeader?: string | undefined;
  sessionId?: string | undefined;
  /** Vetted protocol headers for the route, such as `anthropic-version`. */
  protocolHeaders?: Readonly<Record<string, string>> | undefined;
  /**
   * Called once with the provider's own HTTP status when its response headers arrive, before
   * anything is committed downstream. Never called for a transport failure or a gateway refusal.
   */
  onUpstreamStatus?: ((status: number) => void) | undefined;
  /**
   * Decides, from the provider's status alone, whether to discard the response instead of
   * committing it downstream. True rejects with `UpstreamPreCommitFailure` and writes nothing.
   */
  discardBeforeCommit?: ((status: number) => boolean) | undefined;
}): Promise<UpstreamHandle> {
  const { profile, body, downstream, requestId, maxOutputTokens } = options;
  const sessionHeader = options.sessionHeader;
  const sessionId = options.sessionId;
  const sessionHeaders: Record<string, string> = sessionHeader !== undefined && sessionId !== undefined && sessionId !== ''
    ? { [sessionHeader]: sessionId }
    : {};
  const credential = profile.credentialSecret !== undefined ? profile.credentialSecret : await readExactSecret(profile.credentialFile);
  const ca = profile.tlsCaFile === undefined ? undefined : await readFile(profile.tlsCaFile);
  const resolved = await resolveAddress(profile);
  if (downstream.destroyed) throw new Error('downstream closed before upstream request');
  let upstreamClosedResolve: (() => void) | undefined;
  const upstreamClosed = new Promise<void>((resolve) => { upstreamClosedResolve = resolve; });
  let settled = false;
  let upstreamResponseClosed = true;
  let responseCloseWait: Promise<void> | undefined;
  let responseCloseResolve: (() => void) | undefined;
  let responseBytes = 0;
  let usage: Usage | undefined;
  // A malformed usage report after a valid one discards both, so the request
  // settles at its reservation instead of an earlier, possibly partial, figure.
  let usageDiscarded = false;
  const messagesRoute = profile.downstreamPath === '/v1/messages';
  const readLine: (line: string) => LineRead = messagesRoute ? messagesUsageReader(profile) : (line) => extractUsageFromLine(line, profile);
  // A Messages answer that never reached `message_stop` (or a whole `message`) was cut short.
  let completed = false;
  const recordUsage = (line: LineRead): void => {
    if (line.malformed && usage !== undefined) usageDiscarded = true;
    usage = line.usage ?? usage;
    if (line.completed === true) completed = true;
  };
  let pendingLine = '';
  const credentialBytes = Buffer.from(credential, 'utf8');
  let outboundPending = Buffer.alloc(0);
  let abortReason: string | undefined;
  // Usage that tripped the output limit; the request is still charged for it.
  let exceededUsage: Usage | undefined;
  const failure = (message: string): UpstreamError => new UpstreamError(message, exceededUsage);

  const requestOptions: RequestOptions = {
    protocol: 'https:',
    hostname: upstreamHost(profile),
    port: profile.upstream.port === '' ? 443 : Number(profile.upstream.port),
    method: 'POST',
    path: profile.upstream.pathname,
    ...(isIP(upstreamHost(profile)) === 0 ? { servername: profile.upstream.hostname } : (profile.testOnly ? { servername: 'localhost' } : {})),
    minVersion: 'TLSv1.2',
    ...(ca === undefined ? {} : { ca }),
    rejectUnauthorized: true,
    maxHeaderSize: profile.limits.maxHeaderBytes,
    agent: false,
    timeout: profile.limits.deadlineMs,
    lookup: (_hostname, lookupOptions, callback) => {
      if (lookupOptions.all) callback(null, [{ address: resolved.address, family: resolved.family }]);
      else callback(null, resolved.address, resolved.family);
    },
    headers: {
      // Identify the gateway itself: providers such as OpenCode Go ask agent
      // clients to send their own user agent instead of a generic HTTP-library one.
      'user-agent': 'cloud-harness-model-gateway',
      accept: 'text/event-stream, application/json',
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      ...options.protocolHeaders,
      [profile.credentialHeader]: profile.credentialScheme === '' ? credential : `${profile.credentialScheme} ${credential}`,
      ...sessionHeaders
    }
  };

  let upstream: ClientRequest | undefined;
  const result = new Promise<UpstreamResult>((resolve, reject) => {
    upstream = httpsRequest(requestOptions, (response) => {
      // Classification happens here, on the provider's status alone; commitment is the writeHead below.
      const providerStatus = response.statusCode;
      if (providerStatus !== undefined) options.onUpstreamStatus?.(providerStatus);
      if (providerStatus !== undefined && options.discardBeforeCommit?.(providerStatus) === true) {
        settled = true;
        abortReason = 'upstream response discarded before commitment';
        response.destroy();
        upstream?.destroy();
        reject(new UpstreamPreCommitFailure(providerStatus));
        return;
      }
      if (response.rawHeaders.length / 2 > profile.limits.maxHeaders) {
        abortReason = 'upstream response header limit exceeded';
        settled = true;
        response.destroy(new Error(abortReason));
        downstream.destroy();
        reject(new Error(abortReason));
        return;
      }
      if (response.headers['content-encoding'] !== undefined && response.headers['content-encoding'] !== 'identity') {
        abortReason = 'encoded upstream responses are not allowed';
        settled = true;
        response.destroy(new Error(abortReason));
        downstream.destroy();
        reject(new Error(abortReason));
        return;
      }
      responseCloseWait = new Promise<void>((resolveClose) => { responseCloseResolve = resolveClose; });
      upstreamResponseClosed = false;
      const upstreamContentType = typeof response.headers['content-type'] === 'string'
        ? response.headers['content-type'].toLowerCase()
        : '';
      const contentType = upstreamContentType.startsWith('text/event-stream')
        ? 'text/event-stream'
        : upstreamContentType.startsWith('application/json') ? 'application/json' : 'application/octet-stream';
      const status = response.statusCode ?? 502;
      const wholeJsonBody = messagesRoute && contentType === 'application/json';
      const jsonBody: Buffer[] = [];
      const retryAfter = forwardableRetryAfter(status, response.headers['retry-after']);
      downstream.writeHead(status, {
        'content-type': contentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-model-gateway-request-id': requestId,
        ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
        ...(status >= 400 ? { 'x-should-retry': RETRYABLE_UPSTREAM_STATUSES.has(status) ? 'true' : 'false' } : {})
      });
      // Releases the checked bytes and the bound error event; a stream that is not SSE, or
      // whose released bytes could disclose any part of the credential, is cut off instead.
      const endWithOutputBound = (released: Buffer): void => {
        if (contentType !== 'text/event-stream' || released.indexOf(credentialBytes) >= 0 || endsWithPrefixOf(released, credentialBytes)) {
          downstream.destroy();
          return;
        }
        downstream.end(Buffer.concat([released, OUTPUT_BOUND_EVENT]));
      };
      // Settles before cutting both sides off, so an 'end' from the same read cannot report success.
      const abortStream = (reason: string): void => {
        abortReason = reason;
        settled = true;
        upstream?.destroy(new Error(reason));
        downstream.destroy();
        reject(failure(reason));
      };
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        responseBytes += chunk.byteLength;
        if (responseBytes > profile.limits.maxResponseBytes) {
          abortStream('response byte limit exceeded');
          return;
        }
        if (wholeJsonBody) {
          // A JSON answer is one document, bounded by the response byte limit and read at the end.
          jsonBody.push(chunk);
          outboundPending = Buffer.concat([outboundPending, chunk]);
          if (outboundPending.indexOf(credentialBytes) >= 0) {
            abortStream('provider attempted credential disclosure');
            return;
          }
          const retained = credentialBytes.byteLength - 1;
          const writable = outboundPending.byteLength - retained;
          if (writable > 0) {
            const released = outboundPending.subarray(0, writable);
            outboundPending = outboundPending.subarray(writable);
            if (!downstream.write(released)) response.pause();
          }
          return;
        }
        pendingLine += chunk.toString('utf8');
        let newline = pendingLine.indexOf('\n');
        let chunkLineEnd = 0;
        while (newline >= 0) {
          // Every line ends at a newline byte in this chunk; a newline is never part of a UTF-8 sequence.
          chunkLineEnd = chunk.indexOf(0x0a, chunkLineEnd) + 1;
          const line = pendingLine.slice(0, newline).replace(/\r$/u, '');
          pendingLine = pendingLine.slice(newline + 1);
          if (Buffer.byteLength(line) > profile.limits.maxStreamLineBytes) {
            abortStream('stream line limit exceeded');
            return;
          }
          const lineResult = readLine(line);
          const lineUsage = lineResult.usage;
          // outputTokens includes reasoning, so reasoning counts against the reserved output cap.
          if (lineUsage && lineUsage.outputTokens > maxOutputTokens) {
            exceededUsage = lineUsage;
            abortReason = 'provider output token limit exceeded';
            // Settle now: the upstream body may already have ended in this same read, and its
            // 'end' handler must not end the downstream a second time.
            settled = true;
            upstream?.destroy(new Error(abortReason));
            endWithOutputBound(Buffer.concat([outboundPending, chunk.subarray(0, chunkLineEnd)]));
            reject(failure(abortReason));
            return;
          }
          recordUsage(lineResult);
          newline = pendingLine.indexOf('\n');
        }
        if (Buffer.byteLength(pendingLine) > profile.limits.maxStreamLineBytes) {
          abortStream('stream line limit exceeded');
          return;
        }
        outboundPending = Buffer.concat([outboundPending, chunk]);
        if (outboundPending.indexOf(credentialBytes) >= 0) {
          abortStream('provider attempted credential disclosure');
          return;
        }
        const retainedBytes = credentialBytes.byteLength - 1;
        const writableBytes = outboundPending.byteLength - retainedBytes;
        if (writableBytes > 0) {
          const writable = outboundPending.subarray(0, writableBytes);
          outboundPending = outboundPending.subarray(writableBytes);
          if (!downstream.write(writable)) response.pause();
        }
      });
      downstream.on('drain', () => response.resume());
      response.on('end', () => {
        if (settled) return;
        const finalText = wholeJsonBody ? Buffer.concat(jsonBody).toString('utf8').trim() : pendingLine;
        if (finalText.length > 0) {
          const finalResult = readLine(finalText);
          const finalUsage = finalResult.usage;
          if (finalUsage && finalUsage.outputTokens > maxOutputTokens) {
            exceededUsage = finalUsage;
            abortReason = 'provider output token limit exceeded';
            settled = true;
            endWithOutputBound(outboundPending);
            reject(failure(abortReason));
            return;
          }
          recordUsage(finalResult);
        }
        settled = true;
        downstream.end(outboundPending);
        const finalUsage = usage === undefined || usageDiscarded ? undefined : usage;
        if (messagesRoute && status >= 200 && status < 300 && !completed) {
          // The agent already has every byte the provider sent; the request settles as failed.
          reject(new UpstreamError('upstream stream ended before message_stop', finalUsage));
          return;
        }
        resolve({ status: response.statusCode ?? 502, responseBytes, ...(finalUsage === undefined ? {} : { usage: finalUsage }) });
      });
      response.on('close', () => {
        responseCloseResolve?.();
        upstreamResponseClosed = true;
        if (settled) return;
        settled = true;
        reject(failure(abortReason ?? 'upstream response closed before completion'));
      });
      response.on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(failure(abortReason ?? `upstream response failed: ${error.name}`));
      });
    });
    const deadline = setTimeout(() => {
      abortReason = 'upstream deadline exceeded';
      upstream?.destroy(new Error(abortReason));
    }, profile.limits.deadlineMs);
    upstream.on('timeout', () => {
      abortReason = 'upstream deadline exceeded';
      upstream?.destroy(new Error(abortReason));
    });
    upstream.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(failure(abortReason ?? `upstream request failed: ${error.name}`));
    });
    upstream.on('close', () => {
      clearTimeout(deadline);
      upstreamClosedResolve?.();
    });
    downstream.on('close', () => {
      if (!settled) {
        abortReason = 'downstream closed';
        upstream?.destroy(new Error(abortReason));
      }
    });
    upstream.end(body);
  });
  const abort = async (reason: string): Promise<void> => {
    abortReason = reason;
    upstream?.destroy(new Error(reason));
    if (!downstream.destroyed) downstream.destroy();
    await upstreamClosed;
    if (!upstreamResponseClosed && responseCloseWait) await responseCloseWait;
  };
  return { result, abort };
}

const RETRY_AFTER_STATUSES = new Set([429, 503]);
/**
 * Provider statuses a model client may retry: throttling and a failed or unavailable upstream.
 * Every other error status is final, so the client never re-sends a request the provider rejected.
 */
const RETRYABLE_UPSTREAM_STATUSES = new Set([429, 502, 503]);
const RETRY_AFTER_SECONDS = /^\d{1,9}$/u;
const RETRY_AFTER_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

/**
 * The provider's Retry-After on a rate-limit or unavailable refusal, when it is a plain
 * delay in seconds or an IMF-fixdate (RFC 9110) naming a real instant. A delay is sent
 * without leading zeros; a date is sent only when it is already in canonical form, which
 * refuses impossible dates (31 Feb, 24:00, a leap second, a wrong weekday) that a lenient
 * parser would shift. Anything else is dropped, so no other upstream text reaches the
 * agent through a header. The delay is not shortened: a client that retries before the
 * provider's window ends is refused again and spends lease budget on it.
 */
export function forwardableRetryAfter(status: number, value: string | string[] | undefined): string | undefined {
  if (!RETRY_AFTER_STATUSES.has(status) || typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (RETRY_AFTER_SECONDS.test(trimmed)) return String(Number(trimmed));
  if (RETRY_AFTER_DATE.test(trimmed)) {
    const instant = Date.parse(trimmed);
    if (!Number.isNaN(instant) && new Date(instant).toUTCString() === trimmed) return trimmed;
  }
  return undefined;
}
