import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  AgentIdSchema,
  GITHUB_READ_ACTIONS,
  GITHUB_WRITE_ACTIONS,
  AGENT_PROXY_REPLAY_CLASS,
  AgentEffectErrorCodeSchema,
  AgentProxyOperationSchema,
  AgentProxyReplayClassSchema,
  AgentResultDataSchema,
  AgentStatusDataSchema,
  ApiConfigSchema,
  DEFAULT_RUNNER_AGENT_LIMITS,
  RunnerAgentLimitsSchema,
  ContextManifestItemSchema,
  ContextManifestSchema,
  DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER,
  ErrorCodeSchema,
  ExecutorNetworkProfileSchema,
  HarnessError,
  ProvenanceSchema,
  RunnerConfigSchema,
  RunnerRequestSchema,
  TOOL_SCHEMA_BY_NAME,
  TOOL_SPECS,
  ToolResultSchema,
  WorkspaceCapabilityResultSchema,
  WorkspaceIdSchema,
  WORKSPACE_LIFECYCLE_BOUNDS,
  WorkspaceNetworkExposureSchema
} from '../src/index.js';
const commonApiConfig = {
  runnerToken: 'another-token-that-is-long-enough-1234',
  runnerUrl: 'http://runner:3001',
  publicHosts: ['localhost']
};

describe('contracts', () => {
  it('rejects path traversal and malformed handles', () => {
    expect(() => TOOL_SCHEMA_BY_NAME.files_read.parse({ workspaceId: 'ws_123', path: '../secret' })).toThrow();
    expect(() => WorkspaceIdSchema.parse('workspace-1')).toThrow();
  });

  it('rejects placeholder secrets', () => {
    expect(() => ApiConfigSchema.parse({ ...commonApiConfig, bearerToken: 'change-me-at-least-32-random-characters' })).toThrow();
  });

  it('bounds the aggregate bytes of persisted agent sessions per workspace, principal, and instance', () => {
    expect(DEFAULT_RUNNER_AGENT_LIMITS).toMatchObject({
      workspaceSessionBytes: 67_108_864, principalSessionBytes: 536_870_912, globalSessionBytes: 1_073_741_824
    });
    expect(() => RunnerAgentLimitsSchema.parse({ workspaceSessionBytes: 600_000_000 })).toThrow(/workspace <= principal <= global/);
    expect(() => RunnerAgentLimitsSchema.parse({ principalSessionBytes: 2_000_000_000 })).toThrow(/workspace <= principal <= global/);
    expect(() => RunnerAgentLimitsSchema.parse({ workspaceSessionBytes: 0 })).toThrow();
    expect(() => RunnerAgentLimitsSchema.parse({ workspaceSessionBytes: 1_048_576 })).toThrow(/workspace session budget/);
    expect(RunnerAgentLimitsSchema.parse({ maxSessionBytes: 1024, workspaceSessionBytes: '1024' }).workspaceSessionBytes).toBe(1024);
  });

  it('defaults to owner bearer mode and rejects mixed or partial Access configuration', () => {
    const owner = ApiConfigSchema.parse({ ...commonApiConfig, bearerToken: 'owner-token-that-is-long-enough-123456' });
    expect(owner.authMode ?? 'owner-bearer').toBe('owner-bearer');
    expect(() => ApiConfigSchema.parse({
      ...commonApiConfig,
      authMode: 'owner-bearer',
      bearerToken: 'owner-token-that-is-long-enough-123456',
      accessIssuer: 'https://team.cloudflareaccess.com'
    })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...commonApiConfig, authMode: 'cloudflare-access', accessIssuer: 'https://team.cloudflareaccess.com' })).toThrow();
  });

  it('requires the Dashboard webchat settings together and keeps its gateway URL safe', () => {
    const owner = { ...commonApiConfig, bearerToken: 'owner-token-that-is-long-enough-123456' };
    const dewee = { deweeGatewayUrl: 'https://dewee.example.com', deweeGatewayToken: 'gateway-token-0123456789', deweeWebchatSecret: 'webchat-secret-that-is-long-enough-1234' };
    const disabled = ApiConfigSchema.parse(owner);
    expect(disabled.deweeGatewayUrl).toBeUndefined();
    expect(disabled.deweeAgentId).toBe('cloud-harness-operator');
    expect(ApiConfigSchema.parse({ ...owner, ...dewee }).deweeChatTimeoutMs).toBe(180_000);
    expect(ApiConfigSchema.parse({ ...owner, ...dewee, deweeGatewayUrl: 'http://127.0.0.1:8080' }).deweeGatewayUrl).toBe('http://127.0.0.1:8080');
    for (const missing of ['deweeGatewayUrl', 'deweeGatewayToken', 'deweeWebchatSecret'] as const) {
      const partial: Record<string, unknown> = { ...owner, ...dewee };
      delete partial[missing];
      expect(() => ApiConfigSchema.parse(partial)).toThrow(/all be set or all be unset/);
    }
    for (const url of ['http://dewee.example.com', 'https://user:pass@dewee.example.com', 'https://dewee.example.com/?token=x', 'wss://dewee.example.com']) {
      expect(() => ApiConfigSchema.parse({ ...owner, ...dewee, deweeGatewayUrl: url })).toThrow();
    }
    expect(() => ApiConfigSchema.parse({ ...owner, ...dewee, deweeWebchatSecret: 'short' })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...owner, ...dewee, deweeGatewayToken: 'change-me-gateway-token' })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...owner, ...dewee, deweeAgentId: 'bad agent' })).toThrow();
  });

  it('accepts a complete Access configuration and requires HTTPS provider URLs', () => {
    const access = {
      ...commonApiConfig,
      authMode: 'cloudflare-access' as const,
      accessIssuer: 'https://team.cloudflareaccess.com',
      accessAudience: 'application-audience',
      accessJwksUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs'
    };
    expect(ApiConfigSchema.parse(access).authMode).toBe('cloudflare-access');
    expect(() => ApiConfigSchema.parse({ ...access, accessIssuer: 'http://team.cloudflareaccess.com' })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...access, bearerToken: 'owner-token-that-is-long-enough-123456' })).toThrow();
  });

  it('enables the API-key gateway only with a separate complete Access audience', () => {
    const access = {
      ...commonApiConfig, authMode: 'cloudflare-access' as const,
      accessIssuer: 'https://team.cloudflareaccess.com', accessAudience: 'main-audience',
      accessJwksUrl: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs'
    };
    const gateway = {
      apiKeyAuthEnabled: true, apiKeyGatewayAccessAudience: 'gateway-audience',
      apiKeyGatewayServiceSubject: 'cf-service:d29ya2Vy', apiKeyGatewayPublicUrl: 'https://api.example/mcp'
    };
    expect(ApiConfigSchema.parse({ ...access, ...gateway }).apiKeyAuthEnabled).toBe(true);
    expect(() => ApiConfigSchema.parse({ ...access, ...gateway, apiKeyGatewayAccessAudience: 'main-audience' })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...access, apiKeyAuthEnabled: true })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...commonApiConfig, bearerToken: 'owner-token-that-is-long-enough-123456', ...gateway })).toThrow();
    expect(() => ApiConfigSchema.parse({ ...access, apiKeyGatewayPublicUrl: 'https://api.example/mcp' })).toThrow();
  });

  it('accepts only explicit owner or verified external runner principal selectors', () => {
    const base = { version: 2, operation: 'workspace_list', input: {} } as const;
    expect(RunnerRequestSchema.parse({ ...base, principal: { kind: 'owner', ownerId: 'owner' } }).principal.kind).toBe('owner');
    expect(RunnerRequestSchema.parse({ ...base, principal: { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'subject' } }).principal.kind).toBe('external');
    expect(() => RunnerRequestSchema.parse({ ...base, principal: { kind: 'external', principalId: 'principal_caller_chosen' } })).toThrow();
  });

  it('retains the legacy owner-only runner request during expand-contract rollout', () => {
    const legacy = RunnerRequestSchema.parse({ version: 1, ownerId: 'owner', operation: 'workspace_list', input: {} });
    expect(legacy).toMatchObject({ version: 1, ownerId: 'owner' });
    expect(() => RunnerRequestSchema.parse({ version: 1, ownerId: 'owner', principal: { kind: 'owner', ownerId: 'other' }, operation: 'workspace_list', input: {} })).toThrow();
  });

  it('validates an optional exact legacy owner mapping in trusted runner config', () => {
    const runner = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters', jobsRoot: '/jobs', stateDb: '/state/state.db',
      executorImage: 'executor:latest', allowedGitHosts: ['github.com']
    };
    const mapping = { legacyOwnerId: 'owner', issuer: 'https://team.cloudflareaccess.com', subject: 'owner-subject' };
    expect(RunnerConfigSchema.parse({ ...runner, authMode: 'cloudflare-access', legacyPrincipalMapping: mapping }).legacyPrincipalMapping).toEqual(mapping);
    expect(() => RunnerConfigSchema.parse({ ...runner, legacyPrincipalMapping: mapping })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, authMode: 'cloudflare-access', legacyPrincipalMapping: { ...mapping, issuer: 'http://team.cloudflareaccess.com' } })).toThrow();
  });

  it('bounds the per-owner concurrent workspace limit and ships the shared default', () => {
    const runner = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters', jobsRoot: '/jobs', stateDb: '/state/state.db',
      executorImage: 'executor:latest', allowedGitHosts: ['github.com']
    };

    expect(DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER).toBe(3);
    expect(RunnerConfigSchema.parse(runner).maxActiveWorkspacesPerOwner).toBe(DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER);
    expect(RunnerConfigSchema.parse({ ...runner, maxActiveWorkspacesPerOwner: '1' }).maxActiveWorkspacesPerOwner).toBe(1);
    expect(RunnerConfigSchema.parse({ ...runner, maxActiveWorkspacesPerOwner: 64 }).maxActiveWorkspacesPerOwner).toBe(64);
    expect(() => RunnerConfigSchema.parse({ ...runner, maxActiveWorkspacesPerOwner: '0' })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, maxActiveWorkspacesPerOwner: 65 })).toThrow();
  });

  it('bounds the lifecycle environment settings by the shared lifecycle bounds', () => {
    const runner = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters', jobsRoot: '/jobs', stateDb: '/state/state.db',
      executorImage: 'executor:latest', allowedGitHosts: ['github.com']
    };
    for (const name of ['maxActiveWorkspacesPerOwner', 'idleTtlSeconds', 'wallTtlSeconds', 'maxWallTtlSeconds', 'recoverableGraceSeconds'] as const) {
      const { max } = WORKSPACE_LIFECYCLE_BOUNDS[name];
      expect(RunnerConfigSchema.parse({ ...runner, [name]: max })[name]).toBe(max);
      expect(() => RunnerConfigSchema.parse({ ...runner, [name]: max + 1 })).toThrow();
    }
    // The idle floor stays at 30 seconds for existing environments; the Dashboard floor is a minute.
    expect(RunnerConfigSchema.parse({ ...runner, idleTtlSeconds: 30 }).idleTtlSeconds).toBe(30);
    expect(RunnerConfigSchema.parse({ ...runner, wallTtlSeconds: WORKSPACE_LIFECYCLE_BOUNDS.wallTtlSeconds.min }).wallTtlSeconds).toBe(60);
    expect(() => RunnerConfigSchema.parse({ ...runner, wallTtlSeconds: 59 })).toThrow();
    // The lifetime ceiling is optional and may never be below the default lifetime.
    expect(RunnerConfigSchema.parse(runner).maxWallTtlSeconds).toBeUndefined();
    expect(RunnerConfigSchema.parse({ ...runner, wallTtlSeconds: 900, maxWallTtlSeconds: '3600' }).maxWallTtlSeconds).toBe(3_600);
    expect(() => RunnerConfigSchema.parse({ ...runner, wallTtlSeconds: 900, maxWallTtlSeconds: 600 })).toThrow(/WORKSPACE_MAX_WALL_TTL_SECONDS/);
  });

  it('accepts a bounded workspace_open lifetime request', () => {
    const base = { repositoryUrl: 'https://github.com/example/repo.git', idempotencyKey: 'open-lifetime-1' };
    expect(TOOL_SCHEMA_BY_NAME.workspace_open.parse({ ...base, ttlSeconds: 3_600, idleTtlSeconds: 1_800 }))
      .toMatchObject({ ttlSeconds: 3_600, idleTtlSeconds: 1_800 });
    expect(TOOL_SCHEMA_BY_NAME.workspace_open.parse(base)).not.toHaveProperty('ttlSeconds');
    for (const invalid of [{ ttlSeconds: 59 }, { ttlSeconds: 86_401 }, { ttlSeconds: 1.5 }, { idleTtlSeconds: 59 }, { idleTtlSeconds: 43_201 }]) {
      expect(TOOL_SCHEMA_BY_NAME.workspace_open.safeParse({ ...base, ...invalid }).success).toBe(false);
    }
  });

  it('accepts only complete, unique Access principal relinks', () => {
    const runner = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters', jobsRoot: '/jobs', stateDb: '/state/state.db',
      executorImage: 'executor:latest', allowedGitHosts: ['github.com'], authMode: 'cloudflare-access' as const
    };
    const mapping = {
      oldIssuer: 'https://old.cloudflareaccess.com', oldSubject: 'old-subject',
      newIssuer: 'https://new.cloudflareaccess.com', newSubject: 'new-subject'
    };
    expect(RunnerConfigSchema.parse({ ...runner, principalRelinks: [mapping] }).principalRelinks).toEqual([mapping]);
    expect(() => RunnerConfigSchema.parse({ ...runner, principalRelinks: [{ ...mapping, newSubject: undefined }] })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, principalRelinks: [mapping, mapping] })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, principalRelinks: [{
      ...mapping, newIssuer: mapping.oldIssuer, newSubject: mapping.oldSubject
    }] })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, authMode: 'owner-bearer', principalRelinks: [mapping] })).toThrow();
  });

  it('uses a fixed GitHub installation only in owner mode and an App slug in Access mode', () => {
    const runner = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters', jobsRoot: '/jobs', stateDb: '/state/state.db',
      executorImage: 'executor:latest', allowedGitHosts: ['github.com']
    };
    const app = { appId: 1, privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----' };
    expect(() => RunnerConfigSchema.parse({ ...runner, githubApp: app })).toThrow();
    expect(RunnerConfigSchema.parse({ ...runner, githubApp: { ...app, installationId: 2 } }).githubApp?.installationId).toBe(2);
    expect(() => RunnerConfigSchema.parse({ ...runner, authMode: 'cloudflare-access', githubApp: app })).toThrow();
    expect(RunnerConfigSchema.parse({ ...runner, authMode: 'cloudflare-access', githubApp: { ...app, appSlug: 'cloud-harness' } }).githubApp?.appSlug).toBe('cloud-harness');
  });

  it('validates the AgentKit registry configuration, including the credential secret name', () => {
    const runner = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters', jobsRoot: '/jobs', stateDb: '/state/state.db',
      executorImage: 'executor:latest', allowedGitHosts: ['github.com']
    };
    const defaults = RunnerConfigSchema.parse(runner);
    expect(defaults.agentkitRegistryUrl).toBe('https://agentkit.best');
    expect(defaults.agentkitRegistryCredentialSecret).toBe('AGENTKIT_REGISTRY_TOKEN');
    expect(defaults.agentkitRegistryKeyId).toBeUndefined();
    expect(defaults.agentkitRegistryPublicKey).toBeUndefined();

    // A secret name that cannot exist in the secret store is rejected at startup,
    // not when a workspace first asks for a licensed kit.
    expect(() => RunnerConfigSchema.parse({ ...runner, agentkitRegistryCredentialSecret: 'agentkit-registry-token' })).toThrow();
    // Reserved control-plane names must stay unusable as the registry credential.
    expect(() => RunnerConfigSchema.parse({ ...runner, agentkitRegistryCredentialSecret: 'RUNNER_TOKEN' })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, agentkitRegistryCredentialSecret: 'CH_REGISTRY_TOKEN' })).toThrow();
    expect(() => RunnerConfigSchema.parse({ ...runner, agentkitRegistryUrl: 'http://agentkit.best' })).toThrow();
    expect(RunnerConfigSchema.parse({ ...runner, agentkitRegistryCredentialSecret: 'LICENCE_TOKEN' }).agentkitRegistryCredentialSecret)
      .toBe('LICENCE_TOKEN');
  });

  it('rejects option-shaped Git arguments and incomplete branch mutations', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    expect(() => TOOL_SCHEMA_BY_NAME.git_checkout.parse({ workspaceId, ref: '--help', create: false })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_fetch.parse({ workspaceId, remote: '--upload-pack=evil' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_branch.parse({ workspaceId, action: 'delete', force: false })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: ':refs/heads/main' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'main:refs/heads/main', forceWithLease: true })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'main', forceWithLease: true, expectedRemoteOid: 'a'.repeat(40) })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, forceWithLease: false, expectedRemoteOid: 'a'.repeat(40) })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_rebase.parse({ workspaceId, action: 'start' })).toThrow();
  });
  it('accepts shorthand branch refspecs and rejects non-branch destinations', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    expect(TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'main:main' })).toMatchObject({ refspec: 'main:main' });
    expect(TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'HEAD:main' })).toMatchObject({ refspec: 'HEAD:main' });
    expect(TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'feat/abc:feat/abc' })).toMatchObject({ refspec: 'feat/abc:feat/abc' });
    expect(TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'main:main', forceWithLease: true, expectedRemoteOid: 'a'.repeat(40) })).toMatchObject({ refspec: 'main:main' });
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'main:refs/tags/v1.0' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: 'main:refs/notes/review' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.git_push.parse({ workspaceId, refspec: ':main' })).toThrow();
  });

  it('accepts git_push create-only and delete-if-match leases and rejects incomplete or ambiguous ones', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const oid = 'a'.repeat(40);
    const push = TOOL_SCHEMA_BY_NAME.git_push;
    expect(push.parse({ workspaceId, refspec: 'HEAD:merge-lock', forceWithLease: true, expectedAbsent: true })).toMatchObject({ expectedAbsent: true, delete: false });
    expect(push.parse({ workspaceId, refspec: 'merge-lock', forceWithLease: true, expectedRemoteOid: oid, delete: true })).toMatchObject({ delete: true });
    expect(() => push.parse({ workspaceId, refspec: 'HEAD:merge-lock', expectedAbsent: true })).toThrow();
    expect(() => push.parse({ workspaceId, refspec: 'HEAD:merge-lock', forceWithLease: true, expectedAbsent: true, expectedRemoteOid: oid })).toThrow();
    expect(() => push.parse({ workspaceId, refspec: 'merge-lock', forceWithLease: true, expectedAbsent: true, delete: true })).toThrow();
    expect(() => push.parse({ workspaceId, refspec: 'merge-lock', delete: true })).toThrow();
    expect(() => push.parse({ workspaceId, refspec: 'HEAD:merge-lock', forceWithLease: true, expectedRemoteOid: oid, delete: true })).toThrow();
    expect(() => push.parse({ workspaceId, refspec: 'HEAD', forceWithLease: true, expectedRemoteOid: oid, delete: true })).toThrow();
    expect(() => push.parse({ workspaceId, forceWithLease: true, expectedRemoteOid: oid, delete: true })).toThrow();
  });

  it('advertises GitHub list limits that the per-action validation accepts', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    for (const tool of ['github_read', 'github_action'] as const) {
      const schema = TOOL_SCHEMA_BY_NAME[tool];
      const limit = (z.toJSONSchema(schema, { io: 'input' }) as { properties: { limit: { maximum: number; description?: string } } }).properties.limit;
      expect(limit.maximum).toBe(250);
      expect(limit.description).toMatch(/compare accepts up to 250/);
      expect(limit.description).toMatch(/every other list action accepts up to 100/);
      expect(schema.parse({ workspaceId, action: 'compare', base: 'main', head: 'dev', limit: 250 })).toMatchObject({ limit: 250 });
      expect(() => schema.parse({ workspaceId, action: 'compare', base: 'main', head: 'dev', limit: 251 })).toThrow();
      const sha = 'c'.repeat(40);
      const required: Record<string, Record<string, unknown>> = {
        issue_list: {}, pr_list: {}, commit_list: {}, release_list: {}, tag_list: {}, workflow_runs_list: {},
        pr_review_threads: { prNumber: 3 }, commit_status_get: { sha }, check_runs_list: { sha }, workflow_run_view: { runId: 9001 }
      };
      for (const [action, extra] of Object.entries(required)) {
        expect(schema.parse({ workspaceId, action, ...extra, limit: 100 })).toMatchObject({ limit: 100 });
        for (const tooLarge of [101, 150, 250]) {
          expect(() => schema.parse({ workspaceId, action, ...extra, limit: tooLarge })).toThrow();
        }
      }
    }
  });

  it('validates the merge-train GitHub actions on their tool surfaces', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const sha = 'b'.repeat(40);
    const action = TOOL_SCHEMA_BY_NAME.github_action;
    const read = TOOL_SCHEMA_BY_NAME.github_read;
    expect(action.parse({ workspaceId, action: 'commit_status_create', sha, state: 'pending', context: 'merge-train', targetUrl: 'https://ci.example.test/1', idempotencyKey: 'status-key-1' }))
      .toMatchObject({ action: 'commit_status_create', state: 'pending' });
    expect(() => action.parse({ workspaceId, action: 'commit_status_create', sha: 'main', state: 'pending', context: 'x' })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'commit_status_create', sha, state: 'neutral', context: 'x' })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'commit_status_create', sha, state: 'success', context: 'a\nb' })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'commit_status_create', sha, state: 'success', context: 'x', targetUrl: 'http://insecure.test' })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'commit_status_create', sha, state: 'success', context: 'x', description: 'd'.repeat(141) })).toThrow();

    expect(action.parse({ workspaceId, action: 'workflow_dispatch', workflow: 'ci.yml', ref: 'refs/heads/dev', inputs: { train: '7' } })).toMatchObject({ workflow: 'ci.yml' });
    expect(action.parse({ workspaceId, action: 'workflow_dispatch', workflow: 1234, ref: 'dev' })).toMatchObject({ workflow: 1234 });
    expect(() => action.parse({ workspaceId, action: 'workflow_dispatch', workflow: '../ci.yml', ref: 'dev' })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'workflow_dispatch', workflow: 'ci.yml', ref: 'dev', inputs: Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`k${i}`, 'v'])) })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'workflow_dispatch', workflow: 'ci.yml', ref: 'dev', inputs: { a: 'x'.repeat(40_000), b: 'é'.repeat(20_000) } })).toThrow();
    expect(() => action.parse({ workspaceId, action: 'workflow_dispatch', workflow: 'ci.yml', ref: 'a'.repeat(40) })).toThrow();
    expect(action.parse({ workspaceId, action: 'workflow_run_rerun_failed', runId: 9001 })).toMatchObject({ runId: 9001 });

    expect(read.parse({ workspaceId, action: 'workflow_runs_list', headSha: sha, event: 'workflow_dispatch' })).toMatchObject({ limit: 20 });
    expect(read.parse({ workspaceId, action: 'commit_status_get', sha })).toMatchObject({ limit: 100 });
    expect(read.parse({ workspaceId, action: 'ref_get', ref: 'refs/heads/merge-lock' })).toMatchObject({ ref: 'refs/heads/merge-lock' });
    expect(() => read.parse({ workspaceId, action: 'ref_get', ref: 'merge-lock' })).toThrow();
    expect(read.parse({ workspaceId, action: 'pr_reviews', prNumber: 12 })).toMatchObject({ prNumber: 12 });
    expect(() => read.parse({ workspaceId, action: 'workflow_dispatch', workflow: 'ci.yml', ref: 'dev' })).toThrow();
    expect(() => read.parse({ workspaceId, action: 'commit_status_create', sha, state: 'success', context: 'x' })).toThrow();
  });

  it('validates check run writes: a full SHA, single-line names, a completing conclusion and bounded output', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const sha = 'b'.repeat(40);
    const action = TOOL_SCHEMA_BY_NAME.github_action;
    const create = { workspaceId, action: 'check_run_create', sha, name: 'Cloud Harness: Review' };
    expect(GITHUB_WRITE_ACTIONS).toEqual(expect.arrayContaining(['check_run_create', 'check_run_update']));
    expect(action.parse({ ...create, title: 'Agent running', summary: 'Started.', idempotencyKey: 'check-key-1' }))
      .toMatchObject({ status: 'in_progress', title: 'Agent running' });
    expect(action.parse({ ...create, status: 'completed', conclusion: 'timed_out' })).toMatchObject({ conclusion: 'timed_out' });
    expect(action.parse({ ...create, repositoryId: 'docs' })).toMatchObject({ repositoryId: 'docs' });
    expect(() => action.parse({ ...create, sha: 'main' })).toThrow();
    expect(() => action.parse({ ...create, sha: sha.slice(1) })).toThrow();
    expect(() => action.parse({ ...create, name: 'a\nb' })).toThrow();
    expect(() => action.parse({ ...create, name: 'n'.repeat(256) })).toThrow();
    expect(() => action.parse({ ...create, status: 'completed' })).toThrow();
    expect(() => action.parse({ ...create, conclusion: 'success' })).toThrow();
    expect(() => action.parse({ ...create, status: 'completed', conclusion: 'action_required' })).toThrow();
    expect(() => action.parse({ ...create, title: 'Only a title' })).toThrow();
    expect(() => action.parse({ ...create, title: 't\nt', summary: 's' })).toThrow();
    expect(action.parse({ ...create, title: 't', summary: 's'.repeat(65_535) })).toMatchObject({ title: 't' });
    expect(() => action.parse({ ...create, title: 't', summary: 's'.repeat(65_536) })).toThrow();
    // Characters within GitHub's limit can still exceed the byte bound the helper argument needs.
    expect(() => action.parse({ ...create, title: 't', summary: 'é'.repeat(40_000) })).toThrow();

    const update = { workspaceId, action: 'check_run_update', checkRunId: 42 };
    expect(action.parse({ ...update, status: 'completed', conclusion: 'cancelled', title: 'Agent cancelled', summary: 'Cancelled.' }))
      .toMatchObject({ checkRunId: 42, conclusion: 'cancelled' });
    expect(action.parse({ ...update, conclusion: 'success' })).toMatchObject({ conclusion: 'success' });
    expect(() => action.parse(update)).toThrow();
    expect(() => action.parse({ ...update, checkRunId: 0, conclusion: 'success' })).toThrow();
    expect(() => action.parse({ ...update, status: 'in_progress', conclusion: 'success' })).toThrow();
    expect(() => action.parse({ ...update, status: 'completed' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.github_read.parse({ ...update, conclusion: 'success' })).toThrow();
  });


  it('rejects workspace-root file mutations and validates dependency handles', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    expect(() => TOOL_SCHEMA_BY_NAME.files_delete.parse({ workspaceId, path: '.', recursive: true })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.files_move.parse({ workspaceId, source: '.', destination: 'moved', overwrite: false })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.tasks_run.parse({ workspaceId, command: 'true', idempotencyKey: 'task-test', dependsOn: ['task_invalid'] })).toThrow();
  });

  it('validates files_write_batch schemas and boundaries', () => {
    const validBatch = {
      files: [
        { path: 'plans/plan.md', content: '# Plan', expectedSha256: 'a'.repeat(64) },
        { path: 'src/main.ts', content: 'console.log("hello");' }
      ],
      createParents: true,
      atomic: true
    };
    expect(TOOL_SCHEMA_BY_NAME.files_write_batch.parse(validBatch)).toMatchObject({ createParents: true, atomic: true });
    expect(() => TOOL_SCHEMA_BY_NAME.files_write_batch.parse({ files: [] })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.files_write_batch.parse({ files: [{ path: '../outside.txt', content: 'hack' }] })).toThrow();
  });

  it('accepts a create-only batch entry only inside an atomic batch and without a content fence', () => {
    const schema = TOOL_SCHEMA_BY_NAME.files_write_batch;
    expect(schema.parse({ files: [{ path: 'src/new.ts', content: 'x', createOnly: true }] }).files[0])
      .toEqual({ path: 'src/new.ts', content: 'x', createOnly: true });
    // The flag is optional and omitted entries keep their previous meaning.
    expect(schema.parse({ files: [{ path: 'src/new.ts', content: 'x' }] }).files[0]).not.toHaveProperty('createOnly');
    expect(schema.safeParse({ files: [{ path: 'src/new.ts', content: 'x', createOnly: 'yes' }] }).success).toBe(false);
    const nonAtomic = schema.safeParse({ atomic: false, files: [{ path: 'src/new.ts', content: 'x', createOnly: true }] });
    expect(nonAtomic.success).toBe(false);
    expect(nonAtomic.error?.issues[0]).toMatchObject({ path: ['files', 0, 'createOnly'], message: 'createOnly requires atomic' });
    const fenced = schema.safeParse({ files: [{ path: 'src/new.ts', content: 'x', createOnly: true, expectedSha256: 'a'.repeat(64) }] });
    expect(fenced.success).toBe(false);
    expect(fenced.error?.issues[0]?.message).toBe('createOnly cannot be combined with expectedSha256');
    // createOnly: false is the ordinary write and combines with either.
    expect(schema.safeParse({ atomic: false, files: [{ path: 'a.ts', content: 'x', createOnly: false, expectedSha256: 'a'.repeat(64) }] }).success).toBe(true);
  });

  it('validates workspace_finalize schemas and options', () => {
    const validFinalize = {
      commitMessage: 'feat(ux): improve developer experience',
      push: true,
      all: true
    };
    expect(TOOL_SCHEMA_BY_NAME.workspace_finalize.parse(validFinalize)).toMatchObject({ push: true, all: true });
    expect(() => TOOL_SCHEMA_BY_NAME.workspace_finalize.parse({ commitMessage: '' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.workspace_finalize.parse({ commitMessage: 'msg', authorEmail: 'invalid-email' })).toThrow();
  });

  it('validates operation status, cancel, and wait schemas', () => {
    const validOpId = `op_${'a'.repeat(24)}`;
    expect(TOOL_SCHEMA_BY_NAME.operation_status.parse({ operationId: validOpId })).toMatchObject({ operationId: validOpId });
    expect(TOOL_SCHEMA_BY_NAME.operation_cancel.parse({ operationId: validOpId })).toMatchObject({ operationId: validOpId });
    expect(TOOL_SCHEMA_BY_NAME.operation_wait.parse({ operationId: validOpId, timeoutMs: 5000 })).toMatchObject({ timeoutMs: 5000 });
    expect(() => TOOL_SCHEMA_BY_NAME.operation_status.parse({ operationId: '' })).toThrow();
  });

  it('validates extended github_action schemas for comments and labels', () => {
    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'issue_comment',
      issueNumber: 42,
      body: 'Comment body here'
    })).toMatchObject({ action: 'issue_comment', issueNumber: 42 });

    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'label_create',
      name: 'ready to ship stable',
      color: '0E8A16',
      description: 'Ready for stable'
    })).toMatchObject({ action: 'label_create', name: 'ready to ship stable' });

    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'issue_labels_add',
      issueNumber: 42,
      labels: ['bug', 'p0']
    })).toMatchObject({ action: 'issue_labels_add', labels: ['bug', 'p0'] });

    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'issue_update',
      issueNumber: 42,
      state: 'closed',
      stateReason: 'completed'
    })).toMatchObject({ action: 'issue_update', state: 'closed' });
  });

  it('validates pull request and extended issue schemas in github_action', () => {
    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'pr_create',
      title: 'feat: add brokered github operations',
      body: 'PR body',
      head: 'feat/gh-ops',
      base: 'main',
      draft: true,
      labels: ['enhancement']
    })).toMatchObject({
      action: 'pr_create',
      title: 'feat: add brokered github operations',
      draft: true,
      labels: ['enhancement']
    });

    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'pr_update',
      prNumber: 10,
      title: 'Updated title',
      state: 'closed'
    })).toMatchObject({ action: 'pr_update', prNumber: 10, title: 'Updated title', state: 'closed' });

    expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'pr_update',
      prNumber: 10
    })).toThrow();

    expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'pr_update',
      prNumber: 10,
      state: 'all'
    })).toThrow();

    expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'issue_update',
      issueNumber: 10,
      state: 'all'
    })).toThrow();

    const strippedPrList = TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'pr_list',
      title: 'ignored',
      prNumber: 10
    }) as Record<string, unknown>;
    expect(strippedPrList.title).toBeUndefined();
    expect(strippedPrList.prNumber).toBeUndefined();
    expect(strippedPrList.limit).toBe(20);
    expect(strippedPrList.state).toBe('open');
    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'pr_comment',
      prNumber: 10,
      body: 'LGTM!',
      idempotencyKey: 'idem_key_123'
    })).toMatchObject({ action: 'pr_comment', prNumber: 10, body: 'LGTM!' });

    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      action: 'issue_create',
      title: 'New bug report',
      body: 'Bug description',
      labels: ['bug', 'p1'],
      assignees: ['octocat']
    })).toMatchObject({
      action: 'issue_create',
      title: 'New bug report',
      labels: ['bug', 'p1'],
      assignees: ['octocat']
    });

    const validWs = `ws_${'a'.repeat(24)}`;
    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      workspaceId: validWs,
      action: 'issue_list',
      limit: 5,
      state: 'open'
    })).toMatchObject({ workspaceId: validWs, action: 'issue_list', limit: 5 });

    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({
      workspaceId: validWs,
      action: 'pr_list',
      limit: 5,
      state: 'all'
    })).toMatchObject({ workspaceId: validWs, action: 'pr_list', limit: 5 });
  });

  it('validates workspace lease renew, recovery, context, capabilities, and git identity schemas', () => {
    expect(TOOL_SCHEMA_BY_NAME.workspace_lease_renew.parse({ extensionSeconds: 3600 })).toMatchObject({ extensionSeconds: 3600 });
    expect(TOOL_SCHEMA_BY_NAME.workspace_recover.parse({})).toMatchObject({ mode: 'resume' });
    expect(TOOL_SCHEMA_BY_NAME.workspace_recover.parse({ mode: 'resume' })).toMatchObject({ mode: 'resume' });
    expect(TOOL_SCHEMA_BY_NAME.workspace_recover.parse({ mode: 'patch' })).toMatchObject({ mode: 'patch' });
    expect(TOOL_SCHEMA_BY_NAME.workspace_recover.parse({ mode: 'status' })).toMatchObject({ mode: 'status' });
    expect(TOOL_SCHEMA_BY_NAME.workspace_recover.parse({ mode: 'export', targetBranch: 'backup' })).toMatchObject({ mode: 'export', targetBranch: 'backup' });
    expect(TOOL_SCHEMA_BY_NAME.workspace_context.parse({})).toBeDefined();
    expect(TOOL_SCHEMA_BY_NAME.workspace_capabilities.parse({})).toBeDefined();
    expect(TOOL_SCHEMA_BY_NAME.workspace_capabilities.parse({ workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaa' })).toMatchObject({ workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaa' });
    expect(TOOL_SCHEMA_BY_NAME.git_identity_status.parse({})).toBeDefined();
    expect(TOOL_SCHEMA_BY_NAME.git_identity_set.parse({ name: 'Dev', email: 'dev@example.com' })).toMatchObject({ name: 'Dev', email: 'dev@example.com' });
  });

  it('validates REPOSITORY_OPERATION_NOT_AUTHORIZED and structured error details', () => {
    const errorResult = ToolResultSchema.parse({
      ok: false,
      message: 'Not authorized to push',
      error: {
        code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED',
        message: 'Git push is not authorized for repository',
        retryable: false,
        operation: 'git_push',
        repository: 'owner/repo',
        requiredCapability: 'repository.push'
      }
    });
    expect(errorResult.error?.code).toBe('REPOSITORY_OPERATION_NOT_AUTHORIZED');
    expect(errorResult.error?.operation).toBe('git_push');
    expect(errorResult.error?.repository).toBe('owner/repo');
    expect(errorResult.error?.requiredCapability).toBe('repository.push');

    const err = new HarnessError('REPOSITORY_OPERATION_NOT_AUTHORIZED', 'Push forbidden', 403, false, {
      operation: 'git_push',
      repository: 'owner/repo',
      requiredCapability: 'repository.push'
    });
    expect(err.code).toBe('REPOSITORY_OPERATION_NOT_AUTHORIZED');
    expect(err.operation).toBe('git_push');
    expect(err.repository).toBe('owner/repo');
    expect(err.requiredCapability).toBe('repository.push');
  });

  it('validates capability result schemas', () => {
    const parsed = WorkspaceCapabilityResultSchema.parse({
      workspaceId: 'ws_123',
      repository: 'owner/repo',
      repositoryUrl: 'https://github.com/owner/repo',
      capabilities: {
        repository: {
          read: true,
          push: true,
          issuesRead: false,
          issuesWrite: false,
          pullRequestsRead: false,
          pullRequestsWrite: false
        },
        workspace: {
          shell: true,
          tasks: true,
          sessions: true,
          deployments: true,
          privileged: false,
          networkProfile: 'network-none'
        }
      },
      permissions: {
        contents: { read: true, write: true },
        issues: { read: false, write: false },
        pullRequests: { read: false, write: false }
      },
      operations: {
        gitFetch: true,
        gitPull: true,
        gitPush: true,
        issueList: false,
        issueView: false,
        issueCreate: false,
        issueComment: false,
        issueUpdate: false,
        issuePublish: false,
        labelCreate: false,
        pullRequestList: false,
        pullRequestView: false,
        pullRequestCreate: false,
        execRun: true,
        privilegedExec: false,
        deploymentsRun: true
      }
    });
    expect(parsed.capabilities.repository.push).toBe(true);
    expect(parsed.permissions.contents.write).toBe(true);
    expect(parsed.operations.gitPush).toBe(true);
  });

  it('carries the managed toolbox error codes in the result envelope', () => {
    for (const code of ['NOT_SUPPORTED', 'PACKAGE_APPROVAL_REQUIRED', 'PACKAGE_BUILD_FAILED', 'PACKAGE_VERIFICATION_FAILED'] as const) {
      expect(ErrorCodeSchema.parse(code)).toBe(code);
      const result = ToolResultSchema.parse({ ok: false, message: 'refused', error: { code, message: 'refused', retryable: false } });
      expect(result.error?.code).toBe(code);
      expect(new HarnessError(code, 'refused', 409).code).toBe(code);
    }
    expect(() => ErrorCodeSchema.parse('PACKAGE_UNKNOWN')).toThrow();
  });

  it('validates executor network profile schemas and legacy rejection', () => {
    expect(ExecutorNetworkProfileSchema.parse('network-none')).toBe('network-none');
    expect(ExecutorNetworkProfileSchema.parse('dependency-access')).toBe('dependency-access');
    expect(() => ExecutorNetworkProfileSchema.parse('none')).toThrow();
    expect(() => ExecutorNetworkProfileSchema.parse('bridge')).toThrow();

    expect(WorkspaceNetworkExposureSchema.parse('local-host')).toBe('local-host');
    expect(WorkspaceNetworkExposureSchema.parse('network-none')).toBe('network-none');

    expect(ErrorCodeSchema.parse('DEPENDENCY_EGRESS_UNAVAILABLE')).toBe('DEPENDENCY_EGRESS_UNAVAILABLE');

    const validOpen = TOOL_SCHEMA_BY_NAME.workspace_open.parse({
      repositoryUrl: 'https://github.com/owner/repo.git',
      idempotencyKey: 'idempotency-123',
      networkProfile: 'dependency-access'
    });
    expect(validOpen.networkProfile).toBe('dependency-access');

    expect(() => TOOL_SCHEMA_BY_NAME.workspace_open.parse({
      repositoryUrl: 'https://github.com/owner/repo.git',
      idempotencyKey: 'idempotency-123',
      networkMode: 'bridge'
    })).toThrow(/networkMode was replaced by networkProfile/);

    expect(() => TOOL_SCHEMA_BY_NAME.workspace_open.parse({
      repositoryUrl: 'https://github.com/owner/repo.git',
      idempotencyKey: 'idempotency-123',
      networkMode: 'none'
    })).toThrow(/networkMode was replaced by networkProfile/);

    const openSchema = z.toJSONSchema(TOOL_SCHEMA_BY_NAME.workspace_open, { io: 'input' }) as {
      properties?: Record<string, { deprecated?: boolean; description?: string }>;
    };
    expect(openSchema.properties?.networkMode?.deprecated).toBe(true);
    expect(openSchema.properties?.networkMode?.description).toMatch(/replaced by networkProfile/);
  });

  it('validates provenance, context manifest, scoped memories, and hooks schemas', () => {
    const sampleProvenance = {
      source: 'repository',
      trust: 'untrusted-executor',
      mutableBy: 'repository-commit',
      path: 'CLAUDE.md',
      contentSha256: 'a'.repeat(64),
      discoveredAt: new Date().toISOString()
    };
    expect(() => ProvenanceSchema.parse(sampleProvenance)).not.toThrow();

    // Invalid source
    expect(() => ProvenanceSchema.parse({ ...sampleProvenance, source: 'unknown' })).toThrow();

    const sampleManifestItem = {
      id: 'ctx_claude_root',
      kind: 'instruction',
      format: 'claude',
      clients: ['claude', 'all'],
      path: 'CLAUDE.md',
      contentSha256: 'a'.repeat(64),
      byteCount: 1024,
      provenance: sampleProvenance
    };
    expect(() => ContextManifestItemSchema.parse(sampleManifestItem)).not.toThrow();

    const sampleManifest = {
      contractVersion: 1,
      returnedBytes: 1024,
      scannedFiles: 1,
      scannedSourceBytes: 1024,
      truncated: false,
      truncationReasons: [],
      items: [sampleManifestItem],
      warnings: []
    };
    expect(() => ContextManifestSchema.parse(sampleManifest)).not.toThrow();

    // workspace_context enriched input
    expect(TOOL_SCHEMA_BY_NAME.workspace_context.parse({
      clientProfile: 'claude',
      include: ['instructions', 'skills'],
      contentMode: 'excerpt',
      maxBytes: 65536
    })).toMatchObject({
      clientProfile: 'claude',
      contentMode: 'excerpt',
      maxBytes: 65536
    });

    // memories_write with CAS generation
    expect(TOOL_SCHEMA_BY_NAME.memories_write.parse({
      scope: 'owner',
      name: 'architecture-notes',
      content: 'Important context',
      tags: ['arch', 'design'],
      expectedGeneration: 0
    })).toMatchObject({
      scope: 'owner',
      name: 'architecture-notes',
      expectedGeneration: 0
    });

    // memories_search
    expect(TOOL_SCHEMA_BY_NAME.memories_search.parse({
      query: 'architecture',
      scope: 'owner',
      tags: ['arch']
    })).toMatchObject({
      query: 'architecture',
      scope: 'owner'
    });

    // memories_delete
    expect(TOOL_SCHEMA_BY_NAME.memories_delete.parse({
      memoryId: 'mem_123456789012',
      expectedGeneration: 1
    })).toMatchObject({
      memoryId: 'mem_123456789012',
      expectedGeneration: 1
    });

    // hooks_activate
    expect(TOOL_SCHEMA_BY_NAME.hooks_activate.parse({
      manifestSha256: 'b'.repeat(64),
      events: ['pre_commit', 'post_checkout']
    })).toMatchObject({
      manifestSha256: 'b'.repeat(64),
      events: ['pre_commit', 'post_checkout']
    });

    // hooks_deactivate
    expect(TOOL_SCHEMA_BY_NAME.hooks_deactivate.parse({
      events: ['pre_commit']
    })).toMatchObject({
      events: ['pre_commit']
    });

    // skills_run requires expectedSha256
    expect(() => TOOL_SCHEMA_BY_NAME.skills_run.parse({ name: 'demo', script: 'run.sh' })).toThrow();
    // The grant field is accepted but deliberately not required by the schema, so a caller without one
    // still reaches the runner and receives an approval request that names the grant it needs, rather
    // than a validation error that hides the way forward.
    expect(TOOL_SCHEMA_BY_NAME.skills_run.parse({ name: 'demo', script: 'run.sh', expectedSha256: 'c'.repeat(64), approvalGrantToken: 'pvg_test' }).approvalGrantToken).toBe('pvg_test');
    expect(TOOL_SCHEMA_BY_NAME.skills_run.parse({ name: 'demo', script: 'run.sh', expectedSha256: 'c'.repeat(64) })).toMatchObject({
      name: 'demo',
      expectedSha256: 'c'.repeat(64)
    });

    // hooks_run requires expectedManifestSha256 or expectedSha256
    expect(() => TOOL_SCHEMA_BY_NAME.hooks_run.parse({ name: 'verify' })).toThrow();
    expect(TOOL_SCHEMA_BY_NAME.hooks_run.parse({ name: 'verify', expectedManifestSha256: 'd'.repeat(64) })).toMatchObject({
      name: 'verify',
      expectedManifestSha256: 'd'.repeat(64)
    });
    // An omitted timeoutMs stays unset so the worker applies the manifest hook's own timeout.
    expect(TOOL_SCHEMA_BY_NAME.hooks_run.parse({ name: 'verify', expectedManifestSha256: 'd'.repeat(64) })).not.toHaveProperty('timeoutMs');
    expect(TOOL_SCHEMA_BY_NAME.hooks_run.parse({ name: 'verify', expectedManifestSha256: 'd'.repeat(64), timeoutMs: 300_000 }).timeoutMs).toBe(300_000);
    expect(() => TOOL_SCHEMA_BY_NAME.hooks_run.parse({ name: 'verify', expectedManifestSha256: 'd'.repeat(64), timeoutMs: 99 })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.hooks_run.parse({ name: 'verify', expectedManifestSha256: 'd'.repeat(64), timeoutMs: 300_001 })).toThrow();
  });
  it('enforces capability consistency between advertised GitHub operations and exposed github_action tool', () => {
    const githubOps = [
      'issueList',
      'issueView',
      'issueCreate',
      'issueComment',
      'issueUpdate',
      'issuePublish',
      'labelCreate',
      'pullRequestList',
      'pullRequestView',
      'pullRequestCreate'
    ] as const;

    const ghSpec = TOOL_SPECS.find((tool) => tool.name === 'github_action');
    expect(ghSpec).toBeDefined();
    expect(ghSpec?.destructive).toBe(true);
    expect(ghSpec?.openWorld).toBe(true);
    expect(ghSpec?.readOnly).toBe(false);

    // If any GitHub operation is authorized in a capability profile, github_action must exist in TOOL_SPECS
    for (const op of githubOps) {
      const sampleCaps = WorkspaceCapabilityResultSchema.parse({
        workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaa',
        repository: 'owner/repo',
        repositoryUrl: 'https://github.com/owner/repo',
        capabilities: {
          repository: {
            read: true,
            push: true,
            issuesRead: op.startsWith('issue'),
            issuesWrite: op.startsWith('issue') && op !== 'issueList' && op !== 'issueView',
            pullRequestsRead: op.startsWith('pullRequest'),
            pullRequestsWrite: op === 'pullRequestCreate'
          },
          workspace: {
            shell: true,
            tasks: true,
            sessions: true,
            deployments: true,
            privileged: false,
            networkProfile: 'network-none'
          }
        },
        permissions: {
          contents: { read: true, write: true },
          issues: { read: op.startsWith('issue'), write: op.startsWith('issue') && op !== 'issueList' && op !== 'issueView' },
          pullRequests: { read: op.startsWith('pullRequest'), write: op === 'pullRequestCreate' }
        },
        operations: {
          gitFetch: true,
          gitPull: true,
          gitPush: true,
          issueList: op === 'issueList',
          issueView: op === 'issueView',
          issueCreate: op === 'issueCreate',
          issueComment: op === 'issueComment',
          issueUpdate: op === 'issueUpdate',
          issuePublish: op === 'issuePublish',
          labelCreate: op === 'labelCreate',
          pullRequestList: op === 'pullRequestList',
          pullRequestView: op === 'pullRequestView',
          pullRequestCreate: op === 'pullRequestCreate',
          execRun: true,
          privilegedExec: false,
          deploymentsRun: true
        }
      });

      if (sampleCaps.operations[op]) {
        expect(TOOL_SPECS.some((t) => t.name === 'github_action')).toBe(true);
      }
    }
  });
  it('parses and discovers every pull request review lifecycle action', () => {
    const thread = 'PRRT_kwDOabcdef123456';
    const sha = 'c'.repeat(40);
    const valid: Array<Record<string, unknown>> = [
      { action: 'pr_review', prNumber: 3, event: 'APPROVE' },
      { action: 'pr_review', prNumber: 3, event: 'REQUEST_CHANGES', body: 'fix', idempotencyKey: 'idem_review_1' },
      { action: 'pr_review_comment', prNumber: 3, body: 'nit', path: 'a/b.ts', line: 9, startLine: 7, side: 'LEFT', startSide: 'LEFT', commitId: sha },
      { action: 'pr_review_reply', threadId: thread, body: 'done' },
      { action: 'pr_review_thread_resolve', threadId: thread },
      { action: 'pr_review_thread_unresolve', threadId: thread },
      { action: 'pr_reviewers_request', prNumber: 3, reviewers: ['octocat'], teamReviewers: ['core'] },
      { action: 'pr_reviewers_remove', prNumber: 3, teamReviewers: ['core'] },
      { action: 'pr_ready', prNumber: 3 },
      { action: 'pr_convert_to_draft', prNumber: 3 },
      { action: 'pr_merge', prNumber: 3, method: 'squash', commitTitle: 't', commitBody: 'b', matchHeadCommit: sha },
      { action: 'pr_auto_merge_enable', prNumber: 3, method: 'rebase' },
      { action: 'pr_auto_merge_disable', prNumber: 3 }
    ];
    for (const input of valid) {
      expect(TOOL_SCHEMA_BY_NAME.github_action.parse(input), String(input.action)).toMatchObject(input);
      expect(GITHUB_WRITE_ACTIONS).toContain(input.action);
    }
    expect(TOOL_SCHEMA_BY_NAME.github_read.parse({ action: 'pr_review_threads', prNumber: 3 })).toMatchObject({ action: 'pr_review_threads', limit: 50 });
    expect(GITHUB_READ_ACTIONS).toContain('pr_review_threads');
    expect(TOOL_SCHEMA_BY_NAME.github_action.parse({ action: 'pr_review_comment', prNumber: 3, body: 'x', path: 'a.ts', line: 1 })).toMatchObject({ side: 'RIGHT' });
  });

  it('rejects malformed pull request review lifecycle inputs', () => {
    const bad: Array<Record<string, unknown>> = [
      { action: 'pr_review', prNumber: 3, event: 'DISMISS' },
      { action: 'pr_review', prNumber: 3, event: 'COMMENT' },
      { action: 'pr_review', prNumber: 3, event: 'REQUEST_CHANGES', body: '   ' },
      { action: 'pr_review_comment', prNumber: 3, body: 'x', path: 'a.ts', line: 5, startLine: 5 },
      { action: 'pr_review_comment', prNumber: 3, body: 'x', path: 'a.ts', line: 5, startSide: 'LEFT' },
      { action: 'pr_review_comment', prNumber: 3, body: 'x', path: 'a.ts', line: 0 },
      { action: 'pr_review_comment', prNumber: 3, body: 'x', path: 'a.ts', line: 5, commitId: 'main' },
      { action: 'pr_review_reply', threadId: 'MDExOlB1bGw=', body: 'x' },
      { action: 'pr_review_thread_resolve', threadId: 'PRRT_x; rm -rf' },
      { action: 'pr_reviewers_request', prNumber: 3 },
      { action: 'pr_reviewers_request', prNumber: 3, reviewers: ['bad name'] },
      { action: 'pr_reviewers_remove', prNumber: 3, teamReviewers: ['org/team'] },
      { action: 'pr_merge', prNumber: 3 },
      { action: 'pr_merge', prNumber: 3, method: 'fast-forward' },
      { action: 'pr_merge', prNumber: 3, method: 'rebase', commitTitle: 'x' },
      { action: 'pr_auto_merge_enable', prNumber: 3, method: 'rebase', commitBody: 'x' }
    ];
    for (const input of bad) {
      expect(() => TOOL_SCHEMA_BY_NAME.github_action.parse(input), JSON.stringify(input)).toThrow();
    }
  });

  it('exposes discoverable GitHub issue and pull request operations in github_action tool spec with valid action invariants', () => {
    const ghSpec = TOOL_SPECS.find((tool) => tool.name === 'github_action');
    expect(ghSpec).toBeDefined();
    const desc = ghSpec?.description ?? '';
    const title = ghSpec?.title ?? '';
    const combinedText = `${title} ${desc}`;

    // (a) Front-loaded discovery keywords and bridge to advertised capabilities
    expect(title).toContain('GitHub issues');
    expect(desc.startsWith('Create GitHub issues (action: "issue_create")')).toBe(true);
    expect(desc).toContain('operations.issueCreate');
    expect(desc).toContain('pull request');
    expect(desc).toContain('Uses broker-managed GitHub App credentials');

    // (b) Bidirectional invariant: derive action.enum from JSON schema and assert every value appears in title + description
    const schema = TOOL_SCHEMA_BY_NAME.github_action;
    const jsonSchema = (typeof schema.toJSONSchema === 'function'
      ? schema.toJSONSchema({ io: 'input' })
      : z.toJSONSchema(schema, { io: 'input' })) as { properties?: { action?: { enum?: string[] } } };
    const schemaActions = jsonSchema.properties?.action?.enum;
    expect(Array.isArray(schemaActions)).toBe(true);
    expect(schemaActions?.length).toBeGreaterThanOrEqual(15);

    for (const action of schemaActions!) {
      expect(combinedText, `action "${action}" must appear in github_action title or description`).toContain(action);
    }

    // And every action mentioned in the description must be in schemaActions
    const actionsMentioned = [...desc.matchAll(/\b(issue_[a-z_]+|pr_[a-z_]+|label_[a-z_]+)\b/g)].map((m) => m[1]);
    for (const mentioned of actionsMentioned) {
      expect(schemaActions).toContain(mentioned);
    }
  });


  it('ensures all registered TOOL_SPECS emit top-level object schemas with properties for client ingestion', () => {
    for (const spec of TOOL_SPECS) {
      const jsonSchema = typeof spec.inputSchema.toJSONSchema === 'function'
        ? spec.inputSchema.toJSONSchema({ io: 'input' })
        : z.toJSONSchema(spec.inputSchema, { io: 'input' });
      expect(jsonSchema.type, `tool ${spec.name} must have type: object`).toBe('object');
      expect(jsonSchema.properties, `tool ${spec.name} must have top-level properties`).toBeDefined();
      expect(Object.keys(jsonSchema.properties || {}).length, `tool ${spec.name} must have at least one property`).toBeGreaterThan(0);
    }
  });

  it('bounds opaque agent handles and every agent operation input', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const agentId = `agent_${'b'.repeat(24)}`;
    expect(() => AgentIdSchema.parse(agentId)).not.toThrow();
    expect(() => AgentIdSchema.parse(`agent_${'x'.repeat(19)}`)).toThrow();
    expect(AgentProxyOperationSchema.options).toEqual([
      'files_list', 'files_read', 'files_write', 'files_apply_patch', 'files_delete',
      'files_move', 'files_mkdir', 'grep_search', 'symbols_search', 'symbols_references',
      'exec_run', 'git_status', 'git_diff', 'files_write_batch', 'git_log', 'github_read',
      'mission_spawn', 'mission_status'
    ]);
    // Every proxy operation has exactly one replay class, and nothing outside the enum is classified.
    expect(Object.keys(AGENT_PROXY_REPLAY_CLASS).sort()).toEqual([...AgentProxyOperationSchema.options].sort());
    for (const operation of AgentProxyOperationSchema.options) {
      expect(AgentProxyReplayClassSchema.options).toContain(AGENT_PROXY_REPLAY_CLASS[operation]);
    }
    expect(Object.entries(AGENT_PROXY_REPLAY_CLASS).filter(([, replayClass]) => replayClass === 'read-safe').map(([operation]) => operation).sort())
      .toEqual(['files_list', 'files_read', 'git_diff', 'git_log', 'git_status', 'github_read', 'grep_search', 'mission_status', 'symbols_references', 'symbols_search']);
    expect(Object.entries(AGENT_PROXY_REPLAY_CLASS).filter(([, replayClass]) => replayClass === 'destructive').map(([operation]) => operation).sort())
      .toEqual(['exec_run', 'files_delete', 'files_move', 'files_write_batch', 'mission_spawn']);
    expect(AgentEffectErrorCodeSchema.options).toEqual(['EFFECT_UNKNOWN', 'EFFECT_NOT_APPLIED', 'EFFECT_RECEIPT_UNAVAILABLE']);
    expect(() => TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId,
      prompt: 'p',
      idempotencyKey: 'spawn-key-1234',
      profileId: 'default',
      proxyOperations: ['files_read'],
      ttlSeconds: 30,
      maxOutputBytes: 1_024,
      maxInputTokens: 1,
      maxOutputTokens: 1,
      maxCostMicros: 0
    })).not.toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId,
      prompt: 'x'.repeat(131_073),
      idempotencyKey: 'spawn-key-1234',
      profileId: 'default',
      proxyOperations: ['files_read']
    })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId,
      prompt: '😀'.repeat(32_769),
      idempotencyKey: 'spawn-key-1234',
      profileId: 'default',
      proxyOperations: ['files_read']
    })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId,
      prompt: 'p',
      idempotencyKey: 'spawn-key-1234',
      profileId: 'default',
      proxyOperations: ['git_push']
    })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId,
      prompt: 'p',
      idempotencyKey: 'spawn-key-1234',
      profileId: 'default',
      proxyOperations: ['files_read'],
      ownerId: 'public-identity-is-forbidden'
    })).toThrow();
    // An omitted profileId is valid input: the runner resolves the owner's default model profile and
    // fails closed with a configure remediation when none is set (covered by the agent manager tests).
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId, prompt: 'p', idempotencyKey: 'spawn-key-1234', proxyOperations: ['files_read']
    })).not.toHaveProperty('profileId');
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId, prompt: 'p', idempotencyKey: 'spawn-key-1234', proxyOperations: ['files_read'], continueFrom: agentId
    })).not.toHaveProperty('profileId');
    // dependencyBootstrap is optional with no default, so an omitted value keeps the idempotency payload unchanged.
    const spawnBase = { workspaceId, prompt: 'p', idempotencyKey: 'spawn-key-1234', proxyOperations: ['files_read'] };
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse(spawnBase)).not.toHaveProperty('dependencyBootstrap');
    for (const mode of ['auto', 'lockfile', 'none']) {
      expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse({ ...spawnBase, dependencyBootstrap: mode })).toMatchObject({ dependencyBootstrap: mode });
    }
    for (const mode of ['npm install', 'scripts', '', 'LOCKFILE']) {
      expect(TOOL_SCHEMA_BY_NAME.agent_spawn.safeParse({ ...spawnBase, dependencyBootstrap: mode }).success, mode).toBe(false);
    }
    // accountConnectionId is optional with no default; only an opaque connection id is accepted.
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse(spawnBase)).not.toHaveProperty('accountConnectionId');
    const accountConnectionId = `acct_${'a'.repeat(24)}`;
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse({ ...spawnBase, runtime: 'codex', accountConnectionId })).toMatchObject({ accountConnectionId });
    for (const value of ['', 'acct_', 'pool_aaaaaaaaaaaaaaaaaaaaaaaa', '/var/lib/cloud-harness/runtime-homes', `acct_${'a'.repeat(24)}/../x`]) {
      expect(TOOL_SCHEMA_BY_NAME.agent_spawn.safeParse({ ...spawnBase, accountConnectionId: value }).success, value).toBe(false);
    }
    expect(() => TOOL_SCHEMA_BY_NAME.agent_status.parse({ workspaceId, agentId })).not.toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_status.parse({ workspaceId, idempotencyKey: 'spawn-key-1234' })).not.toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_status.parse({ workspaceId, agentId, idempotencyKey: 'spawn-key-1234' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_logs.parse({ workspaceId, agentId, cursor: '-1' })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId, cursor: '0', limit: 25, types: ['lifecycle', 'tool'] })).not.toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId, types: ['tool', 'tool'] })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_events.parse({ workspaceId, agentId, limit: 201 })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_message.parse({
      workspaceId, agentId, idempotencyKey: 'message-key-1234', mode: 'steer', message: ''
    })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_list.parse({ workspaceId, limit: 101 })).toThrow();
  });

  it('publishes exact truthful agent annotations', () => {
    const specs = Object.fromEntries(TOOL_SPECS.filter(({ name }) => name.startsWith('agent_')).map((spec) => [spec.name, spec]));
    expect(Object.keys(specs).sort()).toEqual([
      'agent_cancel', 'agent_events', 'agent_list', 'agent_logs', 'agent_message', 'agent_result', 'agent_spawn', 'agent_status',
      'agent_trace_export', 'agent_verify', 'agent_trace_get', 'agent_trace_spans', 'agent_traces_list'
    ].sort());
    expect(specs.agent_spawn).toMatchObject({ title: 'Spawn coding agent', readOnly: false, destructive: true, idempotent: true, openWorld: true });
    expect(specs.agent_message).toMatchObject({ title: 'Message coding agent', readOnly: false, destructive: true, idempotent: true, openWorld: true });
    expect(specs.agent_cancel).toMatchObject({ title: 'Cancel coding agent', readOnly: false, destructive: true, idempotent: true, openWorld: false });
    expect(specs.agent_verify).toMatchObject({ title: 'Verify coding agent mission', readOnly: false, destructive: true, idempotent: true, openWorld: true });
    for (const name of ['agent_status', 'agent_result', 'agent_logs', 'agent_events', 'agent_list', 'agent_traces_list', 'agent_trace_get', 'agent_trace_spans', 'agent_trace_export']) {
      expect(specs[name]).toMatchObject({ readOnly: true, destructive: false, idempotent: true, openWorld: false });
    }
  });

  it('classifies the suggestion tool as egress without claiming it is side-effect free', () => {
    const spec = TOOL_SPECS.find(({ name }) => name === 'skill_suggest');

    expect(spec).toBeDefined();
    // readOnly is false on purpose: the tool writes an audit row and causes egress, so a "pure read"
    // classification would be inaccurate and could let a caller cache it as side-effect free.
    expect(spec).toMatchObject({
      title: 'Suggest a skill',
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: true
    });
    // The description is what a client shows a user before the call sends prompt content anywhere.
    expect(spec!.description).toMatch(/redacted prompt/i);
  });

  it('validates bounded agent status result data without public identity', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const agentId = `agent_${'b'.repeat(24)}`;
    const data = {
      agentId,
      workspaceId,
      parentAgentId: null,
      profileId: 'default',
      proxyOperations: ['files_read'],
      status: 'RUNNING',
      generation: 1,
      createdAt: '2026-08-17T00:00:00.000Z',
      startedAt: '2026-08-17T00:00:01.000Z',
      terminalAt: null,
      expiresAt: '2026-08-17T00:30:00.000Z',
      budget: { ttlSeconds: 1_800, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
      usage: { inputTokens: 10, outputTokens: 5, costMicros: 20, outputBytes: 100, eventCount: 2, toolTimeMs: 5, wallTimeMs: 50 },
      lease: {
        state: 'issuing',
        reservedMicros: 1_000_000,
        chargedMicros: null,
        tokens: { prompt: null, cacheRead: null, cacheWrite: null, output: null, reasoning: null },
        settledAt: null
      },
      lineageSpend: {
        lineageRootId: agentId,
        settledMicros: 0,
        reservedMicros: 1_000_000,
        unreconciledMicros: 0,
        committedMicros: 1_000_000,
        limitMicros: 2_000_000,
        remainingMicros: 1_000_000
      },
      terminalReason: null,
      terminalReasonCode: null,
      outcomeUnknown: false
    };
    expect(() => AgentStatusDataSchema.parse(data)).not.toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, terminalReasonCode: 'GATEWAY_BUDGET_REFUSED' })).not.toThrow();
    // Provider throttling and transient failures have their own codes, apart from a budget refusal.
    expect(() => AgentStatusDataSchema.parse({ ...data, terminalReasonCode: 'PROVIDER_RATE_LIMITED' })).not.toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, terminalReasonCode: 'PROVIDER_TRANSIENT' })).not.toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, terminalReasonCode: 'PROVIDER_THROTTLED' })).toThrow();
    // The ledger can hold no row for a lease, which the projection reports rather than inventing.
    expect(() => AgentStatusDataSchema.parse({ ...data, lease: null, lineageSpend: null })).not.toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, lineageSpend: { ...data.lineageSpend, limitMicros: null, remainingMicros: null } })).not.toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, ownerId: 'must-not-be-public' })).toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, status: 'UNKNOWN' })).toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, terminalReasonCode: 'NOT_A_CODE' })).toThrow();
    const withoutCode: Record<string, unknown> = { ...data };
    delete withoutCode.terminalReasonCode;
    expect(() => AgentStatusDataSchema.parse(withoutCode)).toThrow();
    const withoutLineageSpend: Record<string, unknown> = { ...data };
    delete withoutLineageSpend.lineageSpend;
    expect(() => AgentStatusDataSchema.parse(withoutLineageSpend)).toThrow();
    // The projection is strict: a lease or lineageSpend block that omits fields is not silently defaulted.
    expect(() => AgentStatusDataSchema.parse({ ...data, lease: { reservedMicros: 1 } })).toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, lineageSpend: { committedMicros: 1 } })).toThrow();
  });

  it('validates agent result payload including strict terminalReasonCode and lineageSpend', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const agentId = `agent_${'b'.repeat(24)}`;
    const data = {
      agentId,
      workspaceId,
      generation: 1,
      status: 'LIMIT_EXCEEDED',
      ready: true,
      outcome: 'FAILED',
      nextAction: 'RAISE_BUDGET',
      terminalReason: 'model_input_budget_exhausted: input tokens budget exhausted: requested 900, remaining 10',
      terminalReasonCode: 'GATEWAY_BUDGET_REFUSED',
      outcomeUnknown: false,
      startedAt: '2026-08-17T00:00:01.000Z',
      terminalAt: '2026-08-17T00:00:10.000Z',
      durationMs: 9_000,
      budget: { ttlSeconds: 1_800, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
      usage: { inputTokens: 10, outputTokens: 5, costMicros: 20, outputBytes: 100, eventCount: 2, toolTimeMs: 5, wallTimeMs: 50 },
      lease: null,
      lineageSpend: null,
      evidence: { effects: { intent: 0, dispatched: 0, applied: 0, rejected: 0, unknown: 0 }, reads: 1 }
    };
    expect(() => AgentResultDataSchema.parse(data)).not.toThrow();
    expect(() => AgentResultDataSchema.parse({ ...data, terminalReasonCode: null })).not.toThrow();
    expect(() => AgentResultDataSchema.parse({
      agentId, workspaceId, generation: 1, status: 'FAILED', ready: true, outcome: null, nextAction: 'NONE',
      terminalReason: null, terminalReasonCode: null, outcomeUnknown: true,
      startedAt: null, terminalAt: null, durationMs: null, budget: null, usage: null, lease: null, lineageSpend: null, evidence: null,
      compacted: true
    })).not.toThrow();
    const withoutCode: Record<string, unknown> = { ...data };
    delete withoutCode.terminalReasonCode;
    expect(() => AgentResultDataSchema.parse(withoutCode)).toThrow();
    const withoutLineageSpend: Record<string, unknown> = { ...data };
    delete withoutLineageSpend.lineageSpend;
    expect(() => AgentResultDataSchema.parse(withoutLineageSpend)).toThrow();
    expect(() => AgentResultDataSchema.parse({ ...data, terminalReasonCode: 'UNKNOWN_CODE' })).toThrow();
  });

  it('validates bounded compacted agent outcome evidence', () => {
    const workspaceId = `ws_${'a'.repeat(24)}`;
    const agentId = `agent_${'b'.repeat(24)}`;
    const data = {
      agentId,
      workspaceId,
      status: 'FAILED',
      generation: 1,
      compactedAt: '2026-08-17T01:00:00.000Z',
      expiresAt: '2026-08-17T02:00:00.000Z',
      compacted: true
    };
    expect(() => AgentStatusDataSchema.parse(data)).not.toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, ownerId: 'must-not-be-public' })).toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, terminalReasonCode: null })).toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, lineageSpend: null })).toThrow();
    expect(() => AgentStatusDataSchema.parse({ ...data, compacted: false })).toThrow();
  });

  it('validates optional maxCostMicrosPerLineage in runner agent limits', () => {
    expect(RunnerAgentLimitsSchema.parse({}).maxCostMicrosPerLineage).toBeUndefined();
    expect(RunnerAgentLimitsSchema.parse({ maxCostMicrosPerLineage: '500000' }).maxCostMicrosPerLineage).toBe(500_000);
    expect(RunnerAgentLimitsSchema.parse({ maxCostMicrosPerLineage: 0 }).maxCostMicrosPerLineage).toBe(0);
    expect(() => RunnerAgentLimitsSchema.parse({ maxCostMicrosPerLineage: '' })).toThrow();
    expect(() => RunnerAgentLimitsSchema.parse({ maxCostMicrosPerLineage: '   ' })).toThrow();
    expect(() => RunnerAgentLimitsSchema.parse({ maxCostMicrosPerLineage: -1 })).toThrow();
  });

  it('validates secret-free fixed-gateway agent configuration', () => {
    const runnerConfig = {
      serviceToken: 'runner-token-that-is-longer-than-32-characters',
      jobsRoot: '/tmp/jobs',
      stateDb: '/tmp/state.db',
      executorImage: 'executor',
      allowedGitHosts: ['github.com']
    };
    const profile = {
      id: 'default',
      displayName: 'Default profile',
      provider: 'test-provider',
      model: 'test-model',
      inputMicrosPerMillionTokens: 1,
      outputMicrosPerMillionTokens: 2,
      maxInputTokens: 100_000,
      maxOutputTokens: 10_000,
      maxCostMicros: 1_000_000,
      maxProxyOperations: ['files_read', 'files_apply_patch']
    };
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        gatewayUrl: 'http://model-gateway:3002',
        profiles: [profile]
      }
    })).not.toThrow();
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        gatewayUrl: 'https://provider.example.com',
        profiles: [profile]
      }
    })).toThrow();
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        gatewayUrl: 'http://model-gateway:3002',
        profiles: [{ ...profile, apiKey: 'must-not-enter-runner-config' }]
      }
    })).toThrow();
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        networkMode: 'bridge',
        gatewayUrl: 'http://model-gateway:3002',
        profiles: [profile]
      }
    })).toThrow();
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        gatewayUrl: 'http://model-gateway:3002'
      }
    })).toThrow();
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        gatewayUrl: 'http://model-gateway:3002',
        profiles: [profile],
        limits: { globalActive: 2, principalActive: 3, workspaceActive: 1, parentActive: 1 }
      }
    })).toThrow();
    expect(() => RunnerConfigSchema.parse({
      ...runnerConfig,
      agents: {
        image: 'cloud-harness-agent:local',
        gatewayUrl: 'http://model-gateway:3002',
        profiles: [{ ...profile, maxOutputTokens: 2_000_001 }]
      }
    })).toThrow();
  });
});
