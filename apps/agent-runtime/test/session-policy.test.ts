import { describe, expect, it } from 'vitest';
import {
  PROVIDER_MAX_RETRIES,
  PROVIDER_MAX_RETRY_DELAY_MS,
  PROVIDER_RATE_LIMITED_REASON,
  PROVIDER_TRANSIENT_REASON,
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
