import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunnerConfig } from '@cloud-harness/contracts';
import { ArtifactStore } from '../src/artifact-store.js';
import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import { WorkspaceService } from '../src/workspace-service.js';
import { isWindows } from './platform-support.js';

/**
 * Docker is not mocked here: the real `runDocker` spawns a fake `docker` program that runs the real
 * worker on the helper's mounted checkout, so a checkpoint response meets the actual stdout byte cap the
 * runner reads every worker response under.
 */

const workerModule = resolve(import.meta.dirname, '../../../worker/harness-worker.mjs');
const temporaryDirectories: string[] = [];
const closers: Array<() => void> = [];
const originalPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = originalPath;
  for (const close of closers.splice(0)) {
    try { close(); } catch { /* already closed */ }
  }
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function installFakeDocker(directory: string): void {
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const script = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('/usr/bin/du')) { process.stdout.write('0\\t/workspace\\n'); process.exit(0); }
if (args[0] !== 'run' || !args.includes('/opt/harness/worker-runner.sh')) process.exit(0);
const volume = args[args.indexOf('--volume') + 1];
process.env.CH_WORKSPACE_ROOT = volume.slice(0, volume.indexOf(':/workspace'));
let stdin = '';
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', async () => {
  const request = JSON.parse(stdin);
  const { executeWorkerRequest } = await import(${JSON.stringify(workerModule)});
  process.stdout.write(JSON.stringify(await executeWorkerRequest(request.operation, request.input)));
});
`;
  writeFileSync(join(bin, 'docker'), script);
  chmodSync(join(bin, 'docker'), 0o755);
  process.env.PATH = `${bin}${delimiter}${originalPath ?? ''}`;
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args
], { cwd, stdio: 'pipe' }).toString();

describe.skipIf(isWindows)('emergency checkpoint under the worker output cap', () => {
  it('skips the files past the cap and still stores the checkpoint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-checkpoint-cap-'));
    temporaryDirectories.push(directory);
    installFakeDocker(directory);
    const jobsRoot = join(directory, 'jobs');
    const config = {
      jobsRoot, stateDb: join(directory, 'state.db'), idleTtlSeconds: 300, wallTtlSeconds: 900, recoverableGraceSeconds: 3600,
      reaperIntervalSeconds: 60, maxOutputBytes: 262144, maxWorkspaceBytes: 104857600, maxArtifactBytes: 16777216,
      minFreeBytes: 1048576, maxActiveWorkspacesPerOwner: 3, lifecycleEnvironmentKeys: [], networkProfile: 'network-none',
      allowedGitHosts: ['github.com'], executorImage: 'cloud-harness-executor:test'
    } as RunnerConfig;
    const store = new StateStore(config.stateDb, { maxActiveWorkspacesPerOwner: 3 });
    const metadata = new MetadataStore(config.stateDb, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    const artifacts = new ArtifactStore(store.database, {
      root: join(directory, 'artifacts'), maxArtifactBytes: 16777216, maxPrincipalBytes: 134217728, defaultRetentionMs: 86400000, maxRetentionMs: 2592000000
    });
    closers.push(() => metadata.database.close(), () => store.close());
    const ownerId = store.resolvePrincipal({ kind: 'external', issuer: 'https://access.example.com', subject: 'operator' });
    const service = new WorkspaceService(config, store, metadata, undefined, undefined, artifacts);

    const id = 'ws_capcapcapcapcapcapcapca';
    const repo = join(jobsRoot, id, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '--quiet', '--initial-branch=main');
    writeFileSync(join(repo, 'README.md'), '# repo\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '--quiet', '-m', 'initial');
    // Eight text files, each under the per-file limit, whose patch together passes the default output cap.
    for (let index = 0; index < 8; index += 1) {
      writeFileSync(join(repo, `module-${index}.ts`), `export const value = "${'a'.repeat(80)}";\n`.repeat(2_000));
    }
    const now = Date.now();
    const record: WorkspaceRecord = {
      id, ownerId, idempotencyKey: `seed-${id}`, repositoryUrl: 'https://github.com/example/repo.git', repositoryRef: 'main',
      containerName: null, workspacePath: join(jobsRoot, id), status: 'ACTIVE', networkProfile: 'network-none',
      createdAt: now - 600_000, lastActivityAt: now, expiresAt: now + 90_000, hardExpiresAt: now + 90_000,
      gitAuthorName: null, gitAuthorEmail: null, generation: 1, error: null, idleTtlSeconds: 300
    };
    store.create(record);

    const internals = service as unknown as { reapExpired: () => Promise<void>; settleCheckpoints: () => Promise<void> };
    await internals.reapExpired.call(service);
    await internals.settleCheckpoints.call(service);

    const audit = metadata.listAudit(ownerId);
    expect(audit.find((entry) => entry.action === 'workspace.checkpoint_failed')).toBeUndefined();
    const created = audit.find((entry) => entry.action === 'workspace.checkpoint_created');
    const details = created?.details as { files: number; skippedFiles: number; artifactId: string };
    expect(details.files).toBeGreaterThan(0);
    expect(details.skippedFiles).toBeGreaterThan(0);
    expect(details.files + details.skippedFiles).toBe(8);
    const text = artifacts.readPayload(ownerId, details.artifactId).content.toString('utf8');
    expect(text).toContain('(total-limit)');
    expect(text).toContain('+++ b/module-0.ts');
  }, 60_000);
});
