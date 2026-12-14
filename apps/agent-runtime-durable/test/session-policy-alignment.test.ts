import { describe, expect, it } from 'vitest';
import * as worker from '../../agent-runtime/src/session-policy.js';
import * as durable from '../src/session-policy.js';

describe('session policy alignment', () => {
  it.each([500, 1_000, 2_000, 5_000, 10_000, 20_000, 60_000, 240_000, 3_600_000, 86_400_000])(
    'derives the same provider retry bounds for a %i ms deadline',
    (deadlineMs) => {
      expect(durable.providerRetryPolicy(deadlineMs)).toEqual(worker.providerRetryPolicy(deadlineMs));
    }
  );

  it('uses the same provider failure reason prefixes', () => {
    expect(durable.PROVIDER_RATE_LIMITED_REASON).toBe(worker.PROVIDER_RATE_LIMITED_REASON);
    expect(durable.PROVIDER_TRANSIENT_REASON).toBe(worker.PROVIDER_TRANSIENT_REASON);
  });

  it.each([
    '429 Too Many Requests',
    '429 Rate limit reached for requests',
    '429 You exceeded your current quota',
    '429 budget_exceeded: model budget exhausted',
    '429 model_cost_budget_exhausted: cost budget exhausted',
    'This model maximum context length is 8192 tokens',
    '401 Unauthorized',
    'Invalid API key provided',
    '500 Internal Server Error',
    '502 status code (no body)',
    '503 Service Unavailable',
    'request timed out after 60s',
    'fetch failed: ECONNRESET',
    'Connection error.',
    '400 Bad Request',
    'something odd'
  ])('names %s the same way on both runtimes', (error) => {
    expect(durable.providerFailureReason(error)).toBe(worker.providerFailureReason(error));
  });

  it.each([
    ['429 budget_exceeded: model budget exhausted', true],
    ['429 model_input_budget_exhausted: input tokens budget exhausted', true],
    ['413 model_bound_exceeded', true],
    ['413 Request Entity Too Large', false],
    ['413 Payload Too Large: output token limit exceeded', false],
    ['429 Token limit exceeded for this minute', false],
    ['context length exceeded', false]
  ] as const)('classifies %s as a gateway limit (%s) on both runtimes', (error, expected) => {
    expect(worker.isGatewayLimitError(error)).toBe(expected);
    expect(durable.isGatewayLimitError(error)).toBe(expected);
  });

  it.each([[2_000_000, 64_000], [132_000, 32_000], [20_000, 4_000], [10_000, 8_000], [2, 1]])(
    'derives the same compaction policy for a %i-token window with a %i-token output cap',
    (window, output) => {
      expect(durable.compactionPolicy(window, output)).toEqual(worker.compactionPolicy(window, output));
    }
  );
});
