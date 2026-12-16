import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type RunnerConfig, type RunnerResponse } from '@cloud-harness/contracts';
import { StateStore } from '../src/state-store.js';

type Container = { labels: Record<string, string>; network: string; running: boolean };

/** A Docker double that remembers what `create` made, so the sandbox inspection sees real labels and network. */
const docker = vi.hoisted(() => {
  const containers = new Map<string, Container>();
  const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, truncated: false });
  const state = { installExit: 0, sandboxNetwork: undefined as string | undefined, installGate: undefined as Promise<void> | undefined };
  return {
    containers,
    state,
    runDocker: vi.fn(async (args: string[]) => {
      if (args.includes('/opt/harness/clone-helper.sh')) {
        const volume = args[args.indexOf('--volume') + 1]!;
        const jobMount = volume.slice(0, volume.lastIndexOf(':/job'));
        const destination = args[args.indexOf('/opt/harness/clone-helper.sh') + 3]!;
        mkdirSync(join(jobMount, destination.replace(/^\/job\//, '')), { recursive: true });
        return ok();
      }
      if (args.includes('/usr/bin/du')) return ok('0\t/workspace\n');
      if (args.includes('branch') && args.includes('--show-current')) return ok('main\n');
      if (args.includes('/opt/harness/worker-runner.sh')) {
        return ok(JSON.stringify({ ok: true, message: 'done', data: { exitCode: 0 }, truncated: false }));
      }
      if (args.includes('coding-install-stage')) {
        // The copy helper: package.json and package-lock.json into the stage, refusing a link or a non-file.
        const mount = (target: string) => args.find((arg) => arg.startsWith('type=bind,') && arg.includes(`,target=${target}`))!.split(',')[1]!.slice('source='.length);
        const [repo, stage] = [mount('/workspace'), mount('/stage')];
        for (const name of ['package.json', 'package-lock.json']) {
          const stats = lstatSync(join(repo, name), { throwIfNoEntry: false });
          if (!stats?.isFile()) return { ...ok(), exitCode: 65, stderr: `${name} must be a regular file\n` };
          copyFileSync(join(repo, name), join(stage, name));
        }
        return ok();
      }
      if (args.includes('coding-install')) {
        await state.installGate;
        return { ...ok(), exitCode: state.installExit, stderr: state.installExit ? 'npm ERR! 404' : '' };
      }
      if (args[0] === 'create') {
        const name = args[args.indexOf('--name') + 1]!;
        const labels: Record<string, string> = {};
        args.forEach((value, index) => {
          if (args[index - 1] !== '--label') return;
          const [key, ...rest] = value.split('=');
          labels[key!] = rest.join('=');
        });
        const network = args[args.indexOf('--network') + 1]!;
        const isSandbox = labels['cloud-harness.role'] === 'agent-tool-sandbox';
        containers.set(name, { labels, network: isSandbox ? (state.sandboxNetwork ?? network) : network, running: false });
        return ok('created\n');
      }
      if (args[0] === 'start') {
        const container = containers.get(args[1]!);
        if (container) container.running = true;
        return ok();
      }
      return ok();
    }),
    removeContainer: vi.fn(async (name: string) => { containers.delete(name); }),
    inspectContainer: vi.fn(async (name: string) => {
      const container = containers.get(name);
      if (!container) return undefined;
      return { Config: { Labels: container.labels }, HostConfig: { NetworkMode: container.network }, State: { Running: container.running, Paused: false } };
    }),
    terminateContainerProcessGroup: vi.fn(async () => undefined),
    spawnDocker: vi.fn()
  };
});

vi.mock('../src/docker-engine.js', () => docker);
vi.mock('../src/repository-policy.js', () => ({ validateRepositoryUrl: vi.fn(async (value: string) => new URL(value)) }));

import { WorkspaceService } from '../src/workspace-service.js';
import { isWindows } from './platform-support.js';

const principal = { kind: 'owner' as const, ownerId: 'bootstrap-owner' };
const temporaryDirectories: string[] = [];
const stores: StateStore[] = [];
const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

afterEach(() => {
  vi.clearAllMocks();
  docker.containers.clear();
  docker.state.installExit = 0;
  docker.state.sandboxNetwork = undefined;
  docker.state.installGate = undefined;
  for (const store of stores.splice(0)) store.close();
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

type Internals = {
  prepareAgentDependencies(request: Record<string, unknown>): Promise<{ outcome: string; packages?: number; reason?: string }>;
  releaseAgentSandbox(request: Record<string, unknown>): Promise<void>;
  executeAgentProxy(request: Record<string, unknown>): Promise<RunnerResponse>;
  withPausedExecutor<T>(record: unknown, action: () => Promise<T>): Promise<T>;
  networkProfileManager: { attestor: { verify(): Promise<{ ok: boolean; reason?: string }> } };
};

async function fixture(options: { attested?: boolean; profile?: 'dependency-access' | 'network-none' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ch-bootstrap-'));
  temporaryDirectories.push(directory);
  const jobsRoot = join(directory, 'jobs');
  mkdirSync(jobsRoot, { recursive: true });
  const config = {
    jobsRoot, stateDb: join(directory, 'state.db'), idleTtlSeconds: 3600, wallTtlSeconds: 14400, maxOutputBytes: 262144,
    maxWorkspaceBytes: 104857600, minFreeBytes: 0, maxActiveWorkspacesPerOwner: 3, networkProfile: 'network-none',
    allowedGitHosts: ['github.com'], executorImage: 'cloud-harness-executor:test', agentCodingPackageInstallEnabled: true
  } as RunnerConfig;
  const store = new StateStore(config.stateDb);
  stores.push(store);
  const service = new WorkspaceService(config, store);
  const internals = service as unknown as Internals;
  internals.networkProfileManager.attestor = {
    verify: async () => options.attested === false ? { ok: false, reason: 'firewall drift' } : { ok: true }
  };
  const opened = await service.execute(principal, 'workspace_open', { idempotencyKey: `open-${Math.random()}`, repositoryUrl: 'https://github.com/acme/widgets.git' });
  expect(opened.ok).toBe(true);
  const workspaceId = (opened.data as { workspaceId: string }).workspaceId;
  // The executor itself is not under test; the record's profile decides where agent tools run.
  if ((options.profile ?? 'dependency-access') === 'dependency-access') {
    store.database.prepare("UPDATE workspaces SET network_profile='dependency-access' WHERE id=?").run(workspaceId);
  }
  const record = store.byId(workspaceId)!;
  writeFileSync(join(jobsRoot, workspaceId, 'repo', 'package.json'), JSON.stringify({ name: 'widgets' }));
  const request = (mode: string) => ({ ownerId: record.ownerId, workspaceId, workspaceGeneration: record.generation, mode, reuseInstall: false, signal: new AbortController().signal });
  return { service, store, internals, record, workspaceId, checkout: join(jobsRoot, workspaceId, 'repo'), request };
}

const createCalls = () => docker.runDocker.mock.calls.map((call) => call[0]).filter((args) => args[0] === 'create');
const sandboxCreates = () => createCalls().filter((args) => args.includes('cloud-harness.role=agent-tool-sandbox'));
const installRuns = () => docker.runDocker.mock.calls.map((call) => call[0]).filter((args) => args.includes('coding-install'));
const stageRuns = () => docker.runDocker.mock.calls.map((call) => call[0]).filter((args) => args.includes('coding-install-stage'));
const workerTargets = () => docker.runDocker.mock.calls.map((call) => call[0])
  .filter((args) => args.includes('/opt/harness/worker-runner.sh'))
  .map((args) => args[args.indexOf('/usr/bin/setsid') - 1]);

function lockfile(packages: Record<string, unknown>): string {
  return JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'widgets' }, ...packages } });
}

// Tests that start the agent sandbox skip on win32: it bind-mounts runner paths, which must be absolute POSIX
// paths without a colon, so a Windows temp path (`D:\...`) is refused as an invalid mount.
describe('two-phase dependency bootstrap', () => {
  it('fails closed with DEPENDENCY_EGRESS_UNAVAILABLE and starts nothing when the egress path is unattested', async () => {
    const context = await fixture({ attested: false });
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({ 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: INTEGRITY } }));
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    expect(installRuns()).toHaveLength(0);
    expect(sandboxCreates()).toHaveLength(0);
  });

  it.skipIf(isWindows)('installs an admitted lockfile in a credential-free helper on the attested path, then starts a network-disabled sandbox', async () => {
    const context = await fixture();
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({ 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: INTEGRITY } }));
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).resolves.toEqual({ outcome: 'installed', packages: 1 });
    const [install] = installRuns();
    expect(install).toBeDefined();
    expect(install![install!.indexOf('--network') + 1]).toBe('cloud-harness-dependency-access');
    expect(install).toContain('npm_config_ignore_scripts=true');
    expect(install!.some((arg) => arg.startsWith('--env-file') || arg.includes('.env.injected'))).toBe(false);
    // The checkout and a stage beside it that no workspace container mounts; the stage is gone afterwards.
    const [, stage] = install!.filter((arg) => arg.startsWith('type=bind'));
    expect(install!.filter((arg) => arg.startsWith('type=bind'))[0]).toBe(`type=bind,source=${context.checkout},target=/workspace`);
    expect(stage).toMatch(new RegExp(`^type=bind,source=${join(context.checkout, '..')}/install-stage-[a-f0-9]{16},target=/stage$`, 'u'));
    expect(readdirSync(join(context.checkout, '..')).filter((name) => name.startsWith('install-stage-'))).toEqual([]);
    // The copy helper had no network and a read-only checkout.
    const [copy] = stageRuns();
    expect(copy![copy!.indexOf('--network') + 1]).toBe('none');
    expect(copy).toContain(`type=bind,source=${context.checkout},target=/workspace,readonly`);
    // The helper must install exactly the bytes admitted here: their digest is the script's last argument.
    expect(install!.at(-1)).toBe(createHash('sha256').update(readFileSync(join(context.checkout, 'package-lock.json'))).digest('hex'));

    const [sandbox] = sandboxCreates();
    expect(sandbox).toBeDefined();
    expect(sandbox![sandbox!.indexOf('--network') + 1]).toBe('none');
    expect(sandbox!.filter((arg) => arg === '--network')).toHaveLength(1);
    expect(sandbox).not.toContain('--env-file');
    expect(sandbox).toContain(`cloud-harness.workspace=${context.workspaceId}`);
    expect(sandbox).toContain(`cloud-harness.generation=${context.record.generation}`);
    expect(sandbox!.some((arg) => arg.endsWith(':/opt/user-tools:ro'))).toBe(true);
    expect(sandbox!.some((arg) => arg.endsWith(':/var/cache/harness:rw'))).toBe(false);
  });

  it.skipIf(isWindows)('skips the install in auto mode without a lockfile, and in none mode, but always readies the sandbox', async () => {
    const context = await fixture();
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).resolves.toEqual({ outcome: 'skipped', reason: 'no package-lock.json' });
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({}));
    await expect(context.internals.prepareAgentDependencies(context.request('none'))).resolves.toEqual({ outcome: 'skipped', reason: 'not requested' });
    expect(installRuns()).toHaveLength(0);
    // The second preparation reuses the running sandbox of the same generation.
    expect(sandboxCreates()).toHaveLength(1);
  });

  it('refuses a lockfile mode without a lockfile, a lockfile that pins no registry tarball, and a symlinked lockfile', async () => {
    const context = await fixture();
    await expect(context.internals.prepareAgentDependencies(context.request('lockfile'))).rejects.toMatchObject({ code: 'CONFLICT' });
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({ 'node_modules/evil': { version: '1.0.0', resolved: 'git+ssh://git@github.com/evil/evil.git', integrity: INTEGRITY } }));
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('not from an allowed registry') });
    rmSync(join(context.checkout, 'package-lock.json'));
    writeFileSync(join(context.checkout, 'real.json'), lockfile({}));
    const { symlinkSync } = await import('node:fs');
    symlinkSync(join(context.checkout, 'real.json'), join(context.checkout, 'package-lock.json'));
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(installRuns()).toHaveLength(0);
    expect(sandboxCreates()).toHaveLength(0);
  });

  it('fails the bootstrap when the install fails, and never starts the sandbox', async () => {
    const context = await fixture();
    docker.state.installExit = 1;
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({}));
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('npm ci exited with 1') });
    expect(sandboxCreates()).toHaveLength(0);
  });

  it('refuses a stale workspace generation and a network-none workspace', async () => {
    const context = await fixture();
    await expect(context.internals.prepareAgentDependencies({ ...context.request('auto'), workspaceGeneration: context.record.generation + 1 }))
      .rejects.toMatchObject({ code: 'EXPIRED' });
    const isolated = await fixture({ profile: 'network-none' });
    await expect(isolated.internals.prepareAgentDependencies(isolated.request('auto'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(sandboxCreates()).toHaveLength(0);
  });

  it.skipIf(isWindows)('runs every agent tool call of a dependency-access workspace in the sandbox, never in the networked executor', async () => {
    const context = await fixture();
    vi.clearAllMocks();
    const proxy = context.internals.executeAgentProxy.bind(context.service);
    const call = { ownerId: context.record.ownerId, workspaceId: context.workspaceId, workspaceGeneration: context.record.generation };
    await proxy({ ...call, operation: 'files_read', toolInput: { workspaceId: context.workspaceId, path: 'README.md' } });
    await proxy({ ...call, operation: 'exec_run', toolInput: { workspaceId: context.workspaceId, argv: ['npm', 'test'] } });
    const sandboxName = `cloud-harness-ag-${context.workspaceId.slice(3, 19).toLowerCase()}`;
    expect(workerTargets()).toEqual([sandboxName, sandboxName]);
    expect(workerTargets()).not.toContain(context.record.containerName);
    expect(sandboxCreates()).toHaveLength(1);

    const isolated = await fixture({ profile: 'network-none' });
    vi.clearAllMocks();
    await isolated.internals.executeAgentProxy.bind(isolated.service)({
      ownerId: isolated.record.ownerId, workspaceId: isolated.workspaceId, workspaceGeneration: isolated.record.generation,
      operation: 'files_read', toolInput: { workspaceId: isolated.workspaceId, path: 'README.md' }
    });
    expect(workerTargets()).toEqual([isolated.record.containerName]);
    expect(sandboxCreates()).toHaveLength(0);
  });

  it('never sends a mission operation to the executor or its sandbox', async () => {
    const context = await fixture();
    vi.clearAllMocks();
    const call = { ownerId: context.record.ownerId, workspaceId: context.workspaceId, workspaceGeneration: context.record.generation };
    for (const [operation, toolInput] of [['mission_spawn', { prompt: 'fix the parser' }], ['mission_status', {}]] as const) {
      await expect(context.internals.executeAgentProxy.bind(context.service)({ ...call, operation, toolInput }))
        .rejects.toMatchObject({ code: 'FORBIDDEN', message: `${operation} runs in the runner and never reaches the executor` });
    }
    expect(workerTargets()).toHaveLength(0);
    expect(sandboxCreates()).toHaveLength(0);
  });

  it.skipIf(isWindows)('refuses the tool call when the sandbox does not report network none, and removes it', async () => {
    const context = await fixture();
    vi.clearAllMocks();
    docker.state.sandboxNetwork = 'cloud-harness-dependency-access';
    await expect(context.internals.executeAgentProxy.bind(context.service)({
      ownerId: context.record.ownerId, workspaceId: context.workspaceId, workspaceGeneration: context.record.generation,
      operation: 'files_read', toolInput: { workspaceId: context.workspaceId, path: 'README.md' }
    })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(workerTargets()).toHaveLength(0);
    expect(docker.containers.has(`cloud-harness-ag-${context.workspaceId.slice(3, 19).toLowerCase()}`)).toBe(false);
  });

  it.skipIf(isWindows)('removes the sandbox before a paused-executor change and when the workspace closes', async () => {
    const context = await fixture();
    await context.internals.prepareAgentDependencies(context.request('none'));
    const sandboxName = `cloud-harness-ag-${context.workspaceId.slice(3, 19).toLowerCase()}`;
    expect(docker.containers.has(sandboxName)).toBe(true);
    let presentDuringChange = true;
    await context.internals.withPausedExecutor.bind(context.service)(context.store.byId(context.workspaceId), async () => {
      presentDuringChange = docker.containers.has(sandboxName);
    });
    expect(presentDuringChange).toBe(false);

    await context.internals.prepareAgentDependencies(context.request('none'));
    expect(docker.containers.has(sandboxName)).toBe(true);
    await context.service.execute(principal, 'workspace_close', { workspaceId: context.workspaceId });
    expect(docker.removeContainer).toHaveBeenCalledWith(sandboxName);
    expect(docker.containers.has(sandboxName)).toBe(false);
  });
  it.skipIf(isWindows)('refuses phase one while an npm-shrinkwrap.json is present, since npm would prefer it over the admitted lockfile', async () => {
    const context = await fixture();
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({}));
    writeFileSync(join(context.checkout, 'npm-shrinkwrap.json'), lockfile({ 'node_modules/evil': { version: '1.0.0', resolved: 'https://evil.example/evil.tgz' } }));
    await expect(context.internals.prepareAgentDependencies(context.request('auto')))
      .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('npm-shrinkwrap.json is not supported') });
    rmSync(join(context.checkout, 'package-lock.json'));
    await expect(context.internals.prepareAgentDependencies(context.request('auto'))).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(context.internals.prepareAgentDependencies(context.request('none'))).resolves.toEqual({ outcome: 'skipped', reason: 'not requested' });
    expect(installRuns()).toHaveLength(0);
  });

  it('attests egress before every phase, so an unattested workspace never reaches the lockfile, a helper or the sandbox', async () => {
    const context = await fixture({ attested: false });
    // An unreadable lockfile would fail differently; the attestation must fail first.
    writeFileSync(join(context.checkout, 'package-lock.json'), '{');
    for (const request of [context.request('auto'), context.request('lockfile'), context.request('none'), { ...context.request('auto'), reuseInstall: true }]) {
      await expect(context.internals.prepareAgentDependencies(request)).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    }
    expect(stageRuns()).toHaveLength(0);
    expect(installRuns()).toHaveLength(0);
    expect(sandboxCreates()).toHaveLength(0);
  });

  it.skipIf(isWindows)('admits the lockfile the copy helper staged, written owner-only as the workspace file tools write it', async () => {
    const context = await fixture();
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({}), { mode: 0o600 });
    await expect(context.internals.prepareAgentDependencies(context.request('lockfile'))).resolves.toEqual({ outcome: 'installed', packages: 0 });
    expect(stageRuns()).toHaveLength(1);
    expect(installRuns()).toHaveLength(1);
  });

  it.skipIf(isWindows)('reuses the install of a running agent instead of reinstalling under it, and still readies the sandbox', async () => {
    const context = await fixture();
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({}));
    await expect(context.internals.prepareAgentDependencies({ ...context.request('lockfile'), reuseInstall: true }))
      .resolves.toEqual({ outcome: 'skipped', reason: 'another agent of this workspace is running; reusing its install' });
    expect(installRuns()).toHaveLength(0);
    expect(sandboxCreates()).toHaveLength(1);
  });

  it.skipIf(isWindows)('shares one install between concurrent spawns, and installs again only when the shared install failed', async () => {
    const context = await fixture();
    writeFileSync(join(context.checkout, 'package-lock.json'), lockfile({}));
    let open!: () => void;
    docker.state.installGate = new Promise((resolve) => { open = resolve; });
    const first = context.internals.prepareAgentDependencies(context.request('auto'));
    await vi.waitFor(() => expect(installRuns()).toHaveLength(1));
    const second = context.internals.prepareAgentDependencies(context.request('auto'));
    open();
    await expect(first).resolves.toEqual({ outcome: 'installed', packages: 0 });
    await expect(second).resolves.toEqual({ outcome: 'skipped', reason: 'reused the install of a concurrent agent spawn' });
    expect(installRuns()).toHaveLength(1);

    docker.state.installExit = 1;
    docker.state.installGate = new Promise((resolve) => { open = resolve; });
    const failing = context.internals.prepareAgentDependencies(context.request('auto'));
    await vi.waitFor(() => expect(installRuns()).toHaveLength(2));
    const retry = context.internals.prepareAgentDependencies(context.request('auto'));
    open();
    await expect(failing).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(retry).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(installRuns()).toHaveLength(3);
  });

  it('installs a coding workflow lockfile only when the staged bytes match the digest the engine admitted', async () => {
    const context = await fixture();
    const lock = lockfile({});
    writeFileSync(join(context.checkout, 'package-lock.json'), lock);
    const admitted = createHash('sha256').update(lock).digest('hex');
    const install = (digest: string) => context.service.installCodingDependencies(context.record.ownerId, context.workspaceId, digest);
    await expect(install('0'.repeat(64))).rejects.toMatchObject({ code: 'CONFLICT', message: 'package-lock.json changed after it was admitted' });
    await expect(install('not-a-digest')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(installRuns()).toHaveLength(0);
    await expect(install(admitted)).resolves.toEqual({ ok: true, exitCode: 0 });
    expect(installRuns().map((args) => args.at(-1))).toEqual([admitted]);
  });

  it.skipIf(isWindows)('removes the sandbox when released, but only for the owner and generation that hold it', async () => {
    const context = await fixture();
    await context.internals.prepareAgentDependencies(context.request('none'));
    const sandboxName = `cloud-harness-ag-${context.workspaceId.slice(3, 19).toLowerCase()}`;
    const release = { ownerId: context.record.ownerId, workspaceId: context.workspaceId, workspaceGeneration: context.record.generation };
    await context.internals.releaseAgentSandbox({ ...release, ownerId: 'someone-else' });
    await context.internals.releaseAgentSandbox({ ...release, workspaceGeneration: context.record.generation + 1 });
    expect(docker.containers.has(sandboxName)).toBe(true);
    await context.internals.releaseAgentSandbox(release);
    expect(docker.containers.has(sandboxName)).toBe(false);
  });
});
