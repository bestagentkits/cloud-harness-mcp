import { describe, expect, it } from 'vitest';
import {
  COMPACTION_THRESHOLD,
  MAX_KEEP_RECENT_TOKENS,
  MIN_COMPACTION_INPUT_TOKENS,
  PROVIDER_MAX_RETRIES,
  PROVIDER_MAX_RETRY_DELAY_MS,
  PROVIDER_RATE_LIMITED_REASON,
  PROVIDER_TRANSIENT_REASON,
  compactionPolicy,
  providerFailureReason,
  providerRetryPolicy
} from '../src/session-policy.js';

/** The SDK backoff when no Retry-After is sent, at its longest (no jitter). */
function worstBackoffMs(retries: number): number {
  let total = 0;
  for (let index = 0; index < retries; index += 1) total += Math.min(500 * 2 ** index, 8_000);
  return total;
}

describe('provider retry policy', () => {
  it('retries a long-running agent a bounded number of times with a capped delay', () => {
    const policy = providerRetryPolicy(3_600_000);
    expect(policy).toEqual({ timeoutMs: 3_600_000, maxRetries: PROVIDER_MAX_RETRIES, maxRetryDelayMs: PROVIDER_MAX_RETRY_DELAY_MS });
  });

  it.each([1_000, 2_000, 5_000, 10_000, 20_000, 60_000, 240_000, 3_600_000])(
    'keeps every retry wait of a %i ms deadline within half of it',
    (deadlineMs) => {
      const policy = providerRetryPolicy(deadlineMs);
      expect(policy.maxRetries).toBeLessThanOrEqual(PROVIDER_MAX_RETRIES);
      // Server-requested delays: each is refused above maxRetryDelayMs, so their sum is bounded.
      expect(policy.maxRetries * policy.maxRetryDelayMs).toBeLessThanOrEqual(deadlineMs / 2);
      // Backoff delays when the server names none.
      expect(worstBackoffMs(policy.maxRetries)).toBeLessThanOrEqual(deadlineMs / 2);
      // Zero would disable the SDK's limit on server-requested delays.
      expect(policy.maxRetryDelayMs).toBeGreaterThan(0);
    }
  );

  it('does not retry when the deadline leaves no room to wait', () => {
    expect(providerRetryPolicy(900)).toMatchObject({ maxRetries: 0, maxRetryDelayMs: 1 });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects a deadline of %s', (deadlineMs) => {
    expect(() => providerRetryPolicy(deadlineMs)).toThrow('agent deadline');
  });
});

describe('provider failure reason', () => {
  it.each([
    ['429 Too Many Requests', PROVIDER_RATE_LIMITED_REASON],
    ['Server requested 120s retry delay (max: 30s). 429 Rate limit reached', PROVIDER_RATE_LIMITED_REASON],
    ['503 Service Unavailable', PROVIDER_TRANSIENT_REASON],
    ['502 status code (no body)', PROVIDER_TRANSIENT_REASON],
    ['Connection error.', PROVIDER_TRANSIENT_REASON],
    ['request timed out after 60s', PROVIDER_TRANSIENT_REASON]
  ])('names %s as a provider failure', (error, prefix) => {
    expect(providerFailureReason(error)).toBe(prefix + error);
  });

  it.each([
    '401 Unauthorized',
    '400 Bad Request',
    'This model maximum context length is 8192 tokens',
    'something odd'
  ])('leaves %s unchanged', (error) => {
    expect(providerFailureReason(error)).toBe(error);
  });
});

describe('compaction policy', () => {
  it('compacts at three quarters of the input room the window leaves beside the output cap', () => {
    const policy = compactionPolicy(132_000, 32_000);
    expect(policy.enabled).toBe(true);
    // Pi compacts once the context exceeds contextWindow - reserveTokens.
    expect(132_000 - policy.reserveTokens).toBe(Math.floor(100_000 * COMPACTION_THRESHOLD));
    expect(policy.keepRecentTokens).toBe(MAX_KEEP_RECENT_TOKENS);
  });

  it('keeps the recent tail smaller than the conversation it compacts', () => {
    const policy = compactionPolicy(20_000, 4_000);
    const threshold = 20_000 - policy.reserveTokens;
    expect(threshold).toBe(12_000);
    expect(policy.keepRecentTokens).toBeLessThan(threshold);
  });

  it.each([[10_000, 8_000], [4_000, 1], [2, 1]])('stays off for a %i-token window with a %i-token output cap', (window, output) => {
    expect(window - output).toBeLessThan(MIN_COMPACTION_INPUT_TOKENS);
    expect(compactionPolicy(window, output).enabled).toBe(false);
  });

  it('never triggers above the input room, so the compacting request stays inside the window', () => {
    for (const [window, output] of [[2_000_000, 64_000], [262_144, 16_384], [8_192, 2_048], [5_000, 4_999]] as const) {
      const policy = compactionPolicy(window, output);
      expect(window - policy.reserveTokens).toBeLessThanOrEqual(window - output);
      expect(policy.reserveTokens).toBeGreaterThan(0);
      expect(policy.keepRecentTokens).toBeGreaterThan(0);
    }
  });
});
