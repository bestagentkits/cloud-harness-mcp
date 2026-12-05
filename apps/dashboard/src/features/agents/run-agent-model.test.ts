import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '@/features/models/models-types';
import { buildSpawnBody, costCeiling, defaultCaps, presetOperations, profileState, type RunAgentDraft, workspaceEligibility } from './run-agent-model';

const revisionId = `rev_${'a'.repeat(32)}`;
function profile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'coding', displayName: 'Coding', status: 'ACTIVE', generation: 2, activeRevisionId: revisionId,
    activeRevision: {
      credentialId: 'cred_x', model: 'gpt-5', apiMode: 'chat-completions',
      pricing: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 4_000_000 },
      limits: { maxInputTokens: 100_000, maxOutputTokens: 20_000, maxCostMicros: 5_000_000 },
      maxProxyOperations: ['files_list', 'files_read', 'grep_search', 'files_write']
    },
    lastVerification: { revisionId, outcome: 'verified', checkedAt: 1 },
    ...overrides
  };
}

const draft = (overrides: Partial<RunAgentDraft> = {}): RunAgentDraft => ({
  workspaceId: `ws_${'w'.repeat(24)}`, profileId: 'coding', prompt: 'Summarise the README.', operations: ['files_read', 'files_list'],
  ttlMinutes: '15', maxInputTokens: '50000', maxOutputTokens: '10000', maxCostUsd: '2.5', ...overrides
});

describe('run agent rules', () => {
  it('admits only an ACTIVE workspace opened with No network', () => {
    expect(workspaceEligibility({ workspaceId: 'ws', status: 'ACTIVE', networkProfile: 'network-none' })).toEqual({ eligible: true });
    expect(workspaceEligibility({ workspaceId: 'ws', status: 'ACTIVE', networkProfile: 'dependency-access' })).toMatchObject({ eligible: false });
    expect(workspaceEligibility({ workspaceId: 'ws', status: 'ACTIVE' })).toMatchObject({ eligible: false, reason: 'network posture not reported' });
    expect(workspaceEligibility({ workspaceId: 'ws', status: 'EXPIRED_RECOVERABLE', networkProfile: 'network-none' })).toMatchObject({ eligible: false, reason: 'not active' });
  });

  it('lets only ACTIVE profiles be chosen and warns about a missing, stale or failed check', () => {
    expect(profileState(profile())).toEqual({ selectable: true, label: 'verified' });
    expect(profileState(profile({ status: 'DISABLED' }))).toEqual({ selectable: false, label: 'disabled' });
    expect(profileState(profile({ status: 'SYNC_FAILED' }))).toEqual({ selectable: false, label: 'sync failed' });
    expect(profileState(profile({ lastVerification: null }))).toMatchObject({ selectable: true, label: 'unverified' });
    expect(profileState(profile({ lastVerification: { revisionId: 'rev_old', outcome: 'verified', checkedAt: 1 } }))).toMatchObject({ selectable: true, label: 'unverified revision' });
    expect(profileState(profile({ lastVerification: { revisionId, outcome: 'failed', checkedAt: 1 } }))).toMatchObject({ selectable: true, label: 'check failed' });
  });

  it('narrows a preset to the profile ceiling and says what it left out', () => {
    expect(presetOperations('read-only', profile().activeRevision!.maxProxyOperations)).toEqual({
      granted: ['files_list', 'files_read', 'grep_search'], dropped: ['symbols_search', 'symbols_references']
    });
    expect(presetOperations('edit', ['files_read']).granted).toEqual(['files_read']);
  });

  it('defaults the caps to the contract default lowered to the profile limit', () => {
    expect(defaultCaps(profile())).toEqual({ ttlMinutes: '15', maxInputTokens: '100000', maxOutputTokens: '20000', maxCostUsd: '5' });
  });

  it('builds the exact contract body pinned to the active revision', () => {
    expect(buildSpawnBody(draft(), profile(), 'key-1')).toEqual({
      body: {
        prompt: 'Summarise the README.', profileId: revisionId, proxyOperations: ['files_list', 'files_read'], idempotencyKey: 'key-1',
        ttlSeconds: 900, maxInputTokens: 50_000, maxOutputTokens: 10_000, maxCostMicros: 2_500_000
      }
    });
  });

  it('refuses caps above the profile, operations outside its ceiling and an empty task', () => {
    const result = buildSpawnBody(draft({ prompt: '  ', operations: ['files_delete'], maxCostUsd: '6', maxInputTokens: '100001', ttlMinutes: '0' }), profile(), 'k');
    expect(result.body).toBeUndefined();
    expect(Object.keys(result.errors ?? {}).sort()).toEqual(['maxCostUsd', 'maxInputTokens', 'operations', 'prompt', 'ttlMinutes']);
    expect(buildSpawnBody(draft({ operations: [] }), profile(), 'k').errors).toMatchObject({ operations: 'Grant at least one operation.' });
    expect(buildSpawnBody(draft(), undefined, 'k').errors).toMatchObject({ profileId: 'Choose an active model profile.' });
  });

  it('reports the lower of the cost cap and the token caps at the highest price, never free for an unknown cache price', () => {
    // No cache prices: a cache write may cost twice the input price, so input is bounded at $2 per million.
    expect(costCeiling({ maxInputTokens: 50_000, maxOutputTokens: 10_000, maxCostMicros: 2_500_000 }, profile())).toEqual({ ceilingMicros: 140_000, tokenEstimateMicros: 140_000 });
    expect(costCeiling({ maxInputTokens: 1_000_000, maxOutputTokens: 1_000_000, maxCostMicros: 2_500_000 }, profile())).toEqual({ ceilingMicros: 2_500_000, tokenEstimateMicros: 6_000_000 });
    const unpriced = profile({ activeRevision: { ...profile().activeRevision!, pricing: { inputMicrosPerMillionTokens: null, outputMicrosPerMillionTokens: null } } });
    expect(costCeiling({ maxInputTokens: 1, maxOutputTokens: 1, maxCostMicros: 2_500_000 }, unpriced)).toEqual({ ceilingMicros: 2_500_000, tokenEstimateMicros: undefined });
  });

  const priced = (pricing: NonNullable<ModelProfile['activeRevision']>['pricing']) => profile({ activeRevision: { ...profile().activeRevision!, pricing } });
  const caps = { maxInputTokens: 100_000, maxOutputTokens: 10_000, maxCostMicros: 50_000_000 };

  it('prices input at a stated cache-write price above the input price', () => {
    const result = costCeiling(caps, priced({ inputMicrosPerMillionTokens: 3_000_000, outputMicrosPerMillionTokens: 15_000_000, cacheReadMicrosPerMillionTokens: 300_000, cacheWriteMicrosPerMillionTokens: 3_750_000 }));
    // 100,000 tokens at $3.75 plus 10,000 at $15.
    expect(result).toEqual({ ceilingMicros: 525_000, tokenEstimateMicros: 525_000 });
  });

  it('prices every token at the highest prompt-size tier', () => {
    const result = costCeiling(caps, priced({
      inputMicrosPerMillionTokens: 1_250_000, outputMicrosPerMillionTokens: 10_000_000, cacheReadMicrosPerMillionTokens: 125_000, cacheWriteMicrosPerMillionTokens: 1_250_000,
      tiers: [{ minPromptTokens: 200_000, inputMicrosPerMillionTokens: 2_500_000, outputMicrosPerMillionTokens: 15_000_000, cacheReadMicrosPerMillionTokens: 250_000, cacheWriteMicrosPerMillionTokens: 2_500_000 }]
    }));
    // 100,000 tokens at the tier's $2.50 plus 10,000 at its $15.
    expect(result).toEqual({ ceilingMicros: 400_000, tokenEstimateMicros: 400_000 });
  });

  it('falls back to the cost cap when a tier has no list price, and never exceeds the cap', () => {
    const missingTier = priced({
      inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 4_000_000,
      tiers: [{ minPromptTokens: 200_000, inputMicrosPerMillionTokens: null, outputMicrosPerMillionTokens: 8_000_000 }]
    });
    expect(costCeiling(caps, missingTier)).toEqual({ ceilingMicros: 50_000_000, tokenEstimateMicros: undefined });
    const expensive = priced({ inputMicrosPerMillionTokens: 900_000_000, outputMicrosPerMillionTokens: 900_000_000 });
    expect(costCeiling({ ...caps, maxCostMicros: 1_000_000 }, expensive).ceilingMicros).toBe(1_000_000);
  });
});
