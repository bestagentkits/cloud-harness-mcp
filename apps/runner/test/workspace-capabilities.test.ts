import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError, sanitizeAndAttributeProvenance, WorkspaceCapabilityResultSchema, type RunnerConfig } from '@cloud-harness/contracts';
import { InMemoryGitHubInstallationStore } from '../src/github-installation-store.js';
import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import type * as GitHubAppBroker from '../src/github-app-broker.js';

const docker = vi.hoisted(() => ({
  runDocker: vi.fn(async (args: string[]) => {
    if (args.includes('/opt/harness/worker-runner.sh')) {
      return { stdout: JSON.stringify({ ok: true, message: 'worker complete', data: { output: 'ok' }, truncated: false }), stderr: '', exitCode: 0, truncated: false };
    }
    if (args.includes('branch') && args.includes('--show-current')) {
      return { stdout: 'main\n', stderr: '', exitCode: 0, truncated: false };
    }
    if (args.includes('/opt/harness/git-transfer-helper.sh')) {
      return { stdout: 'push-ok', stderr: '', exitCode: 0, truncated: false };
    }
    return { stdout: '', stderr: '', exitCode: 0, truncated: false };
  }),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined)
}));

const broker = vi.hoisted(() => ({
  mintRepositoryToken: vi.fn(async () => undefined),
  mintPrincipalRepositoryToken: vi.fn(),
  mintPrincipalRepositoryScopedToken: vi.fn()
}));

vi.mock('../src/docker-engine.js', () => docker);
vi.mock('../src/github-app-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof GitHubAppBroker>()),
  mintRepositoryToken: broker.mintRepositoryToken,
  mintPrincipalRepositoryToken: broker.mintPrincipalRepositoryToken,
  mintPrincipalRepositoryScopedToken: broker.mintPrincipalRepositoryScopedToken
}));
vi.mock('../src/repository-policy.js', () => ({ validateRepositoryUrl: vi.fn(async (value: string) => new URL(value)) }));

import { WorkspaceService } from '../src/workspace-service.js';

const temporaryDirectories: string[] = [];
const openStores: StateStore[] = [];
const openMetadataStores: MetadataStore[] = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const metadata of openMetadataStores.splice(0)) {
    try { metadata.database.close(); } catch { /* ignore */ }
  }
  for (const store of openStores.splice(0)) {
    try { store.close(); } catch { /* ignore */ }
  }
  for (const path of temporaryDirectories.splice(0)) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function createFixture(options: { authMode?: RunnerConfig['authMode']; githubApp?: RunnerConfig['githubApp']; githubToken?: string; githubSecret?: string; builtinSkillsRoot?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ch-cap-test-'));
  temporaryDirectories.push(directory);
  const workspaceId = `ws_${'c'.repeat(24)}`;
  const workspacePath = join(directory, 'jobs', workspaceId);
  mkdirSync(join(workspacePath, 'repo'), { recursive: true });

  const config: RunnerConfig = {
    authMode: options.authMode ?? 'owner-bearer',
    host: '127.0.0.1',
    port: 3001,
    serviceToken: 'runner-token-that-is-longer-than-32-characters',
    jobsRoot: join(directory, 'jobs'),
    stateDb: join(directory, 'state.db'),
    executorImage: 'executor',
    allowedGitHosts: ['github.com'],
    networkProfile: 'network-none',
    wallTtlSeconds: 300,
    idleTtlSeconds: 180,
    maxOutputBytes: 262_144,
    minFreeBytes: 0,
    maxWorkspaceBytes: 1_048_576,
    reaperIntervalSeconds: 30,
    githubApp: options.githubApp,
    githubToken: options.githubToken,
    builtinSkillsRoot: options.builtinSkillsRoot
  };

  const store = new StateStore(config.stateDb);
  openStores.push(store);
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'principal_1' });
  let metadata: MetadataStore | undefined;
  if (options.githubSecret) {
    metadata = new MetadataStore(config.stateDb, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    openMetadataStores.push(metadata);
    metadata.createGlobalSecret(ownerId, 'GH_TOKEN', options.githubSecret, 0, null, 'runtime');
  }
  const installations = new InMemoryGitHubInstallationStore();
  const service = new WorkspaceService(config, store, metadata, installations);
  const now = Date.now();
  const record: WorkspaceRecord = {
    id: workspaceId,
    ownerId,
    idempotencyKey: 'idemp-1',
    repositoryUrl: 'https://github.com/test-org/test-repo.git',
    repositoryRef: 'main',
    containerName: 'cont_1',
    workspacePath,
    status: 'ACTIVE',
    networkProfile: 'network-none',
    createdAt: now,
    lastActivityAt: now,
    expiresAt: now + 180_000,
    hardExpiresAt: now + 300_000,
    gitAuthorName: 'Test Dev',
    gitAuthorEmail: 'dev@test.org',
    mutationLockedUntil: null,
    generation: 1,
    error: null
  };
  store.create(record);

  return { config, store, installations, service, record, workspaceId, ownerId };
}

describe('Workspace Capabilities and Authorization Preflight', () => {
  it('computes full write capabilities in owner-bearer mode when githubApp installation is configured', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'owner-bearer',
      githubApp: {
        appId: 123,
        installationId: 456,
        privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
        appSlug: 'test-app'
      }
    });

    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    expect(res.ok).toBe(true);
    const data = res.data as Record<string, unknown>;
    expect(data.workspaceId).toBe(workspaceId);
    expect(data.repository).toBe('test-org/test-repo');

    const capabilities = data.capabilities as { repository: Record<string, boolean>; workspace: Record<string, unknown> };
    expect(capabilities.repository.read).toBe(true);
    expect(capabilities.repository.push).toBe(true);
    expect(capabilities.repository.issuesRead).toBe(true);
    expect(capabilities.repository.issuesWrite).toBe(true);
    expect(capabilities.repository.pullRequestsRead).toBe(true);
    expect(capabilities.repository.pullRequestsWrite).toBe(true);

    const permissions = data.permissions as { contents: { read: boolean; write: boolean }; issues: { read: boolean; write: boolean }; pullRequests: { read: boolean; write: boolean } };
    expect(permissions.contents.read).toBe(true);
    expect(permissions.contents.write).toBe(true);
    expect(permissions.issues.write).toBe(true);
    expect(permissions.pullRequests.write).toBe(true);

    const operations = data.operations as Record<string, boolean>;
    expect(operations.gitFetch).toBe(true);
    expect(operations.gitPush).toBe(true);
    expect(operations.issueCreate).toBe(true);
    expect(operations.pullRequestCreate).toBe(true);
    for (const op of ['pullRequestUpdate', 'pullRequestComment', 'pullRequestReview', 'pullRequestReviewComment', 'pullRequestReviewThread', 'pullRequestReviewerManage', 'pullRequestReady', 'pullRequestMerge', 'pullRequestAutoMerge']) {
      expect(operations[op], op).toBe(true);
    }
    for (const op of ['pullRequestReviewList', 'refGet', 'refCreateIfAbsent', 'refCompareAndSwap', 'refDeleteIfMatch', 'commitStatusRead', 'commitStatusCreate', 'checkRunList', 'workflowRunRead', 'workflowDispatch', 'workflowRunRerun', 'fileRead', 'treeList', 'repositoryInfo', 'codeSearch', 'batchRead']) {
      expect(operations[op], op).toBe(true);
    }
    const githubActions = data.githubActions as { readOnly: string[]; gated: string[]; repositoryReference?: boolean };
    expect(githubActions.repositoryReference).toBe(true);
    expect(githubActions.readOnly).toContain('pr_review_threads');
    expect(githubActions.readOnly).toEqual(expect.arrayContaining(['pr_reviews', 'ref_get', 'commit_status_get', 'check_runs_list', 'workflow_runs_list', 'workflow_run_view']));
    expect(githubActions.gated).toEqual(expect.arrayContaining(['commit_status_create', 'workflow_dispatch', 'workflow_run_rerun_failed']));
    expect(githubActions.gated).toEqual(expect.arrayContaining(['pr_review', 'pr_review_comment', 'pr_review_reply', 'pr_review_thread_resolve', 'pr_review_thread_unresolve', 'pr_reviewers_request', 'pr_reviewers_remove', 'pr_ready', 'pr_convert_to_draft', 'pr_merge', 'pr_auto_merge_enable', 'pr_auto_merge_disable']));
  });

  it('computes read-only capabilities in owner-bearer mode when no githubApp installation is configured', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'owner-bearer'
    });

    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    expect(res.ok).toBe(true);
    const data = res.data as Record<string, unknown>;

    const capabilities = data.capabilities as { repository: Record<string, boolean> };
    expect(capabilities.repository.read).toBe(true);
    expect(capabilities.repository.push).toBe(false);
    expect(capabilities.repository.issuesRead).toBe(false);
    expect(capabilities.repository.issuesWrite).toBe(false);
    expect(capabilities.repository.pullRequestsRead).toBe(false);
    expect(capabilities.repository.pullRequestsWrite).toBe(false);

    const operations = data.operations as Record<string, boolean>;
    expect(operations.gitPush).toBe(false);
    expect(operations.issueCreate).toBe(false);
    expect(operations.pullRequestCreate).toBe(false);
    expect(operations.pullRequestReview).toBe(false);
    expect(operations.pullRequestMerge).toBe(false);
    for (const op of ['refCreateIfAbsent', 'refCompareAndSwap', 'refDeleteIfMatch', 'commitStatusCreate', 'commitStatusRead', 'workflowDispatch', 'workflowRunRerun', 'workflowRunRead', 'checkRunList']) {
      expect(operations[op], op).toBe(false);
    }
  });

  it('enforces structured error when git_push is attempted without write authorization', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'owner-bearer'
    });

    try {
      await service.execute('principal_1', 'git_push', { workspaceId });
      expect.unreachable('git_push should have thrown');
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(HarnessError);
      const harnessErr = err as HarnessError;
      expect(harnessErr.code).toBe('REPOSITORY_OPERATION_NOT_AUTHORIZED');
      expect(harnessErr.operation).toBe('git_push');
      expect(harnessErr.repository).toBe('test-org/test-repo');
      expect(harnessErr.requiredCapability).toBe('repository.push');
    }
  });

  it('does not claim contents read when the installation lacks the Contents permission', async () => {
    const { service, installations, workspaceId, ownerId } = createFixture({
      authMode: 'cloudflare-access',
      githubApp: { appId: 100, privateKey: 'key', appSlug: 'test-app' }
    });
    installations.replaceVerified(ownerId, {
      appId: 100, installationId: 'inst_1', accountId: 'acc_1', accountLogin: 'test-org', status: 'active',
      issues: 'write', pullRequests: 'write', contents: 'none', repositories: []
    }, Date.now());

    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const data = res.data as { capabilities: { repository: Record<string, boolean> }; permissions: { contents: { read: boolean; write: boolean } }; operations: Record<string, boolean>; repositoryAccessReason?: string };
    expect(data.capabilities.repository.read).toBe(false);
    expect(data.capabilities.repository.push).toBe(false);
    expect(data.permissions.contents).toEqual({ read: false, write: false });
    expect(data.operations.gitFetch).toBe(false);
    expect(data.repositoryAccessReason).toBe('GitHub App installation lacks the Contents permission; an owner must approve it');
    expect(() => WorkspaceCapabilityResultSchema.parse(data)).not.toThrow();
  });

  it('computes permissions accurately in cloudflare-access mode based on repository grants', async () => {
    const { service, installations, workspaceId, ownerId } = createFixture({
      authMode: 'cloudflare-access',
      githubApp: {
        appId: 100,
        privateKey: 'key',
        appSlug: 'test-app'
      }
    });

    // 1. Initial state: no grant
    const resNoGrant = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const dataNoGrant = resNoGrant.data as { capabilities: { repository: Record<string, boolean> } };
    expect(dataNoGrant.capabilities.repository.push).toBe(false);
    expect(dataNoGrant.capabilities.repository.issuesWrite).toBe(false);

    // 2. Add verified read-only grant
    installations.replaceVerified(ownerId, {
      appId: 100,
      installationId: 'inst_1',
      accountId: 'acc_1',
      accountLogin: 'test-org',
      status: 'active',
      issues: 'read',
      pullRequests: 'read',
      repositories: [
        { owner: 'test-org', repository: 'test-repo', contents: 'read' }
      ]
    }, Date.now());

    const resReadGrant = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const dataReadGrant = resReadGrant.data as { capabilities: { repository: Record<string, boolean> } };
    expect(dataReadGrant.capabilities.repository.read).toBe(true);
    expect(dataReadGrant.capabilities.repository.push).toBe(false);
    expect(dataReadGrant.capabilities.repository.issuesRead).toBe(true);
    expect(dataReadGrant.capabilities.repository.issuesWrite).toBe(false);

    // 3. Update to write grant
    installations.replaceVerified(ownerId, {
      appId: 100,
      installationId: 'inst_1',
      accountId: 'acc_1',
      accountLogin: 'test-org',
      status: 'active',
      issues: 'write',
      pullRequests: 'write',
      repositories: [
        { owner: 'test-org', repository: 'test-repo', contents: 'write' }
      ]
    }, Date.now());

    const resWriteGrant = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const dataWriteGrant = resWriteGrant.data as { capabilities: { repository: Record<string, boolean> } };
    expect(dataWriteGrant.capabilities.repository.read).toBe(true);
    expect(dataWriteGrant.capabilities.repository.push).toBe(true);
    expect(dataWriteGrant.capabilities.repository.issuesRead).toBe(true);
    expect(dataWriteGrant.capabilities.repository.issuesWrite).toBe(true);
    expect(dataWriteGrant.capabilities.repository.pullRequestsRead).toBe(true);
    expect(dataWriteGrant.capabilities.repository.pullRequestsWrite).toBe(true);
  });

  it('reports issue and pull-request access from the granted installation level', async () => {
    const scoped = createFixture({
      authMode: 'cloudflare-access',
      githubApp: { appId: 100, installationId: 999, privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----', appSlug: 'test-app' }
    });
    scoped.installations.replaceVerified(scoped.ownerId, {
      appId: 100, installationId: 'inst_levels', accountId: 'acc_1', accountLogin: 'test-org', status: 'active',
      issues: 'none', pullRequests: 'read',
      repositories: [{ owner: 'test-org', repository: 'test-repo', contents: 'write' }]
    }, Date.now());

    const scopedRes = await scoped.service.execute('principal_1', 'workspace_capabilities', { workspaceId: scoped.workspaceId });
    const scopedCaps = (scopedRes.data as { capabilities: { repository: Record<string, boolean> } }).capabilities.repository;
    expect(scopedCaps.push).toBe(true);
    expect(scopedCaps.issuesRead).toBe(false);
    expect(scopedCaps.issuesWrite).toBe(false);
    expect(scopedCaps.pullRequestsRead).toBe(true);
    expect(scopedCaps.pullRequestsWrite).toBe(false);

    const bound = createFixture({
      authMode: 'owner-bearer',
      githubApp: { appId: 100, installationId: 777, privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----', appSlug: 'test-app' }
    });
    bound.installations.replaceVerified(bound.ownerId, {
      appId: 100, installationId: '777', accountId: 'acc_1', accountLogin: 'test-org', status: 'active',
      issues: 'read', pullRequests: 'none',
      repositories: [{ owner: 'test-org', repository: 'test-repo', contents: 'write' }]
    }, Date.now());

    const boundRes = await bound.service.execute('principal_1', 'workspace_capabilities', { workspaceId: bound.workspaceId });
    const boundCaps = (boundRes.data as { capabilities: { repository: Record<string, boolean> } }).capabilities.repository;
    expect(boundCaps.push).toBe(true);
    expect(boundCaps.issuesRead).toBe(true);
    expect(boundCaps.issuesWrite).toBe(false);
    expect(boundCaps.pullRequestsRead).toBe(false);
    expect(boundCaps.pullRequestsWrite).toBe(false);
  });

  it('advertises the credential-backed write path when the App grant denies an independent permission', async () => {
    const scoped = createFixture({
      authMode: 'cloudflare-access',
      githubApp: { appId: 100, installationId: 999, privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----', appSlug: 'test-app' },
      githubSecret: `ghp_${'d'.repeat(36)}`
    });
    // Contents are writable, so the App path alone would suppress the fallback while
    // the principal's own credential can still perform issue and pull-request writes.
    scoped.installations.replaceVerified(scoped.ownerId, {
      appId: 100, installationId: 'inst_fallback', accountId: 'acc_1', accountLogin: 'test-org', status: 'active',
      issues: 'none', pullRequests: 'none',
      repositories: [{ owner: 'test-org', repository: 'test-repo', contents: 'write' }]
    }, Date.now());

    const res = await scoped.service.execute('principal_1', 'workspace_capabilities', { workspaceId: scoped.workspaceId });
    const caps = (res.data as { capabilities: { repository: Record<string, boolean> } }).capabilities.repository;
    expect(caps.push).toBe(true);
    expect(caps.issuesWrite).toBe(true);
    expect(caps.pullRequestsWrite).toBe(true);
  });

  it('enriches workspace_status and workspace_context with capabilities', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'owner-bearer',
      githubApp: {
        appId: 123,
        installationId: 456,
        privateKey: 'key',
        appSlug: 'slug'
      }
    });

    const statusRes = await service.execute('principal_1', 'workspace_status', { workspaceId });
    expect(statusRes.ok).toBe(true);
    const statusData = statusRes.data as Record<string, unknown>;
    expect(statusData.capabilities).toBeDefined();
    expect((statusData.capabilities as { repository: Record<string, boolean> }).repository.push).toBe(true);
    expect(statusData.permissions).toBeDefined();
    expect(statusData.operations).toBeDefined();

    const contextRes = await service.execute('principal_1', 'workspace_context', { workspaceId });
    expect(contextRes.ok).toBe(true);
    const contextData = contextRes.data as Record<string, unknown>;
    expect(contextData.capabilities).toBeDefined();
    expect((contextData.capabilities as { repository: Record<string, boolean> }).repository.push).toBe(true);
  });

  it('reports GitHub write capabilities in owner-bearer mode from an operator-supplied fallback credential', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'owner-bearer',
      githubToken: `ghp_${'f'.repeat(36)}`
    });

    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const data = res.data as { capabilities: { repository: Record<string, boolean> }; operations: Record<string, boolean> };
    expect(data.capabilities.repository.push).toBe(true);
    expect(data.capabilities.repository.issuesWrite).toBe(true);
    expect(data.capabilities.repository.pullRequestsWrite).toBe(true);
    expect(data.operations.gitPush).toBe(true);
    expect(data.operations.issueCreate).toBe(true);
  });

  it('refuses the operator-wide fallback credential in cloudflare-access mode so it cannot stand in for a grant', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'cloudflare-access',
      githubApp: {
        appId: 100,
        privateKey: 'key',
        appSlug: 'test-app'
      },
      githubToken: `ghp_${'f'.repeat(36)}`
    });

    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const data = res.data as { capabilities: { repository: Record<string, boolean> } };
    expect(data.capabilities.repository.push).toBe(false);
    expect(data.capabilities.repository.issuesWrite).toBe(false);

    const token = await (service as unknown as {
      repositoryToken: (ownerId: string, url: URL, permission: 'read' | 'write') => Promise<string | undefined>;
    }).repositoryToken('principal_1', new URL('https://github.com/test-org/test-repo.git'), 'write');
    expect(token).toBeUndefined();
  });

  it('refuses the operator-wide fallback credential in oidc mode, which serves several principals', async () => {
    const { service, workspaceId } = createFixture({
      authMode: 'oidc',
      githubApp: { appId: 100, privateKey: 'key', appSlug: 'test-app' },
      githubToken: `ghp_${'f'.repeat(36)}`
    });

    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const data = res.data as { capabilities: { repository: Record<string, boolean> } };
    expect(data.capabilities.repository.push).toBe(false);
    expect(data.capabilities.repository.issuesWrite).toBe(false);

    const token = await (service as unknown as {
      repositoryToken: (ownerId: string, url: URL, permission: 'read' | 'write') => Promise<string | undefined>;
    }).repositoryToken('principal_1', new URL('https://github.com/test-org/test-repo.git'), 'write');
    expect(token).toBeUndefined();
  });

  it.each([
    ['owner-bearer', false],
    ['cloudflare-access', true],
    ['oidc', false]
  ] as const)('advertises privileged execution in %s mode only when the operator Dashboard can approve it', async (authMode, privileged) => {
    const { service, workspaceId } = createFixture({ authMode });
    const res = await service.execute('principal_1', 'workspace_capabilities', { workspaceId });
    const data = res.data as { capabilities: { workspace: { privileged: boolean } } };
    expect(data.capabilities.workspace.privileged).toBe(privileged);
  });

  it('refuses a privileged command in oidc mode, which has no Dashboard approver', async () => {
    const { service, workspaceId } = createFixture({ authMode: 'oidc' });
    await expect(service.execute('principal_1', 'exec_run', { workspaceId, command: 'id', privileged: true }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: expect.stringContaining('disabled in oidc mode') });
  });

  it('resolves the fallback credential for Git read and write operations when no App token is minted', async () => {
    const fallbackToken = `ghp_${'f'.repeat(36)}`;
    const { service } = createFixture({
      authMode: 'owner-bearer',
      githubToken: fallbackToken
    });
    const call = (service as unknown as {
      repositoryToken: (ownerId: string, url: URL, permission: 'read' | 'write') => Promise<{ token: string; source: string } | undefined>;
    });
    const repositoryUrl = new URL('https://github.com/test-org/test-repo.git');
    const read = await call.repositoryToken('principal_1', repositoryUrl, 'read');
    const write = await call.repositoryToken('principal_1', repositoryUrl, 'write');
    expect(read?.token).toBe(fallbackToken);
    expect(read?.source).toBe('runner-environment');
    expect(write?.token).toBe(fallbackToken);
    expect(write?.source).toBe('runner-environment');
  });

  it('reads owner skills from the workspace toolkit projection instead of a host-global executor path', async () => {
    const { service, workspaceId, record } = createFixture();
    const decoyRoot = mkdtempSync(join(tmpdir(), 'ch-decoy-owner-'));
    temporaryDirectories.push(decoyRoot);
    process.env.CH_OWNER_SKILLS_ROOT = decoyRoot;
    try {
      const projectionSkillDir = join(record.workspacePath, 'toolkit-projection', 'owner-skills', 'deploy');
      mkdirSync(projectionSkillDir, { recursive: true });
      writeFileSync(join(projectionSkillDir, 'SKILL.md'), '# Owner deploy');
      const decoySkillDir = join(decoyRoot, 'decoy-tool');
      mkdirSync(decoySkillDir, { recursive: true });
      writeFileSync(join(decoySkillDir, 'SKILL.md'), '# Decoy tool');

      const runWorkerSpy = vi.spyOn(
        service as unknown as { runWorker: (...args: unknown[]) => Promise<unknown> },
        'runWorker'
      );
      runWorkerSpy.mockResolvedValue({
        ok: true,
        message: 'Workspace context',
        data: { manifest: { contractVersion: 1, returnedBytes: 0, scannedFiles: 0, scannedSourceBytes: 0, truncated: false, truncationReasons: [], items: [], warnings: [] } },
        truncated: false
      });

      const res = await service.execute('principal_1', 'workspace_context', { workspaceId, include: ['skills'] });
      expect(res.ok).toBe(true);
      const manifest = (res.data as Record<string, unknown>).manifest as Record<string, unknown>;
      const items = (manifest.items ?? []) as Array<Record<string, any>>;

      const owner = items.find((it) => it.id === 'ctx_skill_deploy');
      expect(owner).toBeDefined();
      expect(owner?.provenance.source).toBe('owner');
      expect(owner?.provenance.trust).toBe('owner-controlled');
      expect(owner?.provenance.mutableBy).toBe('owner');
      expect(owner?.path).toBe(join(projectionSkillDir, 'SKILL.md'));

      // The host-global override can never stand in for the workspace-scoped trusted partition.
      expect(items.find((it) => it.id === 'ctx_skill_decoy-tool')).toBeUndefined();
    } finally {
      delete process.env.CH_OWNER_SKILLS_ROOT;
    }
  });

  it('reads built-in skills from the operator-declared Runner catalog it mounts, not the executor override', async () => {
    const catalogRoot = mkdtempSync(join(tmpdir(), 'ch-builtin-catalog-'));
    const executorOverrideRoot = mkdtempSync(join(tmpdir(), 'ch-builtin-override-'));
    temporaryDirectories.push(catalogRoot, executorOverrideRoot);
    const { service, workspaceId } = createFixture({ builtinSkillsRoot: catalogRoot });
    process.env.CH_BUILTIN_SKILLS_ROOT = executorOverrideRoot;
    try {
      const catalogSkillDir = join(catalogRoot, 'deploy');
      mkdirSync(catalogSkillDir, { recursive: true });
      writeFileSync(join(catalogSkillDir, 'SKILL.md'), '# Built-in deploy');
      const overrideSkillDir = join(executorOverrideRoot, 'override-tool');
      mkdirSync(overrideSkillDir, { recursive: true });
      writeFileSync(join(overrideSkillDir, 'SKILL.md'), '# Override tool');

      const runWorkerSpy = vi.spyOn(
        service as unknown as { runWorker: (...args: unknown[]) => Promise<unknown> },
        'runWorker'
      );
      runWorkerSpy.mockResolvedValue({
        ok: true,
        message: 'Workspace context',
        data: { manifest: { contractVersion: 1, returnedBytes: 0, scannedFiles: 0, scannedSourceBytes: 0, truncated: false, truncationReasons: [], items: [], warnings: [] } },
        truncated: false
      });

      const res = await service.execute('principal_1', 'workspace_context', { workspaceId, include: ['skills'] });
      expect(res.ok).toBe(true);
      const manifest = (res.data as Record<string, unknown>).manifest as Record<string, unknown>;
      const items = (manifest.items ?? []) as Array<Record<string, any>>;

      const builtin = items.find((it) => it.id === 'ctx_skill_deploy');
      expect(builtin).toBeDefined();
      expect(builtin?.provenance.source).toBe('built-in');
      expect(builtin?.provenance.trust).toBe('trusted-control-plane');
      expect(builtin?.provenance.mutableBy).toBe('release');
      expect(builtin?.path).toBe(join(catalogSkillDir, 'SKILL.md'));

      // The in-executor override is not a Runner host path; it can never stand in for the catalog.
      expect(items.find((it) => it.id === 'ctx_skill_override-tool')).toBeUndefined();
    } finally {
      delete process.env.CH_BUILTIN_SKILLS_ROOT;
    }
  });

  it('never promotes an in-executor built-in override to the host built-in partition', async () => {
    const overrideRoot = mkdtempSync(join(tmpdir(), 'ch-builtin-only-'));
    temporaryDirectories.push(overrideRoot);
    const { service, workspaceId } = createFixture();
    process.env.CH_BUILTIN_SKILLS_ROOT = overrideRoot;
    try {
      const overrideSkillDir = join(overrideRoot, 'override-tool');
      mkdirSync(overrideSkillDir, { recursive: true });
      writeFileSync(join(overrideSkillDir, 'SKILL.md'), '# Override tool');

      const runWorkerSpy = vi.spyOn(
        service as unknown as { runWorker: (...args: unknown[]) => Promise<unknown> },
        'runWorker'
      );
      runWorkerSpy.mockResolvedValue({
        ok: true,
        message: 'Workspace context',
        data: { manifest: { contractVersion: 1, returnedBytes: 0, scannedFiles: 0, scannedSourceBytes: 0, truncated: false, truncationReasons: [], items: [], warnings: [] } },
        truncated: false
      });

      const res = await service.execute('principal_1', 'workspace_context', { workspaceId, include: ['skills'] });
      expect(res.ok).toBe(true);
      const manifest = (res.data as Record<string, unknown>).manifest as Record<string, unknown>;
      const items = (manifest.items ?? []) as Array<Record<string, any>>;

      // Only `BUILTIN_SKILLS_ROOT` (the operator-declared Runner catalog) carries the built-in tier.
      expect(items.find((it) => it.id === 'ctx_skill_override-tool')).toBeUndefined();
    } finally {
      delete process.env.CH_BUILTIN_SKILLS_ROOT;
    }
  });

  it('refuses over-budget trusted skill insertions and replacements without breaching maxBytes', async () => {
    const { service, workspaceId, record } = createFixture();
    const ownerRoot = join(record.workspacePath, 'toolkit-projection', 'owner-skills');
    const ownerSkillDir = join(ownerRoot, 'deploy');
    mkdirSync(ownerSkillDir, { recursive: true });
    writeFileSync(join(ownerSkillDir, 'SKILL.md'), '# Owner deploy');

    const itemBytes = (raw: Record<string, unknown>, context: Parameters<typeof sanitizeAndAttributeProvenance>[1]) =>
      Buffer.byteLength(JSON.stringify(sanitizeAndAttributeProvenance(raw, context)));
    const repositoryContext = { partitionSource: 'repository' as const, repositoryRoot: record.workspacePath };
    const ownerContext = { partitionSource: 'owner' as const, trustedRoot: ownerRoot };
    const ownerSkill = () => ({
      id: 'ctx_skill_deploy', kind: 'skill-summary', format: 'skill-md',
      path: join(ownerSkillDir, 'SKILL.md'), clients: ['all'],
      contentSha256: 'a'.repeat(64), excerpt: 'Skill "deploy" (owner)'
    });
    const repositorySkill = (): Record<string, unknown> => ({
      id: 'ctx_skill_deploy', kind: 'skill-summary', format: 'skill-md',
      path: '.agents/skills/deploy/SKILL.md', clients: ['all'],
      contentSha256: 'b'.repeat(64), excerpt: 'Skill "deploy" (selected: repository)'
    });
    const filler = (excerptLength: number): Record<string, unknown> => ({
      id: 'ctx_filler', kind: 'instruction', format: 'plain', path: 'CLAUDE.md',
      contentSha256: 'c'.repeat(64), excerpt: 'x'.repeat(excerptLength)
    });
    // Largest filler excerpt whose sanitized item still fits a 4096-byte budget alongside `reserved`.
    const fillTo = (reserved: number) => {
      let best = 0;
      for (let length = 0; length <= 4200; length += 1) {
        if (itemBytes(filler(length), repositoryContext) <= 4096 - reserved) best = length; else break;
      }
      return best;
    };

    const runScan = async (items: Array<Record<string, unknown>>) => {
      const spy = vi.spyOn(service as unknown as { runWorker: (...args: unknown[]) => Promise<unknown> }, 'runWorker');
      spy.mockResolvedValue({
        ok: true,
        message: 'Workspace context',
        data: { manifest: { contractVersion: 1, returnedBytes: 0, scannedFiles: 0, scannedSourceBytes: 0, truncated: false, truncationReasons: [], items, warnings: [] } },
        truncated: false
      });
      const res = await service.execute('principal_1', 'workspace_context', { workspaceId, include: ['skills'], maxBytes: 4096 });
      spy.mockRestore();
      expect(res.ok).toBe(true);
      return (res.data as Record<string, unknown>).manifest as {
        items: Array<{ id?: string; provenance: { source: string } }>;
        truncated: boolean;
        truncationReasons: string[];
        returnedBytes: number;
      };
    };

    const ownerSkillBytes = itemBytes(ownerSkill(), ownerContext);
    const repositorySkillBytes = itemBytes(repositorySkill(), repositoryContext);

    // Insertion: the trusted owner skill cannot fit once the repository filler consumes the budget.
    const insertionFiller = filler(fillTo(1));
    expect(itemBytes(insertionFiller, repositoryContext) + ownerSkillBytes).toBeGreaterThan(4096);
    const insertion = await runScan([insertionFiller]);
    expect(insertion.items.find((it) => it.id === 'ctx_skill_deploy')).toBeUndefined();
    expect(insertion.truncated).toBe(true);
    expect(insertion.truncationReasons).toContain('byte-budget');
    expect(insertion.returnedBytes).toBeLessThanOrEqual(4096);

    // Replacement: the repository skill is admitted, but the higher-precedence owner replacement is not.
    const replacementFiller = filler(fillTo(repositorySkillBytes));
    expect(itemBytes(replacementFiller, repositoryContext) + repositorySkillBytes).toBeLessThanOrEqual(4096);
    expect(itemBytes(replacementFiller, repositoryContext) + ownerSkillBytes).toBeGreaterThan(4096);
    const replacement = await runScan([replacementFiller, repositorySkill()]);
    const retained = replacement.items.find((it) => it.id === 'ctx_skill_deploy');
    expect(retained?.provenance.source).toBe('repository');
    expect(replacement.truncated).toBe(true);
    expect(replacement.truncationReasons).toContain('byte-budget');
    expect(replacement.returnedBytes).toBeLessThanOrEqual(4096);
  });
});
