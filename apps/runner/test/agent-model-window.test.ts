import { describe, expect, it } from 'vitest';
import { GATEWAY_BYTES_PER_TOKEN, MAX_CONTEXT_WINDOW_TOKENS, agentModelWindow } from '../src/agent-model-window.js';

const base = {
  profileMaxInputTokens: 400_000,
  profileMaxOutputTokens: 32_000,
  budgetMaxInputTokens: 1_000_000,
  budgetMaxOutputTokens: 64_000
};

describe('agent model window', () => {
  it('never promises more input than the gateway accepts for one request', () => {
    const window = agentModelWindow(base);
    // The gateway counts one token per body byte; a real token is about GATEWAY_BYTES_PER_TOKEN bytes.
    expect(window.contextWindow - window.maxTokens).toBe(400_000 / GATEWAY_BYTES_PER_TOKEN);
    expect(window.maxTokens).toBe(32_000);
  });

  it('bounds the input by a lease budget smaller than the profile bound', () => {
    const window = agentModelWindow({ ...base, budgetMaxInputTokens: 40_000, budgetMaxOutputTokens: 8_000 });
    expect(window).toEqual({ contextWindow: 10_000 + 8_000, maxTokens: 8_000 });
  });

  it('narrows to the catalog window and output limit but never widens past the gateway bound', () => {
    expect(agentModelWindow({ ...base, catalog: { contextWindow: 64_000, maxOutputTokens: 16_000 } }))
      .toEqual({ contextWindow: 64_000, maxTokens: 16_000 });
    expect(agentModelWindow({ ...base, catalog: { contextWindow: 10_000_000, maxOutputTokens: 1_000_000 } }))
      .toEqual(agentModelWindow(base));
  });

  it('ignores catalog limits that are unknown or not positive integers', () => {
    for (const catalog of [
      { contextWindow: null, maxOutputTokens: null },
      { contextWindow: 0, maxOutputTokens: -1 },
      { contextWindow: Number.NaN, maxOutputTokens: 1.5 }
    ]) {
      expect(agentModelWindow({ ...base, catalog })).toEqual(agentModelWindow(base));
    }
  });

  it('keeps conversation room when a small catalog window would leave the output cap all of it', () => {
    const window = agentModelWindow({ ...base, catalog: { contextWindow: 40_000, maxOutputTokens: null } });
    expect(window.contextWindow).toBe(40_000);
    expect(window.contextWindow - window.maxTokens).toBe(20_000);
  });

  it('caps the window at the start record bound and stays positive for tiny limits', () => {
    const huge = agentModelWindow({ profileMaxInputTokens: 100_000_000, profileMaxOutputTokens: 100_000, budgetMaxInputTokens: 100_000_000, budgetMaxOutputTokens: 100_000 });
    expect(huge.contextWindow).toBe(MAX_CONTEXT_WINDOW_TOKENS);
    const tiny = agentModelWindow({ profileMaxInputTokens: 1, profileMaxOutputTokens: 1, budgetMaxInputTokens: 1, budgetMaxOutputTokens: 1 });
    expect(tiny.contextWindow).toBeGreaterThanOrEqual(2);
    expect(tiny.maxTokens).toBeGreaterThanOrEqual(1);
    expect(tiny.maxTokens).toBeLessThan(tiny.contextWindow);
  });
});
