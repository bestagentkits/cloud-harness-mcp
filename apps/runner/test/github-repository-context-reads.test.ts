import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError, type RunnerConfig } from '@cloud-harness/contracts';
import { InMemoryGitHubInstallationStore } from '../src/github-installation-store.js';
import { MetadataStore } from '../src/metadata-store.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

type HelperOutcome = { stdout: string; stderr: string; exitCode: number; truncated: boolean };

const docker = vi.hoisted(() => ({
  ghQueue: [] as Array<HelperOutcome | Error>,
  runDocker: vi.fn<(args: string[], options?: { maxBytes?: number; signal?: AbortSignal }) => Promise<HelperOutcome>>(async (args) => {
    if (args.includes('/opt/harness/gh-helper.sh')) {
      const next = docker.ghQueue.shift();
      if (next instanceof Error) throw next;
      return next ?? { stdout: '{"number":7,"title":"t"}', stderr: '', exitCode: 0, truncated: false };
    }
    return { stdout: '', stderr: '', exitCode: 0, truncated: false };
  }),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined)
}));

// The GitHub App itself is faked at its SDK, so the broker's real grant and installation checks run.
const appAuth = vi.hoisted(() => ({
  installation: vi.fn<(request: { repositoryNames: string[] }) => Promise<{ token: string; permissions: Record<string, string> }>>(async () => ({
    token: 'installation-read-token',
    permissions: { contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', actions: 'read' }
  })),
  createAppAuth: vi.fn()
}));
appAuth.createAppAuth.mockImplementation(() => appAuth.installation);

vi.mock('@octokit/auth-app', () => ({ createAppAuth: appAuth.createAppAuth }));
vi.mock('../src/docker-engine.js', () => docker);
// DNS is faked so the suite stays offline; the policy test below proves the resolved URL reaches it.
const repositoryPolicy = vi.hoisted(() => ({ validateRepositoryUrl: vi.fn<(value: string, allowedHosts: string[]) => Promise<URL>>(async (value) => new URL(value)) }));
vi.mock('../src/repository-policy.js', () => repositoryPolicy);

import { WorkspaceService } from '../src/workspace-service.js';

const OWNER = 'bestagentkits';
const REPOSITORY = 'cloud-harness-mcp';
const directories: string[] = [];
const stores: StateStore[] = [];
const metadataStores: MetadataStore[] = [];

afterEach(() => {
  docker.ghQueue = [];
  vi.clearAllMocks();
  appAuth.createAppAuth.mockImplementation(() => appAuth.installation);
  for (const store of stores.splice(0)) store.close();
  for (const metadata of metadataStores.splice(0)) metadata.database.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const helperCalls = () => docker.runDocker.mock.calls.filter(([args]) => args.includes('/opt/harness/gh-helper.sh'));
const helperArgs = (call: unknown[]) => {
  const args = call[0] as string[];
  return args.slice(args.indexOf('executor') + 1);
};
const ok = (stdout: string): HelperOutcome => ({ stdout, stderr: '', exitCode: 0, truncated: false });
const output = (result: { data?: unknown }) => JSON.parse((result.data as { output: string }).output);

function fixture(options: { maxOutputBytes?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-repo-context-'));
  directories.push(directory);
  const config = {
    authMode: 'cloudflare-access',
    host: '127.0.0.1', port: 3001, serviceToken: 'runner-token-that-is-longer-than-32-characters',
    jobsRoot: join(directory, 'jobs'), stateDb: join(directory, 'state.db'), executorImage: 'executor',
    allowedGitHosts: ['github.com'], networkProfile: 'network-none', wallTtlSeconds: 300, idleTtlSeconds: 180,
    maxOutputBytes: options.maxOutputBytes ?? 262_144, minFreeBytes: 0, maxWorkspaceBytes: 1_048_576, reaperIntervalSeconds: 30,
    githubApp: { appId: 123, privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----', appSlug: 'cloud-harness-test' }
  } as RunnerConfig;
  mkdirSync(config.jobsRoot, { recursive: true });
  const store = new StateStore(config.stateDb);
  stores.push(store);
  const metadata = new MetadataStore(config.stateDb);
  metadataStores.push(metadata);
  const installations = new InMemoryGitHubInstallationStore();
  const principal = (subject: string) => {
    const selector = { kind: 'external' as const, issuer: 'https://access.example.com', subject };
    return { selector, id: store.resolveExternalPrincipal(selector) };
  };
  const installationIds = new Map<string, number>();
  const grant = (principalId: string, repositories: Array<{ owner: string; repository: string }>, checkedAt = 1_000) => {
    // One installation binds to one principal, so each principal gets its own.
    if (!installationIds.has(principalId)) installationIds.set(principalId, 888 + installationIds.size);
    installations.replaceVerified(principalId, {
      appId: 123, installationId: installationIds.get(principalId)!, accountId: 789, accountLogin: OWNER, status: 'active',
      repositories: repositories.map((entry) => ({ ...entry, contents: 'read' as const }))
    }, checkedAt);
  };
  const service = new WorkspaceService(config, store, metadata, installations);
  return { config, store, service, principal, grant };
}

function workspaceRecord(ownerId: string, jobsRoot: string, overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  const now = Date.now();
  const id = `ws_${'d'.repeat(24)}`;
  return {
    id, ownerId, idempotencyKey: 'repo-context', repositoryUrl: `https://github.com/${OWNER}/${REPOSITORY}.git`, repositoryRef: null,
    containerName: 'executor-container', workspacePath: join(jobsRoot, id), status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now, lastActivityAt: now, expiresAt: now + 60_000, generation: 1, error: null,
    ...overrides
  };
}

describe('github_read with a repository reference', () => {
  it('reads a granted repository with no workspace record and only a gh helper container', async () => {
    const { store, service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);

    const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_view', issueNumber: 7 });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      output: '{"number":7,"title":"t"}',
      repositoryContext: { provider: 'github', fullName: `${OWNER}/${REPOSITORY}`, repositoryUrl: `https://github.com/${OWNER}/${REPOSITORY}.git` }
    });
    expect(store.list(alice.id)).toHaveLength(0);
    // Every Docker call is the ephemeral gh helper: no clone, executor, or workspace-labelled container.
    expect(docker.runDocker.mock.calls).toHaveLength(1);
    const [args] = docker.runDocker.mock.calls[0]!;
    expect(args).toEqual(expect.arrayContaining(['cloud-harness.role=gh-helper', 'cloud-harness.ephemeral=true', `GH_REPO=${OWNER}/${REPOSITORY}`]));
    expect(args.some((arg) => arg.startsWith('cloud-harness.workspace='))).toBe(false);
    expect(helperArgs(docker.runDocker.mock.calls[0]!)).toEqual(['issue_view', '7']);
    expect(appAuth.installation).toHaveBeenCalledWith(expect.objectContaining({ repositoryNames: [REPOSITORY] }));
    // The token reaches the helper on stdin only and never appears in the result.
    expect(JSON.stringify(result)).not.toContain('installation-read-token');
  });

  it('accepts the https URL form and serves CI reads with the action scope', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const sha = 'a'.repeat(40);

    const result = await service.execute(alice.selector, 'github_read', {
      repository: `https://github.com/${OWNER}/${REPOSITORY}.git`, action: 'check_runs_list', sha
    });

    expect(result.ok).toBe(true);
    expect(helperArgs(helperCalls()[0]!)).toEqual(['check_runs_list', sha, '100', '']);
    expect(appAuth.installation).toHaveBeenCalledWith(expect.objectContaining({ permissions: expect.objectContaining({ checks: 'read' }) }));
  });

  it('names its repository explicitly and never falls back to the single active workspace', async () => {
    const { store, config, service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }, { owner: OWNER, repository: 'other' }]);
    store.create(workspaceRecord(alice.id, config.jobsRoot));

    const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/other`, action: 'pr_list' });

    expect(result.ok).toBe(true);
    expect(helperCalls()[0]![0]).toContain(`GH_REPO=${OWNER}/other`);
    expect(helperCalls()[0]![0].some((arg) => arg.startsWith('cloud-harness.workspace='))).toBe(false);
  });

  it('refuses another principal\'s repository before any helper runs', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    const mallory = principal('mallory');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);

    await expect(service.execute(mallory.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' }))
      .rejects.toMatchObject({ code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED' });
    expect(helperCalls()).toHaveLength(0);
    expect(appAuth.installation).not.toHaveBeenCalled();
  });

  it('re-checks the grant on every call, so a revoked grant refuses the next read', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const input = { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' };

    expect((await service.execute(alice.selector, 'github_read', input)).ok).toBe(true);
    grant(alice.id, [], 2_000);

    await expect(service.execute(alice.selector, 'github_read', input)).rejects.toMatchObject({ code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED' });
    expect(helperCalls()).toHaveLength(1);
  });

  it('refuses path traversal in the reference and in file paths at the contract', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);

    for (const repository of [`${OWNER}/..`, `${OWNER}/${REPOSITORY}/../x`, 'https://evil.example/a/b', `${OWNER}`, `https://github.com/${OWNER}/${REPOSITORY}?x=1`]) {
      await expect(service.execute(alice.selector, 'github_read', { repository, action: 'issue_list' }))
        .rejects.toMatchObject({ name: 'ZodError', message: expect.stringContaining('repository must be \\"owner/name\\" or https://github.com/owner/name') });
    }
    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'file_read', path: '../secrets', sha: 'main' }))
      .rejects.toMatchObject({ name: 'ZodError', message: expect.stringContaining('path must stay workspace-relative') });
    expect(repositoryPolicy.validateRepositoryUrl).not.toHaveBeenCalled();
    expect(helperCalls()).toHaveLength(0);
  });

  it('applies the workspace_open host and address policy to the resolved URL and propagates its refusal', async () => {
    const { config, service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    repositoryPolicy.validateRepositoryUrl.mockRejectedValueOnce(new HarnessError('FORBIDDEN', 'repository host resolves to a forbidden network', 403));

    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN', message: 'repository host resolves to a forbidden network' });
    expect(repositoryPolicy.validateRepositoryUrl).toHaveBeenCalledWith(`https://github.com/${OWNER}/${REPOSITORY}.git`, config.allowedGitHosts);
    expect(appAuth.installation).not.toHaveBeenCalled();
    expect(helperCalls()).toHaveLength(0);
  });

  it('refuses a reference combined with a workspace selector', async () => {
    const { service, principal } = fixture();
    const alice = principal('alice');
    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, workspaceId: `ws_${'d'.repeat(24)}`, action: 'issue_list' }))
      .rejects.toThrow(/workspaceId cannot be combined/);
    expect(helperCalls()).toHaveLength(0);
  });

  it('pins file pages to the blob and binds cursors to the principal and repository', async () => {
    const { service, principal, grant } = fixture({ maxOutputBytes: 4_096 });
    const alice = principal('alice');
    const bob = principal('bob');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    grant(bob.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const commit = 'c'.repeat(40);
    const file = (blob: string) => ok(JSON.stringify({
      exists: true, commitSha: commit, type: 'file', sha: blob, size: 12_000, encoding: 'base64', content: Buffer.from('x'.repeat(12_000)).toString('base64')
    }));
    const input = { repository: `${OWNER}/${REPOSITORY}`, action: 'file_read', path: 'src/big.ts', sha: 'main' };

    docker.ghQueue = [file('1'.repeat(40))];
    const first = output(await service.execute(alice.selector, 'github_read', input));
    expect(first).toMatchObject({ commitSha: commit, sha: '1'.repeat(40), nextCursor: expect.any(String) });

    // The same blob continues; the branch moving to new content is refused instead of mixing pages.
    docker.ghQueue = [file('1'.repeat(40))];
    expect(output(await service.execute(alice.selector, 'github_read', { ...input, cursor: first.nextCursor }))).toMatchObject({ sha: '1'.repeat(40) });
    docker.ghQueue = [file('2'.repeat(40))];
    await expect(service.execute(alice.selector, 'github_read', { ...input, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'STALE_HEAD' });

    // Another principal cannot continue Alice's cursor, even for a repository it may read itself.
    docker.ghQueue = [file('1'.repeat(40))];
    await expect(service.execute(bob.selector, 'github_read', { ...input, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('pins pull request diff pages to the head and base SHAs', async () => {
    const { service, principal, grant } = fixture({ maxOutputBytes: 2_048 });
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const diff = (head: string, count: number) => ok(JSON.stringify({
      baseSha: 'b'.repeat(40), headSha: head, changedFiles: count, baseShaAfter: 'b'.repeat(40), headShaAfter: head,
      files: Array.from({ length: count }, (_, index) => ({ filename: `f${index}`, status: 'added', additions: 1, deletions: 0, changes: 1, patch: `@@ ${'y'.repeat(300)}` }))
    }));
    const input = { repository: `${OWNER}/${REPOSITORY}`, action: 'pr_diff', prNumber: 3 };

    docker.ghQueue = [diff('a'.repeat(40), 20)];
    const first = output(await service.execute(alice.selector, 'github_read', input));
    expect(first).toMatchObject({ headSha: 'a'.repeat(40), nextCursor: expect.any(String) });

    docker.ghQueue = [diff('e'.repeat(40), 20)];
    await expect(service.execute(alice.selector, 'github_read', { ...input, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'STALE_HEAD' });
  });

  it('refuses a workspace cursor in repository context', async () => {
    const { store, config, service, principal, grant } = fixture({ maxOutputBytes: 4_096 });
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const record = workspaceRecord(alice.id, config.jobsRoot);
    mkdirSync(join(record.workspacePath, 'repo'), { recursive: true });
    store.create(record);
    const file = ok(JSON.stringify({
      exists: true, commitSha: 'c'.repeat(40), type: 'file', sha: '1'.repeat(40), size: 12_000, encoding: 'base64', content: Buffer.from('x'.repeat(12_000)).toString('base64')
    }));
    const read = { action: 'file_read', path: 'src/big.ts', sha: 'main' };

    docker.ghQueue = [file];
    const workspacePage = output(await service.execute(alice.selector, 'github_read', { ...read, workspaceId: record.id }));
    docker.ghQueue = [file];
    await expect(service.execute(alice.selector, 'github_read', { ...read, repository: `${OWNER}/${REPOSITORY}`, cursor: workspacePage.nextCursor }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('returns GitHub rate limits as a typed retryable failure', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    docker.ghQueue = [{ stdout: '', stderr: 'gh: API rate limit exceeded for installation ID 888. (HTTP 403)', exitCode: 1, truncated: false }];

    const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' });

    expect(result).toMatchObject({ ok: false, error: { code: 'GITHUB_RATE_LIMITED', retryable: true }, data: { repositoryContext: { fullName: `${OWNER}/${REPOSITORY}` } } });
  });

  it('propagates an unavailable GitHub App mint instead of falling back to another credential', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    appAuth.installation.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED'), { status: 503 }));

    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    expect(helperCalls()).toHaveLength(0);
  });

  it.each([
    ['EXPIRED_RECOVERABLE', 'EXPIRED'],
    ['NETWORK_QUARANTINED', 'DEPENDENCY_EGRESS_UNAVAILABLE']
  ] as const)('keeps reading the repository when its workspace is %s', async (status, workspaceCode) => {
    const { store, config, service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const record = workspaceRecord(alice.id, config.jobsRoot, { status, error: status === 'NETWORK_QUARANTINED' ? 'firewall attestation failed' : null });
    store.create(record);

    await expect(service.execute(alice.selector, 'github_read', { workspaceId: record.id, action: 'issue_view', issueNumber: 7 }))
      .rejects.toMatchObject({ code: workspaceCode });

    const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_view', issueNumber: 7 });
    expect(result.ok).toBe(true);
    expect(store.byId(record.id)?.status).toBe(status);
  });

  it('keeps a coding agent confined to its workspace repository', async () => {
    const { service, principal } = fixture();
    const alice = principal('alice');
    const proxy = (service as unknown as {
      executeAgentProxy(request: Record<string, unknown>): Promise<unknown>;
    }).executeAgentProxy.bind(service);

    await expect(proxy({
      ownerId: alice.id, workspaceId: `ws_${'d'.repeat(24)}`, workspaceGeneration: 1, operation: 'github_read',
      toolInput: { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' }
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(helperCalls()).toHaveLength(0);
  });
});
