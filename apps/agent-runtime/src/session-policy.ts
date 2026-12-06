import { classifyModelError } from './events.js';

/**
 * Retry policy for the controlled agent session. Pure, so the persisted worker, the durable
 * worker and the benchmark harness derive exactly the same bounds from one start record.
 *
 * Only the provider-request layer retries. It re-sends a model request whose failure arrived
 * before any response body (a transport error, or an HTTP error status the gateway marks with
 * `x-should-retry: true`), so a retry can never repeat streamed output or a tool call. The
 * session-level retry, which re-runs a turn after a failed assistant message, stays off: the
 * failed message may already have streamed partial work.
 *
 * Every attempt is a separate gateway request that the gateway reserves and settles on its
 * own, so retries spend from the same hard lease budget as any other request, and a budget
 * refusal is marked not retryable by the gateway.
 */

/** Most provider retries per model request. */
export const PROVIDER_MAX_RETRIES = 4;
/** Longest single wait, server-requested (`Retry-After`) or backoff, before a retry. */
export const PROVIDER_MAX_RETRY_DELAY_MS = 30_000;

/** The SDK's own backoff when the server names no delay: min(0.5 * 2^i, 8) seconds. */
function backoffMs(retryIndex: number): number {
  return Math.min(500 * 2 ** retryIndex, 8_000);
}

export interface ProviderRetryPolicy {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryDelayMs: number;
}

/**
 * Bounds the retries by the agent deadline: the waits of all retries together never exceed
 * half of `deadlineMs`, whether the delays come from `Retry-After` or from backoff. A
 * server-requested delay above `maxRetryDelayMs` fails the request at once instead of waiting.
 */
export function providerRetryPolicy(deadlineMs: number): ProviderRetryPolicy {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) throw new Error('agent deadline must be a positive number');
  const waitBudgetMs = Math.floor(deadlineMs / 2);
  let maxRetries = 0;
  let backoffTotalMs = 0;
  while (maxRetries < PROVIDER_MAX_RETRIES && backoffTotalMs + backoffMs(maxRetries) <= waitBudgetMs) {
    backoffTotalMs += backoffMs(maxRetries);
    maxRetries += 1;
  }
  // Zero would lift the SDK's limit on server-requested delays, so the floor is one millisecond.
  const maxRetryDelayMs = maxRetries === 0
    ? 1
    : Math.max(1, Math.min(PROVIDER_MAX_RETRY_DELAY_MS, Math.floor(waitBudgetMs / maxRetries)));
  return { timeoutMs: deadlineMs, maxRetries, maxRetryDelayMs };
}

/**
 * Fixed reason prefixes for a run that a provider failure ended once its retries were spent or
 * not allowed. The runner classifies them as `PROVIDER_RATE_LIMITED` and `PROVIDER_TRANSIENT`;
 * they stay distinct from a lease budget refusal, which ends the run `LIMIT_EXCEEDED`.
 */
export const PROVIDER_RATE_LIMITED_REASON = 'model provider rate limited: ';
export const PROVIDER_TRANSIENT_REASON = 'model provider unavailable: ';

/**
 * Names a provider throttling or transient failure in the terminal reason. The caller checks
 * for a lease budget refusal first; anything else is returned unchanged.
 */
export function providerFailureReason(error: string): string {
  switch (classifyModelError(error)) {
    case 'rate_limit':
      return PROVIDER_RATE_LIMITED_REASON + error;
    case 'server':
    case 'network':
    case 'timeout':
      return PROVIDER_TRANSIENT_REASON + error;
    default:
      return error;
  }
}
