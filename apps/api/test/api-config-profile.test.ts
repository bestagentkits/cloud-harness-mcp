import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiConfig } from '../src/config.js';

afterEach(() => vi.unstubAllEnvs());

function requiredEnvironment() {
  vi.stubEnv('MCP_BEARER_TOKEN', 'b'.repeat(40));
  vi.stubEnv('RUNNER_TOKEN', 'r'.repeat(40));
}

describe('API deployment capability profile', () => {
  it('keeps automations off with no profile', () => {
    requiredEnvironment();
    expect(loadApiConfig()).toMatchObject({ deploymentProfile: 'minimal', automationsEnabled: false });
  });

  it('mounts automations under autonomous, matching the runner default', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'autonomous');
    expect(loadApiConfig()).toMatchObject({ deploymentProfile: 'autonomous', automationsEnabled: true });
  });

  it('keeps standard below automations and lets an explicit false win', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'standard');
    expect(loadApiConfig().automationsEnabled).toBe(false);
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'autonomous');
    vi.stubEnv('AUTOMATIONS_ENABLED', 'false');
    expect(loadApiConfig().automationsEnabled).toBe(false);
  });

  it('refuses an unknown profile', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'max');
    expect(() => loadApiConfig()).toThrow(/CLOUD_HARNESS_PROFILE/);
  });
});
