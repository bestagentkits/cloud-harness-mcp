/**
 * Retry policy and provider failure reasons of the durable worker. They mirror
 * apps/agent-runtime/src/session-policy.ts, which owns the rationale; this package cannot import
 * the worker package, so test/protocol-alignment.test.ts holds the two to the same results.
 *
 * Only the provider-request layer (`stream.maxRetries`) retries, and only failures before any
 * response body that the gateway marks retryable. The generation retry stays off because a
 * failed generation may already have streamed partial work.
 */

export const PROVIDER_MAX_RETRIES = 4;
export const PROVIDER_MAX_RETRY_DELAY_MS = 30_000;

function backoffMs(retryIndex: number): number {
  return Math.min(500 * 2 ** retryIndex, 8_000);
}

export interface ProviderRetryPolicy {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryDelayMs: number;
}

/** Bounds all retry waits together to half of `deadlineMs`. */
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

export const PROVIDER_RATE_LIMITED_REASON = 'model provider rate limited: ';
export const PROVIDER_TRANSIENT_REASON = 'model provider unavailable: ';

/** True only for a Model Gateway budget refusal or request bound, by the gateway's own error codes. */
export function isGatewayLimitError(text: string): boolean {
  return /\bbudget_exceeded\b|\bmodel[\s_](?:(?:(?:input|output|cost)[\s_])?budget[\s_]exhausted|bound[\s_]exceeded)\b/iu.test(text);
}

const BUDGET = /\b(?:budget_exceeded|model_(?:(?:input|output|cost)_)?budget_exhausted)\b/u;
const CONTEXT_LENGTH = /context[\s_-]{0,3}(?:length|window)|maximum context|too many tokens|prompt is too long/iu;
const RATE_LIMIT = /\b429\b|rate[\s_-]?limit|too many requests|quota/iu;
const AUTH = /\b40[13]\b|unauthori[sz]ed|forbidden|invalid[\s_-]api[\s_-]key|authentication/iu;
const TRANSIENT = /timed?[\s_-]?out|timeout|deadline exceeded|\b5\d\d\b|internal server error|bad gateway|service unavailable|overloaded|econnreset|econnrefused|enotfound|socket hang up|fetch failed|connection error|network|terminated/iu;

/** Names a provider throttling or transient failure; the caller checks for a budget refusal first. */
export function providerFailureReason(error: string): string {
  if (BUDGET.test(error) || CONTEXT_LENGTH.test(error)) return error;
  if (RATE_LIMIT.test(error)) return PROVIDER_RATE_LIMITED_REASON + error;
  if (AUTH.test(error)) return error;
  if (TRANSIENT.test(error)) return PROVIDER_TRANSIENT_REASON + error;
  return error;
}

export const COMPACTION_THRESHOLD = 0.75;
export const MIN_COMPACTION_INPUT_TOKENS = 4_096;
export const MAX_KEEP_RECENT_TOKENS = 20_000;

export interface CompactionPolicy {
  readonly enabled: boolean;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
}

/** Compacts at `COMPACTION_THRESHOLD` of the input room of the window the runner sized for the run. */
export function compactionPolicy(contextWindow: number, maxTokens: number): CompactionPolicy {
  const inputRoom = Math.max(0, contextWindow - maxTokens);
  const threshold = Math.floor(inputRoom * COMPACTION_THRESHOLD);
  return {
    enabled: inputRoom >= MIN_COMPACTION_INPUT_TOKENS,
    reserveTokens: Math.max(1, contextWindow - threshold),
    keepRecentTokens: Math.max(1, Math.min(MAX_KEEP_RECENT_TOKENS, Math.floor(threshold * 0.3)))
  };
}
