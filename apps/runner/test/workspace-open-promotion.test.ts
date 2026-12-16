import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerConfig } from '@cloud-harness/contracts';
import { InMemoryGitHubInstallationStore } from '../src/github-installation-store.js';
import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';

type HelperOutcome = { stdout: string; stderr: string; exitCode: number; truncated: boolean };

const OWNER = 'acme';
const REPOSITORY = 'widgets';
const COMMIT = 'a'.repeat(40);

const docker = vi.hoisted(() => ({
  repositoryId: 4242,
  // What `repository_info` reports; null replaces the whole helper outcome with `ghOutcome`.
  headSha: 'a'.repeat(40) as string,
  ghOutcome: null as HelperOutcome | null,
  // What `git rev-parse HEAD^{commit}` reports after the clone.
  checkoutHead: 'a'.repeat(40),
  // The env file each executor was created with.
  envFiles: [] as string[],
  runDocker: vi.fn<(args: string[], options?: { stdin?: string }) => Promise<HelperOutcome>>(async (args) => {
    const done = (stdout = ''): HelperOutcome => ({ stdout, stderr: '', exitCode: 0, truncated: false });
    if (args.includes('/opt/harness/gh-helper.sh')) {
      if (docker.ghOutcome) return docker.ghOutcome;
      const fullName = args.find((arg) => arg.startsWith('GH_REPO='))!.slice('GH_REPO='.length);
      return {
        stdout: JSON.stringify({ id: docker.repositoryId, fullName, defaultBranch: 'main', revision: args.at(-1) || null, headSha: docker.headSha }),
        stderr: `GITHUB_REPOSITORY_IDENTITY: {"id":${docker.repositoryId},"fullName":"${fullName}"}\n`,
        exitCode: 0,
        truncated: false
      };
    }
    if (args.includes('/opt/harness/clone-helper.sh')) {
      const volume = args[args.indexOf('--volume') + 1]!;
      const jobMount = volume.slice(0, volume.lastIndexOf(':/job'));
      const destination = args[args.indexOf('/opt/harness/clone-helper.sh') + 3]!;
      mkdirSync(join(jobMount, destination.replace(/^\/job\//, ''), '.git'), { recursive: true });
      return done();
    }
    if (args.includes('rev-parse') && args.includes('HEAD^{commit}')) return done(`${docker.checkoutHead}\n`);
    if (args.includes('/usr/bin/du')) return done('0\t/workspace\n');
    if (args[0] === 'create') {
      const envFile = args[args.indexOf('--env-file') + 1];
      docker.envFiles.push(args.includes('--env-file') && envFile ? readFileSync(envFile, 'utf8') : '');
      return done('container-created\n');
    }
    return done();
  }),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined),
  spawnDocker: vi.fn()
}));

const appAuth = vi.hoisted(() => ({
  installation: vi.fn(async () => ({ token: 'installation-read-token', permissions: { contents: 'read', metadata: 'read' } })),
  createAppAuth: vi.fn()
}));
appAuth.createAppAuth.mockImplementation(() => appAuth.installation);

vi.mock('@octokit/auth-app', () => ({ createAppAuth: appAuth.createAppAuth }));
vi.mock('../src/docker-engine.js', () => docker);
vi.mock('../src/repository-policy.js', () => ({ validateRepositoryUrl: vi.fn(async (value: string) => new URL(value)) }));

import { WorkspaceService } from '../src/workspace-service.js';

const directories: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  docker.repositoryId = 4242;
  docker.headSha = COMMIT;
  docker.ghOutcome = null;
  docker.checkoutHead = COMMIT;
  docker.envFiles = [];
  vi.clearAllMocks();
  appAuth.createAppAuth.mockImplementation(() => appAuth.installation);
  for (const close of closers.splice(0)) close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-promotion-'));
  directories.push(directory);
  const config = {
    authMode: 'cloudflare-access',
    host: '127.0.0.1', port: 3001, serviceToken: 'runner-token-that-is-longer-than-32-characters',
    jobsRoot: join(directory, 'jobs'), stateDb: join(directory, 'state.db'), executorImage: 'executor',
    allowedGitHosts: ['github.com'], networkProfile: 'network-none', wallTtlSeconds: 300, idleTtlSeconds: 180,
    maxOutputBytes: 262_144, minFreeBytes: 0, maxWorkspaceBytes: 1_048_576, reaperIntervalSeconds: 30, maxActiveWorkspacesPerOwner: 3,
    githubApp: { appId: 123, privateKey: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----', appSlug: 'cloud-harness-test' }
  } as RunnerConfig;
  mkdirSync(config.jobsRoot, { recursive: true });
  const store = new StateStore(config.stateDb);
  const metadata = new MetadataStore(config.stateDb, new SecretKeyring(1, [{ version: 1, key: Buffer.alloc(32, 1) }]));
  closers.push(() => store.close(), () => metadata.database.close());
  const installations = new InMemoryGitHubInstallationStore();
  const selector = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'alice' };
  const ownerId = store.resolveExternalPrincipal(selector);
  installations.replaceVerified(ownerId, {
    appId: 123, installationId: 888, accountId: 789, accountLogin: OWNER, status: 'active',
    repositories: [{ owner: OWNER, repository: REPOSITORY, contents: 'read' as const }]
  }, 1_000);
  metadata.createGlobalSecret(ownerId, 'GLOBAL_CONFIG', 'global_secret_value_123', 0, 'Global config');
  const service = new WorkspaceService(config, store, metadata, installations);
  return { service, store, selector, ownerId };
}

const promoteFrom = (overrides: Record<string, unknown> = {}) => ({ repository: `${OWNER}/${REPOSITORY}`, githubRepositoryId: 4242, commitSha: COMMIT, ...overrides });
const calls = (marker: string) => docker.runDocker.mock.calls.filter(([args]) => args.includes(marker));

describe('workspace_open promoteFrom', () => {
  it('opens the read repository pinned to the read commit, with no secrets', async () => {
    const { service, selector } = fixture();

    const result = await service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-1' });

    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      repositoryUrl: `https://github.com/${OWNER}/${REPOSITORY}.git`,
      promotedFrom: {
        provider: 'github', fullName: `${OWNER}/${REPOSITORY}`, githubRepositoryId: 4242, commitSha: COMMIT, secretInjectionConfirmed: false
      }
    });
    // The identity and commit check runs once, at the commit, before the clone.
    const helper = calls('/opt/harness/gh-helper.sh');
    expect(helper).toHaveLength(1);
    expect(helper[0]![0]).toEqual(expect.arrayContaining(['GH_REPOSITORY_IDENTITY=required', 'repository_info', COMMIT]));
    const clone = calls('/opt/harness/clone-helper.sh');
    expect(clone).toHaveLength(1);
    expect(clone[0]![0]).toContain(`CLOUD_HARNESS_PIN_COMMIT=${COMMIT}`);
    expect(docker.runDocker.mock.invocationCallOrder[docker.runDocker.mock.calls.indexOf(helper[0]!)])
      .toBeLessThan(docker.runDocker.mock.invocationCallOrder[docker.runDocker.mock.calls.indexOf(clone[0]!)]!);
    expect(JSON.stringify(result)).not.toContain('installation-read-token');
    // The owner has an active global secret, and the unconfirmed promotion still injects nothing.
    expect(docker.envFiles).toHaveLength(1);
    expect(docker.envFiles[0]).not.toContain('global_secret_value_123');
  });

  it('injects the global secrets only when the promotion confirms injection', async () => {
    const { service, selector } = fixture();

    const result = await service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), confirmEnvironmentInjection: true, idempotencyKey: 'promote-secrets' });

    expect(result.data).toMatchObject({ promotedFrom: { secretInjectionConfirmed: true } });
    expect(docker.envFiles[0]).toContain('global_secret_value_123');
  });

  it('replays the same key and refuses the key with another commit', async () => {
    const { service, selector } = fixture();
    const first = await service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-replay' });
    const replay = await service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-replay' });

    expect((replay.data as { workspaceId: string }).workspaceId).toBe((first.data as { workspaceId: string }).workspaceId);
    await expect(service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom({ commitSha: 'b'.repeat(40) }), idempotencyKey: 'promote-replay' }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('refuses a name that now resolves to another repository id before any record or clone', async () => {
    const { service, store, selector, ownerId } = fixture();
    docker.repositoryId = 9999;

    await expect(service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-id' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^REPOSITORY_ID_CHANGED:/) });
    expect(store.list(ownerId)).toHaveLength(0);
    expect(calls('/opt/harness/clone-helper.sh')).toHaveLength(0);
  });

  it('refuses a renamed or transferred name with REPOSITORY_MOVED', async () => {
    const { service, store, selector, ownerId } = fixture();
    docker.ghOutcome = { stdout: '', stderr: 'GITHUB_REPOSITORY_MOVED: acme/widgets now resolves to acme/gadgets (repository id 4242)\n', exitCode: 4, truncated: false };

    await expect(service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-moved' }))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^REPOSITORY_MOVED:/) });
    expect(store.list(ownerId)).toHaveLength(0);
  });

  it('refuses a commit an empty repository cannot hold, without retrying', async () => {
    const { service, store, selector, ownerId } = fixture();
    docker.headSha = null as unknown as string;

    await expect(service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-empty' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', retryable: false });
    expect(store.list(ownerId)).toHaveLength(0);
  });

  it('refuses a repository the principal has no grant for', async () => {
    const { service, selector } = fixture();

    await expect(service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom({ repository: `${OWNER}/private-other` }), idempotencyKey: 'promote-grant' }))
      .rejects.toMatchObject({ code: 'REPOSITORY_OPERATION_NOT_AUTHORIZED' });
    expect(calls('/opt/harness/clone-helper.sh')).toHaveLength(0);
  });

  it('fails closed when the checkout is not at the pinned commit', async () => {
    const { service, store, selector, ownerId } = fixture();
    docker.checkoutHead = 'c'.repeat(40);

    await expect(service.execute(selector, 'workspace_open', { promoteFrom: promoteFrom(), idempotencyKey: 'promote-skew' }))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    expect(store.list(ownerId).every((record) => record.status === 'FAILED')).toBe(true);
    expect(docker.runDocker.mock.calls.some(([args]) => args[0] === 'create')).toBe(false);
  });
});
