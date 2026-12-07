import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRunnerConfigWithReadiness } from '../src/config.js';

afterEach(() => vi.unstubAllEnvs());

function requiredEnvironment() {
  vi.stubEnv('RUNNER_TOKEN', 'r'.repeat(32));
}

describe('runner secret configuration readiness', () => {
  it('keeps the runner configuration available when the keyring JSON is malformed', () => {
    requiredEnvironment();
    vi.stubEnv('SECRET_KEYRING', '{');
    expect(loadRunnerConfigWithReadiness()).toMatchObject({
      config: { secretKeyring: undefined },
      secretReadinessError: 'secret keyring configuration is invalid'
    });
  });

  it('keeps the runner configuration available when keyring material is schema-invalid', () => {
    requiredEnvironment();
    vi.stubEnv('SECRET_KEYRING', JSON.stringify({ activeVersion: 0, keys: [] }));
    expect(loadRunnerConfigWithReadiness()).toMatchObject({
      config: { secretKeyring: undefined },
      secretReadinessError: 'secret keyring configuration is invalid'
    });
  });

  it('does not report a configuration error when no keyring is configured', () => {
    requiredEnvironment();
    const loaded = loadRunnerConfigWithReadiness();
    expect(loaded.config.secretKeyring).toBeUndefined();
    expect(loaded.secretReadinessError).toBeUndefined();
  });
});

describe('Cloudflare Access Managed OAuth control-plane configuration', () => {
  const identifiers = () => {
    vi.stubEnv('CLOUDFLARE_ACCESS_API_TOKEN', 'cf-token-' + 'q'.repeat(32));
    vi.stubEnv('CLOUDFLARE_ACCESS_ACCOUNT_ID', '0123456789abcdef0123456789abcdef');
    vi.stubEnv('CLOUDFLARE_ACCESS_APP_ID', '11111111-2222-4333-8444-555555555555');
  };

  it('stays disabled when nothing is configured', () => {
    requiredEnvironment();
    expect(loadRunnerConfigWithReadiness().config.cloudflareAccessOAuth).toBeUndefined();
  });

  it('loads a complete read-write integration in cloudflare-access mode', () => {
    requiredEnvironment();
    vi.stubEnv('AUTH_MODE', 'cloudflare-access');
    identifiers();
    expect(loadRunnerConfigWithReadiness().config.cloudflareAccessOAuth).toMatchObject({
      accountId: '0123456789abcdef0123456789abcdef', appId: '11111111-2222-4333-8444-555555555555', access: 'read-write'
    });
  });

  it('accepts a read-only integration and an operator provider maximum', () => {
    requiredEnvironment();
    vi.stubEnv('AUTH_MODE', 'cloudflare-access');
    identifiers();
    vi.stubEnv('CLOUDFLARE_ACCESS_OAUTH_ACCESS', 'read-only');
    vi.stubEnv('CLOUDFLARE_ACCESS_OAUTH_MAX_GRANT_SECONDS', '1209600');
    expect(loadRunnerConfigWithReadiness().config.cloudflareAccessOAuth).toMatchObject({ access: 'read-only', maxGrantSeconds: 1_209_600 });
  });

  it('fails startup on a partial or misplaced integration instead of silently disabling it', () => {
    requiredEnvironment();
    vi.stubEnv('AUTH_MODE', 'cloudflare-access');
    vi.stubEnv('CLOUDFLARE_ACCESS_ACCOUNT_ID', '0123456789abcdef0123456789abcdef');
    expect(() => loadRunnerConfigWithReadiness()).toThrow();
    vi.unstubAllEnvs();
    requiredEnvironment();
    identifiers();
    expect(() => loadRunnerConfigWithReadiness()).toThrow(/only valid in cloudflare-access mode/);
  });
});

describe('oidc mode and remote Docker host configuration', () => {
  it('loads oidc mode with a legacy principal mapping but refuses Cloudflare-only Managed OAuth', () => {
    requiredEnvironment();
    vi.stubEnv('AUTH_MODE', 'oidc');
    vi.stubEnv('ACCESS_LEGACY_OWNER_ID', 'owner');
    vi.stubEnv('ACCESS_LEGACY_ISSUER', 'https://tose.example.test');
    vi.stubEnv('ACCESS_LEGACY_SUBJECT', 'tose-user-42');
    expect(loadRunnerConfigWithReadiness().config).toMatchObject({
      authMode: 'oidc',
      legacyPrincipalMapping: { legacyOwnerId: 'owner', issuer: 'https://tose.example.test', subject: 'tose-user-42' }
    });
    vi.stubEnv('CLOUDFLARE_ACCESS_API_TOKEN', 'cf-token-' + 'q'.repeat(32));
    vi.stubEnv('CLOUDFLARE_ACCESS_ACCOUNT_ID', '0123456789abcdef0123456789abcdef');
    vi.stubEnv('CLOUDFLARE_ACCESS_APP_ID', '11111111-2222-4333-8444-555555555555');
    expect(() => loadRunnerConfigWithReadiness()).toThrow(/only valid in cloudflare-access mode/);
  });

  it('keeps Docker on demand off and gateway discovery automatic by default', () => {
    requiredEnvironment();
    const { config } = loadRunnerConfigWithReadiness();
    expect(config.dockerOnDemand).toBe(false);
    expect(config.agentGatewayContainer).toBeUndefined();
  });

  it('reads DOCKER_ON_DEMAND and a pinned model gateway container name', () => {
    requiredEnvironment();
    vi.stubEnv('DOCKER_ON_DEMAND', 'true');
    vi.stubEnv('AGENT_GATEWAY_CONTAINER', 'cloudharness-model-gateway');
    expect(loadRunnerConfigWithReadiness().config).toMatchObject({ dockerOnDemand: true, agentGatewayContainer: 'cloudharness-model-gateway' });
  });

  it('refuses a gateway container value that is not a Docker container name', () => {
    requiredEnvironment();
    vi.stubEnv('AGENT_GATEWAY_CONTAINER', '--format={{json .}}');
    expect(() => loadRunnerConfigWithReadiness()).toThrow(/Docker container name/);
  });
});

describe('GitHub App user authorization readiness', () => {
  const githubApp = () => {
    requiredEnvironment();
    vi.stubEnv('AUTH_MODE', 'oidc');
    vi.stubEnv('GITHUB_APP_ID', '123');
    vi.stubEnv('GITHUB_APP_SLUG', 'cloud-harness');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----');
  };

  it('warns that bindings are impossible when a multi-principal App has no client credentials', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      githubApp();
      expect(loadRunnerConfigWithReadiness().config.githubApp).toMatchObject({ appId: 123, clientId: undefined });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET.*dashboard\/integrations\/github/));
    } finally {
      warn.mockRestore();
    }
  });

  it('stays quiet once the client credentials are configured', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      githubApp();
      vi.stubEnv('GITHUB_APP_CLIENT_ID', 'Iv23client');
      vi.stubEnv('GITHUB_APP_CLIENT_SECRET', 'client-secret-value');
      expect(loadRunnerConfigWithReadiness().config.githubApp).toMatchObject({ clientId: 'Iv23client', clientSecret: 'client-secret-value' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a client ID without its secret', () => {
    githubApp();
    vi.stubEnv('GITHUB_APP_CLIENT_ID', 'Iv23client');
    expect(() => loadRunnerConfigWithReadiness()).toThrow(/client ID and client secret must be configured together/);
  });
});

describe('deployment capability profile loading', () => {
  it('loads today\'s defaults when CLOUD_HARNESS_PROFILE is unset', () => {
    requiredEnvironment();
    const loaded = loadRunnerConfigWithReadiness();
    expect(loaded.profileDefaults).toEqual([]);
    expect(loaded.config).toMatchObject({
      deploymentProfile: 'minimal',
      packagesEnabled: false,
      notificationsEnabled: false,
      automationsEnabled: false,
      agentPoliciesEnabled: false,
      agentCodingEnabled: false,
      decisionPlanePurposes: [],
      agentTraces: { enabled: false }
    });
    expect(loaded.config.agents).toBeUndefined();
  });

  it('applies the autonomous defaults and still leaves agents off unless their configuration is present', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'autonomous');
    const loaded = loadRunnerConfigWithReadiness();
    expect(loaded.config).toMatchObject({
      deploymentProfile: 'autonomous',
      packagesEnabled: true,
      notificationsEnabled: true,
      automationsEnabled: true,
      agentPoliciesEnabled: true,
      agentCodingEnabled: true,
      agentApprovalsEnabled: true,
      agentCodingPackageInstallEnabled: false,
      decisionPlanePurposes: ['failure-classification', 'mcp-routing', 'execution-risk', 'context-selection'],
      agentTraces: { enabled: true }
    });
    // AGENT_* switches are defaulted, but they never make the agent configuration present on their own.
    expect(loaded.config.agents).toBeUndefined();
    expect(loaded.config.networkProfile).toBe(RunnerConfigSchemaDefaultNetworkProfile());
  });

  it('applies the agent switches when the agent configuration is present', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'standard');
    vi.stubEnv('AGENT_IMAGE', 'cloud-harness-agent:local');
    vi.stubEnv('AGENT_GATEWAY_URL', 'http://model-gateway:3210');
    vi.stubEnv('AGENT_PROFILES_FILE', 'config/runner-agent-profiles.json');
    const { config } = loadRunnerConfigWithReadiness();
    expect(config.agents).toMatchObject({ sessionPersistenceEnabled: true, eventsV2Enabled: true, autonomyEnabled: false, missionsEnabled: false });
  });

  it('keeps an explicit false as a kill switch under any profile', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'autonomous');
    vi.stubEnv('AGENT_CODING_ENABLED', 'false');
    vi.stubEnv('PACKAGES_ENABLED', 'false');
    const loaded = loadRunnerConfigWithReadiness();
    expect(loaded.config).toMatchObject({ agentCodingEnabled: false, packagesEnabled: false, agentApprovalsEnabled: false });
    expect(loaded.profileDefaults).not.toContain('AGENT_CODING_ENABLED');
  });

  it('fails startup on an unknown profile', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'everything');
    expect(() => loadRunnerConfigWithReadiness()).toThrow(/CLOUD_HARNESS_PROFILE must be one of/);
  });

  it('still fails closed when an explicit dependent lacks its explicitly disabled prerequisite', () => {
    requiredEnvironment();
    vi.stubEnv('CLOUD_HARNESS_PROFILE', 'autonomous');
    vi.stubEnv('AUTOMATIONS_ENABLED', 'false');
    vi.stubEnv('AGENT_CODING_ENABLED', 'true');
    expect(() => loadRunnerConfigWithReadiness()).toThrow(/AGENT_CODING_ENABLED requires/);
  });
});

function RunnerConfigSchemaDefaultNetworkProfile(): string {
  vi.unstubAllEnvs();
  requiredEnvironment();
  return loadRunnerConfigWithReadiness().config.networkProfile;
}
