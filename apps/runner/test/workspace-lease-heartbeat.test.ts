import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerConfig } from '@cloud-harness/contracts';

const docker = vi.hoisted(() => ({
  workerResult: { ok: true, message: 'worker complete', data: {} as unknown, truncated: false } as Record<string, unknown>,
  workerRequests: [] as string[],
  runDocker: vi.fn(async (args: string[], options?: { stdin?: string }) => {
    if (args.includes('/usr/bin/du')) return { stdout: '0\t/workspace\n', stderr: '', exitCode: 0, truncated: false };
    if (args.includes('branch') && args.includes('--show-current')) return { stdout: 'main\n', stderr: '', exitCode: 0, truncated: false };
    if (args.includes('/opt/harness/worker-runner.sh')) {
      docker.workerRequests.push(options?.stdin ?? '');
      return { stdout: JSON.stringify(docker.workerResult), stderr: '', exitCode: 0, truncated: false };
    }
    if (args[0] === 'create') return { stdout: 'container-created\n', stderr: '', exitCode: 0, truncated: false };
    return { stdout: '', stderr: '', exitCode: 0, truncated: false };
  }),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined),
  spawnDocker: vi.fn(() => ({
    stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, stdin: { write: vi.fn(), end: vi.fn() }, on: vi.fn(), kill: vi.fn()
  }))
}));

vi.mock('../src/docker-engine.js', () => docker);
vi.mock('../src/repository-policy.js', () => ({ validateRepositoryUrl: vi.fn(async (value: string) => new URL(value)) }));

import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import { WorkspaceService } from '../src/workspace-service.js';

const temporaryDirectories: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  docker.workerResult = { ok: true, message: 'worker complete', data: {}, truncated: false };
  docker.workerRequests = [];
  vi.clearAllMocks();
  for (const close of closers.splice(0)) {
    try { close(); } catch { /* already closed */ }
  }
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const principal = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator' };

function fixture(configOverrides: Partial<RunnerConfig> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-lease-heartbeat-'));
  temporaryDirectories.push(directory);
  const jobsRoot = join(directory, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const config = {
    jobsRoot,
    stateDb: join(directory, 'state.db'),
    idleTtlSeconds: 300,
    wallTtlSeconds: 900,
    recoverableGraceSeconds: 3600,
    reaperIntervalSeconds: 60,
    maxOutputBytes: 262144,
    maxWorkspaceBytes: 104857600,
    minFreeBytes: 1048576,
    maxActiveWorkspacesPerOwner: 3,
    lifecycleEnvironmentKeys: [],
    networkProfile: 'network-none',
    allowedGitHosts: ['github.com'],
    executorImage: 'cloud-harness-executor:test',
    ...configOverrides
  } as RunnerConfig;
  const store = new StateStore(config.stateDb, { maxActiveWorkspacesPerOwner: config.maxActiveWorkspacesPerOwner });
  const metadata = new MetadataStore(config.stateDb, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
  closers.push(() => metadata.database.close(), () => store.close());
  const ownerId = store.resolvePrincipal(principal);
  const service = new WorkspaceService(config, store, metadata);
  return { config, store, metadata, ownerId, service, jobsRoot };
}

type Fixture = ReturnType<typeof fixture>;

const IDLE_MS = 300_000;

/** An ACTIVE workspace whose idle lease ends at `expiresIn` and whose wall TTL ends at `hardIn`, both from now. */
function seedActive({ store, ownerId, jobsRoot }: Fixture, suffix: string, expiresIn: number, hardIn: number): WorkspaceRecord {
  const id = `ws_${suffix.repeat(24).slice(0, 24)}`;
  mkdirSync(join(jobsRoot, id, 'repo'), { recursive: true });
  const now = Date.now();
  const record: WorkspaceRecord = {
    id, ownerId, idempotencyKey: `seed-${id}`,
    repositoryUrl: 'https://github.com/example/repo.git', repositoryRef: 'main',
    containerName: null, workspacePath: join(jobsRoot, id), status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now - 600_000, lastActivityAt: now + expiresIn - IDLE_MS, expiresAt: now + expiresIn, hardExpiresAt: now + hardIn,
    gitAuthorName: null, gitAuthorEmail: null, generation: 1, error: null, idleTtlSeconds: IDLE_MS / 1_000
  };
  store.create(record);
  return record;
}

type Internals = {
  reapExpired: () => Promise<void>;
  agentManager: { hasActiveAgents(ownerId: string, workspaceId: string): boolean; hasParkedAgents(ownerId: string, workspaceId: string): boolean } | undefined;
  operations: { hasLiveWork(workspaceId: string, idleWindowMs: number, now?: number): boolean };
};

function internals(service: WorkspaceService): Internals {
  return service as unknown as Internals;
}

function withLiveWork(service: WorkspaceService, live: { agents?: ReadonlySet<string>; work?: ReadonlySet<string> }): void {
  internals(service).agentManager = { hasActiveAgents: (_ownerId, workspaceId) => live.agents?.has(workspaceId) === true, hasParkedAgents: () => false };
  vi.spyOn(internals(service).operations, 'hasLiveWork').mockImplementation((workspaceId) => live.work?.has(workspaceId) === true);
}

const reap = (service: WorkspaceService) => internals(service).reapExpired.call(service);

type ShellHandle = { id: string; lastActivityAt?: number | undefined };
type Shells = {
  openShell(workspaceId: string, container: string, cwd: string, key: string, maxBytes: number): ShellHandle;
  shellIo(workspaceId: string, shellId: string, input?: string): ShellHandle;
};

describe('workspace lease heartbeat', () => {
  it('lets an open but idle shell idle out instead of pinning the workspace until the wall TTL', async () => {
    const context = fixture();
    const record = seedActive(context, 'p', -1_000, 3_600_000);
    const shells = internals(context.service).operations as unknown as Shells;
    const shell = shells.openShell(record.id, 'chm-exec', '.', 'idle-shell-key', 65_536);
    // Opened and then abandoned: nothing has written to it or read from it for longer than the idle TTL.
    shell.lastActivityAt = Date.now() - IDLE_MS - 1_000;
    await reap(context.service);
    expect(context.store.byId(record.id)!.status).toBe('EXPIRED_RECOVERABLE');
  });

  it('keeps a workspace alive while its shell is in use', async () => {
    const context = fixture();
    const record = seedActive(context, 'q', -1_000, 3_600_000);
    const shells = internals(context.service).operations as unknown as Shells;
    const shell = shells.openShell(record.id, 'chm-exec', '.', 'busy-shell-key', 65_536);
    shell.lastActivityAt = Date.now() - IDLE_MS - 1_000;
    // An io call marks the shell active again, as a client driving it does.
    shells.shellIo(record.id, shell.id, 'make test\n');
    expect(shell.lastActivityAt).toBeGreaterThan(Date.now() - 1_000);
    const before = Date.now();
    await reap(context.service);
    const after = context.store.byId(record.id)!;
    expect(after.status).toBe('ACTIVE');
    expect(after.expiresAt).toBeGreaterThanOrEqual(before + IDLE_MS);
    expect(after.expiresAt).toBeLessThanOrEqual(record.hardExpiresAt);
  });

  it('keeps a workspace with a running agent alive past its idle TTL', async () => {
    const context = fixture();
    // The idle lease has just run out, as it would between two reaper passes during a long agent run.
    const record = seedActive(context, 'a', -1_000, 3_600_000);
    withLiveWork(context.service, { agents: new Set([record.id]) });
    const before = Date.now();
    await reap(context.service);
    const after = context.store.byId(record.id)!;
    expect(after.status).toBe('ACTIVE');
    expect(after.expiresAt).toBeGreaterThanOrEqual(before + IDLE_MS);
    expect(after.expiresAt).toBeGreaterThan(record.createdAt + IDLE_MS);
    expect(after.lastActivityAt).toBeGreaterThanOrEqual(before);
    expect(after.generation).toBe(record.generation);
    expect(after.hardExpiresAt).toBe(record.hardExpiresAt);
  });

  it('keeps a workspace with a running task, operation or open terminal alive', async () => {
    const context = fixture();
    const record = seedActive(context, 'b', -1_000, 3_600_000);
    withLiveWork(context.service, { work: new Set([record.id]) });
    await reap(context.service);
    expect(context.store.byId(record.id)!.status).toBe('ACTIVE');
    expect(context.store.byId(record.id)!.expiresAt).toBeGreaterThan(Date.now());
  });

  it('lets a workspace whose agent has stopped idle out', async () => {
    const context = fixture();
    const idle = seedActive(context, 'c', -1_000, 3_600_000);
    const busy = seedActive(context, 'd', -1_000, 3_600_000);
    withLiveWork(context.service, { agents: new Set([busy.id]) });
    await reap(context.service);
    expect(context.store.byId(idle.id)!.status).toBe('EXPIRED_RECOVERABLE');
    expect(context.store.byId(busy.id)!.status).toBe('ACTIVE');
  });

  it('a workspace that is not yet idle keeps its lease without live work', async () => {
    const context = fixture();
    const record = seedActive(context, 'e', 120_000, 3_600_000);
    withLiveWork(context.service, {});
    await reap(context.service);
    expect(context.store.byId(record.id)).toMatchObject({ status: 'ACTIVE', expiresAt: record.expiresAt, lastActivityAt: record.lastActivityAt });
  });

  it('never extends the lease past the wall TTL, and the wall TTL still ends a busy workspace', async () => {
    const context = fixture();
    const nearWall = seedActive(context, 'f', -1_000, 30_000);
    const pastWall = seedActive(context, 'g', 60_000, -1_000);
    withLiveWork(context.service, { agents: new Set([nearWall.id, pastWall.id]), work: new Set([nearWall.id, pastWall.id]) });
    await reap(context.service);
    const capped = context.store.byId(nearWall.id)!;
    expect(capped.status).toBe('ACTIVE');
    expect(capped.expiresAt).toBe(nearWall.hardExpiresAt);
    expect(capped.hardExpiresAt).toBe(nearWall.hardExpiresAt);
    expect(context.store.byId(pastWall.id)!.status).toBe('EXPIRED_RECOVERABLE');
    expect(context.store.byId(pastWall.id)!.hardExpiresAt).toBe(pastWall.hardExpiresAt);
  });

  it('refreshes live workspaces before counting capacity for a new one', async () => {
    const context = fixture({ maxActiveWorkspacesPerOwner: 1 });
    const record = seedActive(context, 'h', -1_000, 3_600_000);
    withLiveWork(context.service, { agents: new Set([record.id]) });
    await expect(context.service.execute(context.ownerId, 'workspace_open', { repositoryUrl: 'https://github.com/example/repo.git', idempotencyKey: 'second-workspace' }))
      .rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(context.store.byId(record.id)!.status).toBe('ACTIVE');
  });
});
