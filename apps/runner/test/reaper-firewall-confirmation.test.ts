import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerConfig } from '@cloud-harness/contracts';

type DockerResult = { stdout: string; stderr: string; exitCode: number; truncated: boolean };

/** A Docker host with no containers: the reaper's sweeps and quarantine removals all succeed. */
const docker = vi.hoisted(() => ({
  runDocker: vi.fn(async (): Promise<DockerResult> => ({ stdout: '', stderr: '', exitCode: 0, truncated: false })),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  inspectNetwork: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined),
  spawnDocker: vi.fn()
}));

vi.mock('../src/docker-engine.js', () => docker);

import type { FirewallAttestationResult } from '../src/host-firewall-attestor.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import { WorkspaceService } from '../src/workspace-service.js';

const temporaryDirectories: string[] = [];
const openStores: StateStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of openStores.splice(0)) {
    try { store.close(); } catch { /* already closed */ }
  }
  for (const path of temporaryDirectories.splice(0)) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* already removed */ }
  }
});

type ReaperHandle = {
  reapExpired: () => Promise<void>;
  networkProfileManager: { checkAttestation: () => Promise<FirewallAttestationResult> };
};

/** A service holding one ACTIVE dependency-access workspace, attested by `results` in order. */
function setup(results: Array<FirewallAttestationResult | Error>) {
  const directory = mkdtempSync(join(tmpdir(), 'ch-reaper-attestation-'));
  temporaryDirectories.push(directory);
  const jobsRoot = join(directory, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const config = {
    jobsRoot,
    stateDb: join(directory, 'state.db'),
    executorImage: 'cloud-harness-executor:local',
    idleTtlSeconds: 300,
    wallTtlSeconds: 900,
    reaperIntervalSeconds: 30,
    packagesEnabled: false,
    maxOutputBytes: 262_144,
    packagesRoot: join(directory, 'packages'),
    packagesBuildTimeoutMs: 600_000
  } as RunnerConfig;
  const store = new StateStore(config.stateDb);
  openStores.push(store);
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'reaper-owner' });
  const id = `ws_${'a'.repeat(24)}`;
  mkdirSync(join(jobsRoot, id, 'repo'), { recursive: true });
  const now = Date.now();
  const record: WorkspaceRecord = {
    id,
    ownerId,
    idempotencyKey: `idemp-${id}`,
    repositoryUrl: 'https://github.com/example/repo.git',
    repositoryRef: 'main',
    containerName: null,
    workspacePath: join(jobsRoot, id),
    status: 'ACTIVE',
    networkProfile: 'dependency-access',
    createdAt: now,
    lastActivityAt: now,
    expiresAt: now + 3_600_000,
    hardExpiresAt: now + 14_400_000,
    gitAuthorName: null,
    gitAuthorEmail: null,
    generation: 1,
    error: null
  };
  store.create(record);
  const service = new WorkspaceService(config, store) as unknown as ReaperHandle;
  const queue = [...results];
  const checkAttestation = vi.fn(async (): Promise<FirewallAttestationResult> => {
    const next = queue.shift() ?? { ok: true };
    if (next instanceof Error) throw next;
    return next;
  });
  service.networkProfileManager.checkAttestation = checkAttestation;
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  return { service, store, id, checkAttestation };
}

const timeout: FirewallAttestationResult = { ok: false, reason: 'host firewall attestation error: Docker operation timed out', observed: false };
const drift: FirewallAttestationResult = { ok: false, reason: 'egress chain must end with terminal REJECT or DROP' };

describe('reaper firewall attestation confirmation', () => {
  it('does not quarantine when an unobserved attestation is followed by a good one', async () => {
    const { service, store, id, checkAttestation } = setup([timeout, { ok: true }]);
    await service.reapExpired();
    expect(checkAttestation).toHaveBeenCalledTimes(2);
    expect(store.byId(id)?.status).toBe('ACTIVE');
  });

  it('quarantines when the confirmation attestation is also unobserved, naming both attempts', async () => {
    const { service, store, id, checkAttestation } = setup([timeout, { ...timeout, reason: 'host firewall probe failed (exit code 125): daemon busy' }]);
    await service.reapExpired();
    expect(checkAttestation).toHaveBeenCalledTimes(2);
    const record = store.byId(id);
    expect(record?.status).toBe('NETWORK_QUARANTINED');
    expect(record?.error).toContain('daemon busy');
    expect(record?.error).toContain('first attempt: host firewall attestation error: Docker operation timed out');
  });

  it('quarantines on the first probe for an observed violation, without a confirmation probe', async () => {
    const { service, store, id, checkAttestation } = setup([drift, { ok: true }]);
    await service.reapExpired();
    expect(checkAttestation).toHaveBeenCalledTimes(1);
    const record = store.byId(id);
    expect(record?.status).toBe('NETWORK_QUARANTINED');
    expect(record?.error).toBe(`host firewall policy drift detected: ${drift.reason}`);
  });

  it('quarantines when the confirmation finds an observed violation after an unobserved first attempt', async () => {
    const { service, store, id } = setup([timeout, drift]);
    await service.reapExpired();
    const record = store.byId(id);
    expect(record?.status).toBe('NETWORK_QUARANTINED');
    expect(record?.error).toContain(drift.reason);
  });

  it('treats a thrown attestation as unobserved and confirms it once', async () => {
    const { service, store, id, checkAttestation } = setup([new Error('spawn docker ENOENT'), { ok: true }]);
    await service.reapExpired();
    expect(checkAttestation).toHaveBeenCalledTimes(2);
    expect(store.byId(id)?.status).toBe('ACTIVE');
  });
});
