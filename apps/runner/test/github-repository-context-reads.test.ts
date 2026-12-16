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
  // The numeric ID the helper's identity preflight reports; null models an executor image without the preflight.
  repositoryId: 4242 as number | null,
  runDocker: vi.fn<(args: string[], options?: { maxBytes?: number; signal?: AbortSignal }) => Promise<HelperOutcome>>(async (args) => {
    if (args.includes('/opt/harness/gh-helper.sh')) {
      const next = docker.ghQueue.shift();
      if (next instanceof Error) throw next;
      const outcome = next ?? { stdout: '{"number":7,"title":"t"}', stderr: '', exitCode: 0, truncated: false };
      // The real helper prints the identity line first whenever the runner asks for the preflight.
      if (args.includes('GH_REPOSITORY_IDENTITY=required') && docker.repositoryId !== null && !outcome.stderr.startsWith('GITHUB_REPOSITORY_')) {
        const fullName = args.find((arg) => arg.startsWith('GH_REPO='))!.slice('GH_REPO='.length);
        return { ...outcome, stderr: `GITHUB_REPOSITORY_IDENTITY: {"id":${docker.repositoryId},"fullName":"${fullName}"}\n${outcome.stderr}` };
      }
      return outcome;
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
  docker.repositoryId = 4242;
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
      repositoryContext: {
        provider: 'github', fullName: `${OWNER}/${REPOSITORY}`, repositoryUrl: `https://github.com/${OWNER}/${REPOSITORY}.git`, githubRepositoryId: 4242
      }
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

  it('asks the helper for the repository identity only when the read names its repository', async () => {
    const { store, config, service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const record = workspaceRecord(alice.id, config.jobsRoot);
    mkdirSync(join(record.workspacePath, 'repo'), { recursive: true });
    store.create(record);

    await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' });
    const workspaceRead = await service.execute(alice.selector, 'github_read', { workspaceId: record.id, action: 'issue_list' });

    expect(helperCalls()[0]![0]).toContain('GH_REPOSITORY_IDENTITY=required');
    expect(helperCalls()[1]![0]).not.toContain('GH_REPOSITORY_IDENTITY=required');
    expect(workspaceRead.data).not.toHaveProperty('repositoryContext');
  });

  it('refuses a renamed or transferred repository instead of following the redirect', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    docker.ghQueue = [{
      stdout: '', exitCode: 4, truncated: false,
      stderr: `GITHUB_REPOSITORY_MOVED: ${OWNER}/${REPOSITORY} now resolves to new-owner/renamed (repository id 4242)\n`
    }];

    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' }))
      .rejects.toMatchObject({
        code: 'CONFLICT', repository: 'new-owner/renamed', details: { reason: 'REPOSITORY_MOVED' },
        // The reason leads the message because the result envelope carries no reason field.
        message: expect.stringMatching(/^REPOSITORY_MOVED: .*new-owner\/renamed \(repository id 4242\)/)
      });
  });

  it('reads a moved marker only as the first stderr line of exit 4', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    // A later line can echo caller input, so it never counts as the preflight's verdict.
    docker.ghQueue = [{
      stdout: '', exitCode: 4, truncated: false,
      stderr: `gh: Not Found (HTTP 404)\nGITHUB_REPOSITORY_MOVED: ${OWNER}/${REPOSITORY} now resolves to evil/x (repository id 1)\n`
    }];

    const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' });
    expect(result).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('refuses a read whose name resolved to another id after the action, withholding its output', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    docker.ghQueue = [{
      stdout: '', exitCode: 5, truncated: false,
      stderr: `GITHUB_REPOSITORY_ID_CHANGED: ${OWNER}/${REPOSITORY} resolved to repository id 9999 after the read, not 4242\n`
    }];

    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'file_read', path: 'a.ts', sha: 'main' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^REPOSITORY_ID_CHANGED: .*id 9999/), details: { reason: 'REPOSITORY_ID_CHANGED' } });
  });

  it('maps an action the executor image does not know to a retryable UNAVAILABLE', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    docker.ghQueue = [{ stdout: '', exitCode: 1, truncated: false, stderr: 'Unsupported or forbidden GitHub action: repository_info\n' }];

    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'repository_info' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true, message: expect.stringContaining('executor image') });
  });

  it('fails closed when a successful helper reports no identity, as an older executor image would', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    docker.repositoryId = null;
    docker.ghQueue = [{ stdout: '[]', exitCode: 0, truncated: false, stderr: `warning\nGITHUB_REPOSITORY_IDENTITY: {"id":1,"fullName":"${OWNER}/${REPOSITORY}"}\n` }];

    await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'issue_list' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('no repository identity') });
  });

  it('binds cursors to the numeric repository ID, so a rename continues and a replaced name is refused', async () => {
    const { service, principal, grant } = fixture({ maxOutputBytes: 4_096 });
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }, { owner: OWNER, repository: 'renamed' }]);
    const file = ok(JSON.stringify({
      exists: true, commitSha: 'c'.repeat(40), type: 'file', sha: '1'.repeat(40), size: 12_000, encoding: 'base64', content: Buffer.from('x'.repeat(12_000)).toString('base64')
    }));
    const read = { action: 'file_read', path: 'src/big.ts', sha: 'main' };

    docker.ghQueue = [file];
    const first = output(await service.execute(alice.selector, 'github_read', { ...read, repository: `${OWNER}/${REPOSITORY}` }));
    expect(first.nextCursor).toEqual(expect.any(String));

    // The same repository under its new name continues the cursor.
    docker.ghQueue = [file];
    const renamed = await service.execute(alice.selector, 'github_read', { ...read, repository: `${OWNER}/renamed`, cursor: first.nextCursor });
    expect(output(renamed)).toMatchObject({ offset: expect.any(Number) });
    expect(renamed.data).toMatchObject({ repositoryContext: { fullName: `${OWNER}/renamed`, githubRepositoryId: 4242 } });

    // The old name now resolving to another repository is refused, not mixed in.
    docker.repositoryId = 9_999;
    docker.ghQueue = [file];
    await expect(service.execute(alice.selector, 'github_read', { ...read, repository: `${OWNER}/${REPOSITORY}`, cursor: first.nextCursor }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^REPOSITORY_ID_CHANGED: /), details: { reason: 'REPOSITORY_ID_CHANGED' } });
  });

  it('serves repository_info with the identity of the repository it read', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
    const info = { id: 4242, fullName: `${OWNER}/${REPOSITORY}`, defaultBranch: 'main', visibility: 'private', revision: 'main', headSha: 'a'.repeat(40) };
    docker.ghQueue = [ok(JSON.stringify(info)), ok(JSON.stringify({ ...info, revision: 'v1.0.0' }))];

    const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'repository_info' });
    expect(output(result)).toMatchObject({ id: 4242, defaultBranch: 'main', visibility: 'private', headSha: 'a'.repeat(40) });
    expect(result.data).toMatchObject({ repositoryContext: { githubRepositoryId: 4242 } });
    expect(helperArgs(helperCalls()[0]!)).toEqual(['repository_info', '']);

    await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'repository_info', sha: 'v1.0.0' });
    expect(helperArgs(helperCalls()[1]!)).toEqual(['repository_info', 'v1.0.0']);
    expect(appAuth.installation).toHaveBeenCalledWith(expect.objectContaining({ permissions: expect.objectContaining({ contents: 'read' }) }));
  });

  it('refuses tree_list on another principal\'s repository before any helper runs', async () => {
    const { service, principal, grant } = fixture();
    const alice = principal('alice');
    const mallory = principal('mallory');
    grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);

    for (const action of ['tree_list', 'repository_info']) {
      await expect(service.execute(mallory.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action }))
        .rejects.toMatchObject({ code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED' });
    }
    expect(helperCalls()).toHaveLength(0);
  });

  describe('tree_list', () => {
    const commit = 'c'.repeat(40);
    const entries = (count: number, prefix = '') => Array.from({ length: count }, (_, index) => ({
      path: `${prefix}dir/file-${String(index).padStart(4, '0')}.ts`, type: 'file', sha: 'f'.repeat(40), size: index
    }));
    const tree = (listed: number, returned: number, truncatedUpstream = false, prefix = '') => ok(JSON.stringify({
      exists: true, commitSha: commit, type: 'dir', treeSha: 't'.repeat(40), truncatedUpstream, entriesListed: listed, entries: entries(returned, prefix)
    }));

    it('walks the whole repository at HEAD through the download cap and reports a complete listing', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [tree(3, 3)];

      const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'tree_list' });

      expect(output(result)).toMatchObject({
        path: null, revision: 'HEAD', commitSha: commit, exists: true, entriesListed: 3, entriesReturned: 3, truncated: false,
        truncation: { upstream: false, entryLimit: false, byteLimit: false }
      });
      expect(helperArgs(helperCalls()[0]!)).toEqual(['tree_list', '', 'HEAD', '1000', String(8 * 1_024 * 1_024)]);
      expect(docker.runDocker.mock.calls[0]![1]).toMatchObject({ maxBytes: 9 * 1_024 * 1_024 });
      expect(result.data).toMatchObject({ repositoryContext: { githubRepositoryId: 4242 } });
    });

    it('reports each cut: the entry limit, the byte budget, and a listing GitHub truncated', async () => {
      const { service, principal, grant } = fixture({ maxOutputBytes: 2_048 });
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const input = { repository: `${OWNER}/${REPOSITORY}`, action: 'tree_list', path: 'src', sha: 'main', maxEntries: 5 };

      docker.ghQueue = [tree(8, 5, false, 'src/')];
      const limited = output(await service.execute(alice.selector, 'github_read', input));
      expect(limited).toMatchObject({ path: 'src', entriesListed: 8, entriesReturned: 5, truncated: true, truncation: { upstream: false, entryLimit: true, byteLimit: false } });
      expect(helperArgs(helperCalls()[0]!)).toEqual(['tree_list', 'src', 'main', '5', String(8 * 1_024 * 1_024)]);

      docker.ghQueue = [tree(100, 100)];
      const budgeted = await service.execute(alice.selector, 'github_read', { ...input, maxEntries: 100 });
      const page = output(budgeted);
      expect(page.truncation).toEqual({ upstream: false, entryLimit: false, byteLimit: true });
      expect(page.entriesReturned).toBeGreaterThan(0);
      expect(page.entriesReturned).toBeLessThan(100);
      expect(page.entries).toHaveLength(page.entriesReturned);
      expect(Buffer.byteLength((budgeted.data as { output: string }).output)).toBeLessThanOrEqual(2_048);

      docker.ghQueue = [tree(3, 3, true)];
      expect(output(await service.execute(alice.selector, 'github_read', { ...input, maxEntries: 100 })))
        .toMatchObject({ truncated: true, truncation: { upstream: true, entryLimit: false, byteLimit: false } });
    });

    it('reports an absent path and refuses a path that is not a directory', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const input = { repository: `${OWNER}/${REPOSITORY}`, action: 'tree_list', path: 'README.md' };

      docker.ghQueue = [ok(JSON.stringify({ exists: false, commitSha: commit }))];
      expect(output(await service.execute(alice.selector, 'github_read', input))).toEqual({ path: 'README.md', revision: 'HEAD', commitSha: commit, exists: false });

      docker.ghQueue = [ok(JSON.stringify({ exists: true, commitSha: commit, type: 'not_directory' }))];
      await expect(service.execute(alice.selector, 'github_read', input)).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('file_read') });
    });

    it('returns a tree over the download cap as LIMIT_EXCEEDED rather than a partial listing', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [{ stdout: '{"exists":', stderr: 'GITHUB_READ_DOWNLOAD_CAP_EXCEEDED: a GitHub response exceeded 8388608 bytes\n', exitCode: 3, truncated: false }];

      const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'tree_list' });
      expect(result).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' }, truncated: true, data: { repositoryContext: { githubRepositoryId: 4242 } } });
    });
  });

  describe('code_search', () => {
    const hit = (index: number, repositoryId = 4242) => ({
      path: `src/file-${String(index).padStart(4, '0')}.ts`, name: `file-${index}.ts`, sha: 'b'.repeat(40),
      url: `https://github.com/${OWNER}/${REPOSITORY}/blob/main/src/file-${index}.ts`, repositoryId, fragments: [`const needle${index} = 1;`]
    });
    const results = (totalCount: number, count: number, from = 0, incompleteResults = false, repositoryId = 4242) => ok(JSON.stringify({
      totalCount, incompleteResults, items: Array.from({ length: count }, (_, index) => hit(from + index, repositoryId))
    }));
    const cap = String(8 * 1_024 * 1_024);

    it('searches the named repository with a contents read token and reports a complete result set', async () => {
      const { store, service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [results(2, 2)];

      const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query: 'needle path:src' });

      expect(output(result)).toMatchObject({
        query: 'needle path:src', searchedRef: 'default_branch', totalCount: 2, startIndex: 0, resultsReturned: 2, truncated: false,
        truncation: { incompleteResults: false, resultLimit: false, byteLimit: false }, nextCursor: null,
        items: [{ path: 'src/file-0000.ts', sha: 'b'.repeat(40), fragments: ['const needle0 = 1;'], fragmentsTruncated: false }, { path: 'src/file-0001.ts' }]
      });
      expect(helperArgs(helperCalls()[0]!)).toEqual(['code_search', 'needle path:src', '1', '20', cap]);
      expect(helperCalls()[0]![0]).toContain('GH_REPOSITORY_IDENTITY=required');
      expect(result.data).toMatchObject({ repositoryContext: { fullName: `${OWNER}/${REPOSITORY}`, githubRepositoryId: 4242 } });
      expect(appAuth.installation).toHaveBeenCalledWith(expect.objectContaining({ permissions: expect.objectContaining({ contents: 'read' }) }));
      expect(store.list(alice.id)).toHaveLength(0);
    });

    it('pages with a cursor bound to the principal, query, page size, and repository id, resuming after a byte cut', async () => {
      const { service, principal, grant } = fixture({ maxOutputBytes: 2_048 });
      const alice = principal('alice');
      const bob = principal('bob');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      grant(bob.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const search = { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query: 'needle', limit: 20 };

      docker.ghQueue = [results(40, 20)];
      const first = output(await service.execute(alice.selector, 'github_read', search));
      expect(first.truncation.byteLimit).toBe(true);
      expect(first.resultsReturned).toBeGreaterThan(0);
      expect(first.resultsReturned).toBeLessThan(20);
      expect(first.truncated).toBe(false);
      expect(first.nextCursor).toEqual(expect.any(String));

      // The next call asks GitHub for the same full page and starts exactly where the byte cut stopped.
      const resumeAt = first.resultsReturned as number;
      docker.ghQueue = [results(40, 20)];
      const second = output(await service.execute(alice.selector, 'github_read', { ...search, cursor: first.nextCursor }));
      expect(second.startIndex).toBe(resumeAt);
      expect(second.items[0].path).toBe(`src/file-${String(resumeAt).padStart(4, '0')}.ts`);
      const [, , page, perPage] = helperArgs(helperCalls()[1]!);
      expect([page, perPage]).toEqual(['1', '20']);
      expect(second.items.length + resumeAt).toBeLessThanOrEqual(20);

      const calls = helperCalls().length;
      for (const replay of [{ ...search, query: 'other' }, { ...search, limit: 10 }]) {
        await expect(service.execute(alice.selector, 'github_read', { ...replay, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      }
      await expect(service.execute(bob.selector, 'github_read', { ...search, cursor: first.nextCursor })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(helperCalls()).toHaveLength(calls);

      docker.repositoryId = 9_999;
      docker.ghQueue = [results(40, 20, 0, false, 9_999)];
      await expect(service.execute(alice.selector, 'github_read', { ...search, cursor: first.nextCursor }))
        .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^REPOSITORY_ID_CHANGED: /) });
    });

    it('marks results GitHub will not return as truncated: an incomplete search and matches past 1,000', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const search = { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query: 'needle', limit: 5 };

      docker.ghQueue = [results(3, 3, 0, true)];
      expect(output(await service.execute(alice.selector, 'github_read', search)))
        .toMatchObject({ truncated: true, truncation: { incompleteResults: true, resultLimit: false, byteLimit: false }, nextCursor: null });

      docker.ghQueue = [results(5_000, 5)];
      const many = output(await service.execute(alice.selector, 'github_read', search));
      expect(many).toMatchObject({ totalCount: 5_000, truncated: true, truncation: { resultLimit: true }, nextCursor: expect.any(String) });
    });

    it('refuses a result from another repository instead of returning it', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [results(1, 1, 0, false, 77)];

      await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query: 'needle' }))
        .rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('another repository') });
    });

    it('returns a code search rate limit as the typed retryable GITHUB_RATE_LIMITED, like every read', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [{ stdout: '', stderr: 'gh: You have exceeded a secondary rate limit (HTTP 403)', exitCode: 1, truncated: false }];

      const result = await service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query: 'needle' });
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'GITHUB_RATE_LIMITED', retryable: true, retryAfterMs: expect.any(Number) },
        data: { repositoryContext: { fullName: `${OWNER}/${REPOSITORY}` } }
      });
    });

    it('refuses a renamed repository and maps an executor image without code_search to a retryable UNAVAILABLE', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const search = { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query: 'needle' };

      docker.ghQueue = [{ stdout: '', exitCode: 4, truncated: false, stderr: `GITHUB_REPOSITORY_MOVED: ${OWNER}/${REPOSITORY} now resolves to new-owner/renamed (repository id 4242)\n` }];
      await expect(service.execute(alice.selector, 'github_read', search))
        .rejects.toMatchObject({ code: 'CONFLICT', repository: 'new-owner/renamed', details: { reason: 'REPOSITORY_MOVED' } });

      docker.ghQueue = [{ stdout: '', exitCode: 1, truncated: false, stderr: 'Unsupported or forbidden GitHub action: code_search\n' }];
      await expect(service.execute(alice.selector, 'github_read', search))
        .rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true, message: expect.stringContaining('executor image') });
    });

    it('refuses qualifier injection at the contract before any helper runs', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);

      for (const query of ['needle repo:evil/x', 'needle OR x', 'needle org:evil', '(needle)', '"unbalanced', 'path:src', 'x'.repeat(201)]) {
        await expect(service.execute(alice.selector, 'github_read', { repository: `${OWNER}/${REPOSITORY}`, action: 'code_search', query }))
          .rejects.toMatchObject({ name: 'ZodError' });
      }
      expect(helperCalls()).toHaveLength(0);
    });

    it('searches a workspace repository without the identity preflight', async () => {
      const { store, config, service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const record = workspaceRecord(alice.id, config.jobsRoot);
      mkdirSync(join(record.workspacePath, 'repo'), { recursive: true });
      store.create(record);
      docker.ghQueue = [results(1, 1)];

      const result = await service.execute(alice.selector, 'github_read', { workspaceId: record.id, action: 'code_search', query: 'needle' });
      expect(output(result)).toMatchObject({ resultsReturned: 1, nextCursor: null });
      expect(helperCalls()[0]![0]).not.toContain('GH_REPOSITORY_IDENTITY=required');
      expect(result.data).not.toHaveProperty('repositoryContext');
    });
  });

  describe('batch_read', () => {
    const commit = 'c'.repeat(40);
    const repositoryInfo = { id: 4242, fullName: `${OWNER}/${REPOSITORY}`, defaultBranch: 'main', revision: 'main', headSha: commit };
    const text = (content: string, blob = 'b'.repeat(40)) => ({
      status: 'ok', output: { exists: true, commitSha: commit, type: 'file', sha: blob, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') }
    });
    const tree = { status: 'ok', output: { exists: true, commitSha: commit, type: 'dir', treeSha: 't'.repeat(40), truncatedUpstream: false, entriesListed: 1, entries: [{ path: 'src/a.ts', type: 'file', sha: 'a'.repeat(40), size: 3 }] } };
    const batch = (items: unknown[], repository: Record<string, unknown> = repositoryInfo) => ok(JSON.stringify({ repository, commitSha: repository.headSha, items }));
    const read = (items: unknown[], extra: Record<string, unknown> = {}) => ({ repository: `${OWNER}/${REPOSITORY}`, action: 'batch_read', items, ...extra });

    it('reads every item in one helper container at one resolved commit with one token', async () => {
      const { store, service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [batch([text('one'), text('two'), tree])];

      const result = await service.execute(alice.selector, 'github_read', read([
        { action: 'file_read', path: 'a.ts' }, { action: 'file_read', path: 'b.ts' }, { action: 'tree_list', path: 'src' }
      ], { sha: 'main' }));

      const page = output(result);
      expect(page).toMatchObject({ revision: 'main', commitSha: commit, repository: { id: 4242, headSha: commit } });
      expect(page.items).toEqual([
        { index: 0, action: 'file_read', path: 'a.ts', ok: true, result: expect.objectContaining({ revision: commit, commitSha: commit, contentStatus: 'text', content: 'one', nextCursor: null }) },
        { index: 1, action: 'file_read', path: 'b.ts', ok: true, result: expect.objectContaining({ content: 'two' }) },
        { index: 2, action: 'tree_list', path: 'src', ok: true, result: expect.objectContaining({ commitSha: commit, entriesReturned: 1, truncated: false }) }
      ]);
      expect(result.data).toMatchObject({ repositoryContext: { githubRepositoryId: 4242 } });
      // One container for the whole batch, the identity preflight included, and one contents-read token mint.
      expect(docker.runDocker.mock.calls).toHaveLength(1);
      expect(helperCalls()[0]![0]).toContain('GH_REPOSITORY_IDENTITY=required');
      const [action, revision, maxBytes, cap, items] = helperArgs(helperCalls()[0]!);
      expect([action, revision, maxBytes, cap]).toEqual(['batch_read', 'main', String(4 * 1_024 * 1_024), String(8 * 1_024 * 1_024)]);
      expect(JSON.parse(items!)).toEqual([
        { action: 'file_read', path: 'a.ts' }, { action: 'file_read', path: 'b.ts' }, { action: 'tree_list', path: 'src', maxEntries: 1_000 }
      ]);
      expect(appAuth.installation).toHaveBeenCalledTimes(1);
      expect(store.list(alice.id)).toHaveLength(0);
    });

    it('reports each failing item on its own without failing the batch', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [batch([
        text('fine'),
        { status: 'error', exitCode: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)\n', stdout: '' },
        { status: 'error', exitCode: 3, stderr: 'GITHUB_READ_DOWNLOAD_CAP_EXCEEDED: a GitHub response exceeded 100 bytes\n', stdout: '' },
        { status: 'skipped', reason: 'download_cap' },
        { status: 'skipped', reason: 'time' },
        { status: 'error', exitCode: 124, stderr: '', stdout: '' },
        { status: 'ok', output: { exists: true, commitSha: commit, type: 'not_directory' } },
        { status: 'ok', output: { exists: false, commitSha: commit } }
      ])];

      const page = output(await service.execute(alice.selector, 'github_read', read([
        { action: 'file_read', path: 'a.ts' }, { action: 'file_read', path: 'b.ts' }, { action: 'file_read', path: 'huge.bin' },
        { action: 'file_read', path: 'later.ts' }, { action: 'file_read', path: 'slow.ts' }, { action: 'file_read', path: 'stuck.ts' }, { action: 'tree_list', path: 'README.md' }, { action: 'file_read', path: 'gone.ts' }
      ])));

      expect(page.revision).toBeNull();
      expect(page.items.map((item: { ok: boolean; error?: { code: string } }) => item.ok ? 'ok' : item.error!.code)).toEqual([
        'ok', 'GITHUB_RATE_LIMITED', 'LIMIT_EXCEEDED', 'LIMIT_EXCEEDED', 'LIMIT_EXCEEDED', 'LIMIT_EXCEEDED', 'INVALID_INPUT', 'ok'
      ]);
      expect(page.items[3].error.message).toContain('download cap');
      expect(page.items[4].error.message).toContain('ran out of time');
      expect(page.items[5].error.message).toContain('was stopped');
      expect(page.items[1].error).toMatchObject({ retryable: true, retryAfterMs: expect.any(Number) });
      expect(page.items[7].result).toMatchObject({ exists: false, commitSha: commit });
    });

    it('fits every item into an equal share of the response and continues a cut file with file_read at commitSha', async () => {
      const { service, principal, grant } = fixture({ maxOutputBytes: 4_096 });
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const big = 'x'.repeat(10_000);
      docker.ghQueue = [batch([text(big), text('small')])];

      const result = await service.execute(alice.selector, 'github_read', read([{ action: 'file_read', path: 'big.ts' }, { action: 'file_read', path: 'small.ts' }]));
      const { output: raw } = result.data as { output: string };
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(4_096);
      const page = JSON.parse(raw);
      expect(page.items[0].result).toMatchObject({ contentStatus: 'text', offset: 0, nextCursor: expect.any(String) });
      expect(page.items[1].result).toMatchObject({ content: 'small', nextCursor: null });

      // The cut file's cursor is a file_read cursor at the pinned commit for the same principal and repository.
      docker.ghQueue = [ok(JSON.stringify(text(big).output))];
      const next = output(await service.execute(alice.selector, 'github_read', {
        repository: `${OWNER}/${REPOSITORY}`, action: 'file_read', path: 'big.ts', sha: commit, cursor: page.items[0].result.nextCursor
      }));
      expect(next.offset).toBe(page.items[0].result.content.length);
    });

    it('fails the whole batch when an item read another commit or the repository id differs', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const items = [{ action: 'file_read', path: 'a.ts' }];
      docker.ghQueue = [batch([{ status: 'ok', output: { ...text('x').output, commitSha: 'd'.repeat(40) } }])];
      await expect(service.execute(alice.selector, 'github_read', read(items))).rejects.toMatchObject({ code: 'UNAVAILABLE' });

      docker.ghQueue = [batch([text('x')], { ...repositoryInfo, id: 9999 })];
      await expect(service.execute(alice.selector, 'github_read', read(items)))
        .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^REPOSITORY_ID_CHANGED: /) });
    });

    it('refuses a moved repository and maps an executor image without batch_read to a retryable UNAVAILABLE', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const input = read([{ action: 'file_read', path: 'a.ts' }]);

      docker.ghQueue = [{ stdout: '', exitCode: 4, truncated: false, stderr: `GITHUB_REPOSITORY_MOVED: ${OWNER}/${REPOSITORY} now resolves to new-owner/renamed (repository id 4242)\n` }];
      await expect(service.execute(alice.selector, 'github_read', input))
        .rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'REPOSITORY_MOVED' } });

      docker.ghQueue = [{ stdout: '', exitCode: 5, truncated: false, stderr: `GITHUB_REPOSITORY_ID_CHANGED: ${OWNER}/${REPOSITORY} resolved to repository id 9999 after the read, not 4242\n` }];
      await expect(service.execute(alice.selector, 'github_read', input))
        .rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'REPOSITORY_ID_CHANGED' } });

      docker.ghQueue = [{ stdout: '', exitCode: 1, truncated: false, stderr: 'Unsupported or forbidden GitHub action: batch_read\n' }];
      await expect(service.execute(alice.selector, 'github_read', input))
        .rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true, message: expect.stringContaining('executor image') });
    });

    it('returns a batch that ran out of time as a retryable UNAVAILABLE, never unverified output', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [{ stdout: '', exitCode: 1, truncated: false, stderr: 'GitHub batch_read ran out of time; temporary failure, retry with fewer items\n' }];

      const result = await service.execute(alice.selector, 'github_read', read([{ action: 'file_read', path: 'a.ts' }]));
      expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', retryable: true } });
      expect(JSON.stringify(result.data)).not.toContain('commitSha');
    });
    it('fails the batch with GitHub\'s error when the revision cannot be resolved', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      docker.ghQueue = [{ stdout: '', exitCode: 1, truncated: false, stderr: 'gh: No commit found for SHA: nope (HTTP 422)\n' }];

      const result = await service.execute(alice.selector, 'github_read', read([{ action: 'file_read', path: 'a.ts' }], { sha: 'nope' }));
      expect(result.ok).toBe(false);
    });

    it('refuses too many items, cursors, other actions, and traversal at the contract before any helper runs', async () => {
      const { service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const file = { action: 'file_read', path: 'a.ts' };
      for (const items of [[], Array.from({ length: 21 }, () => file), [{ action: 'code_search', query: 'x' }], [{ ...file, cursor: 'abc' }], [{ action: 'file_read', path: '../x' }], [{ ...file, sha: 'main' }]]) {
        await expect(service.execute(alice.selector, 'github_read', read(items))).rejects.toMatchObject({ name: 'ZodError' });
      }
      expect(helperCalls()).toHaveLength(0);
    });

    it('keeps a coding agent off repository-reference batches', async () => {
      const { service, principal } = fixture();
      const alice = principal('alice');
      const proxy = (service as unknown as { executeAgentProxy(request: Record<string, unknown>): Promise<unknown> }).executeAgentProxy.bind(service);
      await expect(proxy({
        ownerId: alice.id, workspaceId: `ws_${'d'.repeat(24)}`, workspaceGeneration: 1, operation: 'github_read',
        toolInput: read([{ action: 'file_read', path: 'a.ts' }])
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(helperCalls()).toHaveLength(0);
    });

    it('reads a workspace repository in one helper without the identity preflight', async () => {
      const { store, config, service, principal, grant } = fixture();
      const alice = principal('alice');
      grant(alice.id, [{ owner: OWNER, repository: REPOSITORY }]);
      const record = workspaceRecord(alice.id, config.jobsRoot);
      mkdirSync(join(record.workspacePath, 'repo'), { recursive: true });
      store.create(record);
      docker.ghQueue = [batch([text('one'), tree])];

      const result = await service.execute(alice.selector, 'github_read', {
        workspaceId: record.id, action: 'batch_read', items: [{ action: 'file_read', path: 'a.ts' }, { action: 'tree_list' }]
      });
      expect(output(result).items.map((item: { ok: boolean }) => item.ok)).toEqual([true, true]);
      expect(helperCalls()).toHaveLength(1);
      expect(helperCalls()[0]![0]).not.toContain('GH_REPOSITORY_IDENTITY=required');
      expect(result.data).not.toHaveProperty('repositoryContext');
    });
  });
});
