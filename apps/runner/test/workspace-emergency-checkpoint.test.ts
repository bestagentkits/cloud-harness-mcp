import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerConfig } from '@cloud-harness/contracts';
import { isWindows } from './platform-support.js';

/** Docker is mocked, but a capture helper runs the real worker against the helper's mounted checkout. */
const docker = vi.hoisted(() => ({
  helperRuns: [] as string[][],
  executorRuns: [] as string[][],
  /** The checkout each fake executor container runs its worker in. */
  executorRoots: new Map<string, string>(),
  failNextCapture: false,
  workerTurn: Promise.resolve() as Promise<void>,
  /** Executor captures that hang until their call is aborted, like a capture on a very slow disk. */
  hangExecutorCaptures: false,
  runDocker: vi.fn(async (args: string[], options?: { stdin?: string; signal?: AbortSignal }) => {
    if (args.includes('/usr/bin/du')) return { stdout: '0\t/workspace\n', stderr: '', exitCode: 0, truncated: false };
    const executor = args[0] === 'exec' && args.includes('/opt/harness/worker-runner.sh');
    if (executor || (args[0] === 'run' && args.includes('/opt/harness/worker-runner.sh'))) {
      (executor ? docker.executorRuns : docker.helperRuns).push(args);
      if (executor && docker.hangExecutorCaptures) {
        return await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('docker exec aborted')), { once: true });
        });
      }
      if (docker.failNextCapture) {
        docker.failNextCapture = false;
        return { stdout: '', stderr: 'executor went away', exitCode: 1, truncated: false };
      }
      const volume = args[args.indexOf('--volume') + 1] ?? '';
      const root = executor
        ? [...docker.executorRoots].find(([name]) => args.includes(name))?.[1]
        : volume.slice(0, volume.indexOf(':/workspace'));
      if (!root) return { stdout: '', stderr: 'no such container', exitCode: 1, truncated: false };
      const request = JSON.parse(options?.stdin ?? '{}') as { operation: string; input: Record<string, unknown> };
      // The worker reads its checkout from the process environment, so concurrent fake containers take turns.
      const run = docker.workerTurn.then(async () => {
        const previous = process.env.CH_WORKSPACE_ROOT;
        process.env.CH_WORKSPACE_ROOT = root;
        try {
          const { executeWorkerRequest } = await import('../../../worker/harness-worker.mjs');
          return await executeWorkerRequest(request.operation, request.input);
        } finally {
          if (previous === undefined) delete process.env.CH_WORKSPACE_ROOT;
          else process.env.CH_WORKSPACE_ROOT = previous;
        }
      });
      docker.workerTurn = run.then(() => undefined, () => undefined);
      return { stdout: JSON.stringify(await run), stderr: '', exitCode: 0, truncated: false };
    }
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

import { ArtifactStore } from '../src/artifact-store.js';
import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import { WorkspaceService } from '../src/workspace-service.js';
import { DRAIN_CHECKPOINT_BUDGET_MS } from '../src/workspace-checkpoint.js';

const temporaryDirectories: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  docker.helperRuns = [];
  docker.executorRuns = [];
  docker.executorRoots.clear();
  docker.failNextCapture = false;
  docker.hangExecutorCaptures = false;
  vi.clearAllMocks();
  for (const close of closers.splice(0)) {
    try { close(); } catch { /* already closed */ }
  }
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const principal = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator' };
const SECRET = 'emergency-checkpoint-secret-0123456789';

const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args
], { cwd, stdio: 'pipe' }).toString();

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-emergency-checkpoint-'));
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
    maxArtifactBytes: 16777216,
    minFreeBytes: 1048576,
    maxActiveWorkspacesPerOwner: 3,
    lifecycleEnvironmentKeys: [],
    networkProfile: 'network-none',
    allowedGitHosts: ['github.com'],
    executorImage: 'cloud-harness-executor:test'
  } as RunnerConfig;
  const store = new StateStore(config.stateDb, { maxActiveWorkspacesPerOwner: config.maxActiveWorkspacesPerOwner });
  const metadata = new MetadataStore(config.stateDb, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
  const artifacts = new ArtifactStore(store.database, {
    root: join(directory, 'artifacts'), maxArtifactBytes: 16777216, maxPrincipalBytes: 134217728, defaultRetentionMs: 86400000, maxRetentionMs: 2592000000
  });
  closers.push(() => metadata.database.close(), () => store.close());
  const ownerId = store.resolvePrincipal(principal);
  const service = new WorkspaceService(config, store, metadata, undefined, undefined, artifacts);
  return { config, store, metadata, artifacts, ownerId, service, jobsRoot };
}

type Fixture = ReturnType<typeof fixture>;

/** An ACTIVE workspace whose checkout has a change, an untracked file, a credential file and a token in its Git config. */
function seedWorkspace({ store, ownerId, jobsRoot }: Fixture, suffix: string, hardIn: number, changed = true, containerName: string | null = null): WorkspaceRecord {
  const id = `ws_${suffix.repeat(24).slice(0, 24)}`;
  const repo = join(jobsRoot, id, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '--quiet', '-m', 'initial');
  git(repo, 'config', 'remote.origin.url', `https://x-access-token:${SECRET}@example.invalid/repo.git`);
  git(repo, 'config', 'credential.helper', 'store');
  if (changed) {
    writeFileSync(join(repo, 'README.md'), '# work in progress\n');
    writeFileSync(join(repo, 'plan.md'), 'next steps\n');
    writeFileSync(join(repo, '.env'), `TOKEN=${SECRET}\n`);
    writeFileSync(join(repo, '.git-credentials'), `https://user:${SECRET}@example.invalid\n`);
  }
  const now = Date.now();
  const record: WorkspaceRecord = {
    id, ownerId, idempotencyKey: `seed-${id}`,
    repositoryUrl: 'https://github.com/example/repo.git', repositoryRef: 'main',
    containerName, workspacePath: join(jobsRoot, id), status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now - 600_000, lastActivityAt: now, expiresAt: Math.min(now + hardIn, now + 300_000), hardExpiresAt: now + hardIn,
    gitAuthorName: null, gitAuthorEmail: null, generation: 1, error: null, idleTtlSeconds: 300
  };
  store.create(record);
  if (containerName) docker.executorRoots.set(containerName, repo);
  return record;
}

type Internals = { reapExpired: () => Promise<void>; settleCheckpoints: () => Promise<void> };
const reap = async (service: WorkspaceService) => {
  const internals = service as unknown as Internals;
  await internals.reapExpired.call(service);
  await internals.settleCheckpoints.call(service);
};

function checkpoints({ artifacts, ownerId }: Fixture, workspaceId: string) {
  return artifacts.list(ownerId, { limit: 50 }).artifacts
    .filter((artifact) => artifact.workspaceId === workspaceId && artifact.logicalName.startsWith('checkpoint-'))
    .map((artifact) => ({ ...artifact, text: artifacts.readPayload(ownerId, artifact.artifactId).content.toString('utf8') }));
}

describe.skipIf(isWindows)('emergency workspace checkpoint', () => {
  it('captures the work about a minute before the wall TTL, without Git metadata, credentials or the environment', async () => {
    const context = fixture();
    process.env.CHECKPOINT_RUNNER_ENV_SECRET = SECRET;
    try {
      // The next reaper pass would come after the one-minute mark, so this pass is the last early enough.
      const record = seedWorkspace(context, 'a', 90_000);
      await reap(context.service);
      const [artifact, ...rest] = checkpoints(context, record.id);
      expect(rest).toEqual([]);
      expect(artifact!.logicalName).toMatch(/^checkpoint-ws_a+-pre-expiry-\d{8}T\d{6}Z\.patch$/);
      expect(artifact!.text).toContain('+# work in progress');
      expect(artifact!.text).toContain('+++ b/plan.md');
      expect(artifact!.text).toContain('".env" (credential-like)');
      expect(artifact!.text).toContain('".git-credentials" (credential-like)');
      expect(artifact!.text).not.toContain(SECRET);
      expect(artifact!.text).not.toMatch(/^diff --git a\/\.git\//m);
      expect(artifact!.text).not.toContain('[remote "origin"]');
      expect(context.store.byId(record.id)!.status).toBe('ACTIVE');
      const created = context.metadata.listAudit(context.ownerId).find((entry) => entry.action === 'workspace.checkpoint_created');
      expect(created).toMatchObject({ subjectId: record.id, details: { trigger: 'pre-expiry', artifactId: artifact!.artifactId, files: 2, skippedFiles: 2 } });
      // One checkpoint per workspace: a later pass before the deadline does not take another.
      await reap(context.service);
      expect(checkpoints(context, record.id)).toHaveLength(1);
    } finally {
      delete process.env.CHECKPOINT_RUNNER_ENV_SECRET;
    }
  });

  it('runs the capture in an offline, read-only helper when no executor is running', async () => {
    const context = fixture();
    seedWorkspace(context, 'b', 90_000);
    await reap(context.service);
    const helper = docker.helperRuns[0]!;
    expect(helper).toEqual(expect.arrayContaining(['--network', 'none', '--read-only']));
    expect(helper.find((arg) => arg.endsWith(':/workspace:ro'))).toBeDefined();
    expect(helper.join(' ')).not.toContain(SECRET);
  });

  it('takes no checkpoint while the wall TTL is far away, or when nothing changed', async () => {
    const context = fixture();
    const far = seedWorkspace(context, 'c', 3_600_000);
    const clean = seedWorkspace(context, 'd', 90_000, false);
    await reap(context.service);
    expect(checkpoints(context, far.id)).toEqual([]);
    expect(checkpoints(context, clean.id)).toEqual([]);
  });

  it('captures from the retained checkout at expiry when the deadline came with less notice', async () => {
    const context = fixture();
    // The runner was down, or the lifetime was shorter than the lead: the deadline already passed.
    const record = seedWorkspace(context, 'e', -1_000);
    await reap(context.service);
    expect(context.store.byId(record.id)!.status).toBe('EXPIRED_RECOVERABLE');
    const [artifact] = checkpoints(context, record.id);
    expect(artifact!.logicalName).toContain('-expiry-');
    expect(artifact!.text).toContain('+++ b/plan.md');
    expect(artifact!.text).not.toContain(SECRET);
  });

  it('retries a failed pre-expiry capture on the next pass', async () => {
    const context = fixture();
    const record = seedWorkspace(context, 'f', 90_000);
    docker.failNextCapture = true;
    await reap(context.service);
    expect(checkpoints(context, record.id)).toEqual([]);
    const failed = context.metadata.listAudit(context.ownerId).find((entry) => entry.action === 'workspace.checkpoint_failed');
    expect(failed).toMatchObject({ subjectId: record.id, details: { trigger: 'pre-expiry' } });
    await reap(context.service);
    expect(checkpoints(context, record.id)).toHaveLength(1);
  });
  it('takes a bounded drain checkpoint of uncommitted work in running executors on a graceful stop', async () => {
    const context = fixture();
    const busy = seedWorkspace(context, 'g', 3_600_000, true, 'chm-exec-busy');
    const clean = seedWorkspace(context, 'h', 3_600_000, false, 'chm-exec-clean');
    const stopped = seedWorkspace(context, 'i', 3_600_000, true, null);
    await context.service.stop();
    const [artifact, ...rest] = checkpoints(context, busy.id);
    expect(rest).toEqual([]);
    expect(artifact!.logicalName).toMatch(/^checkpoint-ws_g+-drain-\d{8}T\d{6}Z\.patch$/);
    expect(artifact!.text).toContain('+++ b/plan.md');
    expect(artifact!.text).toContain('# trigger: drain');
    expect(artifact!.text).not.toContain(SECRET);
    // A clean checkout stores nothing, and a workspace without a running executor is not started for it.
    expect(checkpoints(context, clean.id)).toEqual([]);
    expect(checkpoints(context, stopped.id)).toEqual([]);
    expect(docker.helperRuns).toEqual([]);
    expect(docker.executorRuns).toHaveLength(2);
    const created = context.metadata.listAudit(context.ownerId).filter((entry) => entry.action === 'workspace.checkpoint_created');
    expect(created).toEqual([expect.objectContaining({ subjectId: busy.id, details: expect.objectContaining({ trigger: 'drain' }) })]);
    expect(context.store.byId(busy.id)!.status).toBe('ACTIVE');
  });

  it('never holds the stop past the drain budget, and audits the captures it cut short', async () => {
    const context = fixture();
    const slow = seedWorkspace(context, 'j', 3_600_000, true, 'chm-exec-slow');
    docker.hangExecutorCaptures = true;
    const started = Date.now();
    await context.service.stop();
    expect(Date.now() - started).toBeLessThan(DRAIN_CHECKPOINT_BUDGET_MS + 2_000);
    expect(checkpoints(context, slow.id)).toEqual([]);
    const failed = context.metadata.listAudit(context.ownerId).find((entry) => entry.action === 'workspace.checkpoint_failed');
    expect(failed).toMatchObject({ subjectId: slow.id, details: { trigger: 'drain' } });
  }, 20_000);

  it('aborts a wall-TTL capture still running at stop within the same bound, and audits it as failed', async () => {
    const context = fixture();
    const pending = seedWorkspace(context, 'l', 90_000, true, 'chm-exec-pending');
    docker.hangExecutorCaptures = true;
    // The pre-expiry capture starts beside the reaper and is still pending when the stop begins.
    await (context.service as unknown as Internals).reapExpired.call(context.service);
    expect(docker.executorRuns).toHaveLength(1);
    const started = Date.now();
    await context.service.stop();
    expect(Date.now() - started).toBeLessThan(DRAIN_CHECKPOINT_BUDGET_MS + 2_000);
    expect(checkpoints(context, pending.id)).toEqual([]);
    const failed = context.metadata.listAudit(context.ownerId).filter((entry) => entry.action === 'workspace.checkpoint_failed');
    expect(failed).toEqual([expect.objectContaining({ subjectId: pending.id, details: expect.objectContaining({ trigger: 'pre-expiry' }) })]);
    // A capture the stop aborted is not retried, and the workspace already had its slot, so no drain capture ran.
    expect(docker.executorRuns).toHaveLength(1);
  }, 20_000);

  it('stores no second drain checkpoint when the checkout has not changed since the last one', async () => {
    const context = fixture();
    const record = seedWorkspace(context, 'm', 3_600_000, true, 'chm-exec-repeat');
    const restart = () => new WorkspaceService(context.config, context.store, context.metadata, undefined, undefined, context.artifacts);
    await context.service.stop();
    const [first] = checkpoints(context, record.id);
    expect(first).toBeDefined();
    // The next graceful stop finds the same uncommitted work.
    await restart().stop();
    expect(checkpoints(context, record.id)).toHaveLength(1);
    const unchanged = context.metadata.listAudit(context.ownerId).find((entry) => entry.action === 'workspace.checkpoint_unchanged');
    expect(unchanged).toMatchObject({ subjectId: record.id, details: { trigger: 'drain', artifactId: first!.artifactId } });
    // New work makes a new restore point.
    writeFileSync(join(context.jobsRoot, record.id, 'repo', 'plan.md'), 'more steps\n');
    await restart().stop();
    const after = checkpoints(context, record.id);
    expect(after).toHaveLength(2);
    expect(after.some((artifact) => artifact.text.includes('+more steps'))).toBe(true);
  });

  it('frees the checkpoint slot of a workspace that is gone', async () => {
    const context = fixture();
    const record = seedWorkspace(context, 'k', 90_000);
    await reap(context.service);
    const slots = (context.service as unknown as { checkpointed: Set<string> }).checkpointed;
    expect(slots.has(record.id)).toBe(true);
    context.store.update(record.id, { status: 'CLOSED' });
    await reap(context.service);
    expect(slots.has(record.id)).toBe(false);
  });
});
