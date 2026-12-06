import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError } from '@cloud-harness/contracts';
import {
  admitNpmLockfile,
  installContainerName,
  LockfileInstallExecutor,
  NPM_LOCKFILE_INSTALL_SCRIPT,
  NPM_LOCKFILE_STAGE_SCRIPT,
  NPM_SHRINKWRAP,
  npmInstallContainerArgs,
  npmStageContainerArgs
} from '../src/agent-governance/install-executor.js';
import { isWindows, symlinksSupported } from './platform-support.js';

const REGISTRY = 'https://registry.npmjs.org/';
const integrity = (seed: string) => `sha512-${createHash('sha512').update(seed).digest('base64')}`;

function lockfile(packages: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ name: 'app', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', dependencies: {} }, ...packages }, ...extra });
}

const entry = (name: string, version = '1.0.0') => ({
  version, resolved: `${REGISTRY}${name}/-/${name.split('/').pop()}-${version}.tgz`, integrity: integrity(name)
});

describe('npm lockfile admission', () => {
  it('admits registry tarballs pinned with sha512 integrity', () => {
    const admitted = admitNpmLockfile(lockfile({
      'node_modules/left-pad': entry('left-pad'),
      'node_modules/@scope/util': entry('@scope/util', '2.1.0'),
      'node_modules/left-pad/node_modules/bundled': { version: '1.0.0', inBundle: true }
    }), [REGISTRY]);
    expect(admitted).toEqual({
      ok: true,
      packages: [
        { name: 'left-pad', version: '1.0.0', registryHost: 'registry.npmjs.org' },
        { name: '@scope/util', version: '2.1.0', registryHost: 'registry.npmjs.org' }
      ]
    });
  });

  it.each([
    ['a git dependency', { 'node_modules/x': { version: '1.0.0', resolved: 'git+ssh://git@github.com/a/x.git#abc', integrity: integrity('x') } }],
    ['a file dependency', { 'node_modules/x': { version: '1.0.0', resolved: 'file:../x', integrity: integrity('x') } }],
    ['a link', { 'node_modules/x': { link: true, resolved: 'packages/x' } }],
    ['another registry', { 'node_modules/x': { ...entry('x'), resolved: 'https://evil.example.com/x/-/x-1.0.0.tgz' } }],
    ['credentials in the URL', { 'node_modules/x': { ...entry('x'), resolved: 'https://user:pw@registry.npmjs.org/x/-/x-1.0.0.tgz' } }],
    ['a sha1 integrity', { 'node_modules/x': { ...entry('x'), integrity: 'sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=' } }],
    ['a missing integrity', { 'node_modules/x': { version: '1.0.0', resolved: `${REGISTRY}x/-/x-1.0.0.tgz` } }],
    ['an unpinned entry', { 'node_modules/x': {} }],
    ['a workspace package', { 'packages/x': { version: '1.0.0' } }],
    ['an invalid name', { 'node_modules/X Y': entry('x') }]
  ])('refuses %s', (_label, packages) => {
    expect(admitNpmLockfile(lockfile(packages), [REGISTRY]).ok).toBe(false);
  });

  it('refuses lockfile v1, workspaces and malformed input', () => {
    expect(admitNpmLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: {} }), [REGISTRY]).ok).toBe(false);
    expect(admitNpmLockfile(lockfile({}, {}).replace('"dependencies":{}', '"workspaces":["packages/*"]'), [REGISTRY]).ok).toBe(false);
    expect(admitNpmLockfile('{', [REGISTRY]).ok).toBe(false);
    expect(admitNpmLockfile('[]', [REGISTRY]).ok).toBe(false);
    expect(admitNpmLockfile(' '.repeat(1_048_577), [REGISTRY]).ok).toBe(false);
  });
});

describe('install containers', () => {
  const workspacePath = '/var/lib/cloud-harness/jobs/ws_abc';
  const digest = 'a'.repeat(64);
  const spec = {
    name: installContainerName(), image: 'executor:test', instanceId: 'instance-1', workspaceId: 'ws_abc',
    workspacePath, stagePath: `${workspacePath}/install-stage-0123456789abcdef`, registry: REGISTRY,
    networkArgs: ['--network', 'cloud-harness-dependency-access', '--dns', '8.8.8.8'], lockfileSha256: digest
  };
  const mounts = (args: string[]) => args.filter((arg, index) => args[index - 1] === '--mount');

  it('mounts the checkout and the private stage and runs a frozen, script-free install under the executor hardening', () => {
    const args = npmInstallContainerArgs(spec);
    const joined = args.join(' ');
    expect(args.slice(0, 2)).toEqual(['run', '--rm']);
    expect(args.filter((arg) => arg === '--volume' || arg === '-v')).toEqual([]);
    expect(mounts(args)).toEqual([`type=bind,source=${workspacePath}/repo,target=/workspace`, `type=bind,source=${spec.stagePath},target=/stage`]);
    expect(joined).toContain('--network cloud-harness-dependency-access');
    for (const hardening of ['--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--user 10001:10001', '--pids-limit 256', '--memory 1g']) {
      expect(joined).toContain(hardening);
    }
    expect(joined).not.toMatch(/docker\.sock|--privileged|--env-file|TOKEN|SECRET|--cap-add/u);
    expect(args).toContain('npm_config_ignore_scripts=true');
    expect(NPM_LOCKFILE_INSTALL_SCRIPT).toContain('npm ci --ignore-scripts');
    expect(NPM_LOCKFILE_INSTALL_SCRIPT).toContain('/node_modules/');
    // npm refuses to load one file as both the user and the global config, so each has its own empty file.
    const userconfig = /--userconfig (\S+)/u.exec(NPM_LOCKFILE_INSTALL_SCRIPT)?.[1];
    const globalconfig = /--globalconfig (\S+)/u.exec(NPM_LOCKFILE_INSTALL_SCRIPT)?.[1];
    expect(userconfig).toBeDefined();
    expect(globalconfig).toBeDefined();
    expect(userconfig).not.toBe(globalconfig);
    for (const file of [userconfig, globalconfig]) expect(NPM_LOCKFILE_INSTALL_SCRIPT).toContain(`: > ${file}\n`);
    // The registry, the stage and the admitted digest are positional arguments to a fixed script.
    expect(args.slice(-6)).toEqual(['-c', NPM_LOCKFILE_INSTALL_SCRIPT, 'coding-install', REGISTRY, '/stage', digest]);
  });

  it('copies the manifests with no network and a read-only checkout', () => {
    const args = npmStageContainerArgs(spec);
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args.filter((arg) => arg === '--network')).toHaveLength(1);
    expect(mounts(args)).toEqual([`type=bind,source=${workspacePath}/repo,target=/workspace,readonly`, `type=bind,source=${spec.stagePath},target=/stage`]);
    for (const hardening of ['--read-only', '--cap-drop', 'ALL', '--user', '10001:10001']) expect(args).toContain(hardening);
    expect(args.slice(-4)).toEqual(['-c', NPM_LOCKFILE_STAGE_SCRIPT, 'coding-install-stage', '/stage']);
  });

  it('rejects identities, paths and digests that could inject options or mount anything else', () => {
    expect(() => npmInstallContainerArgs({ ...spec, name: 'other' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, workspaceId: 'ws_a,b' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, workspacePath: 'relative/path', stagePath: 'relative/path/install-stage-0123456789abcdef' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, workspacePath: '/jobs/a,readonly=false', stagePath: '/jobs/a,readonly=false/install-stage-0123456789abcdef' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, registry: 'https://user:pw@registry.npmjs.org/' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, lockfileSha256: '--rm' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, lockfileSha256: '' })).toThrow(HarnessError);
    // The stage must be a fresh install-stage directory directly inside this workspace's job directory.
    for (const stagePath of [`${workspacePath}/repo`, `${workspacePath}/install-stage-x`, '/var/lib/cloud-harness/jobs/ws_other/install-stage-0123456789abcdef', `${workspacePath}/a/install-stage-0123456789abcdef`]) {
      expect(() => npmInstallContainerArgs({ ...spec, stagePath }), stagePath).toThrow(HarnessError);
      expect(() => npmStageContainerArgs({ ...spec, stagePath }), stagePath).toThrow(HarnessError);
    }
  });
});

describe('LockfileInstallExecutor', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  /** A workspace job directory whose checkout holds `lock`, and a Docker double that plays the copy helper. */
  function setup(lock: string, installExit = 0) {
    const workspacePath = mkdtempSync(join(tmpdir(), 'cloud-harness-install-'));
    roots.push(workspacePath);
    mkdirSync(join(workspacePath, 'repo'));
    writeFileSync(join(workspacePath, 'repo', 'package.json'), '{}');
    writeFileSync(join(workspacePath, 'repo', 'package-lock.json'), lock);
    const run = vi.fn(async (args: string[]) => {
      const stage = args.find((arg) => arg.endsWith(',target=/stage'))!.split(',')[1]!.slice('source='.length);
      if (args.includes('coding-install-stage')) {
        for (const name of ['package.json', 'package-lock.json']) writeFileSync(join(stage, name), readFileSync(join(workspacePath, 'repo', name)));
        return { stdout: '', stderr: '', exitCode: 0, truncated: false };
      }
      return { stdout: '', stderr: installExit ? 'npm ERR! integrity' : '', exitCode: installExit, truncated: false };
    });
    return { target: { workspaceId: 'ws_abc', workspacePath }, run };
  }

  it('attests dependency-access first and fails closed when it is unavailable', async () => {
    const { target, run } = setup('{}');
    const executor = new LockfileInstallExecutor({
      image: 'executor:test', instanceId: 'i', registry: REGISTRY, run, remove: vi.fn(async () => undefined),
      network: {
        ensureProfileReady: async () => { throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', 'no attestation', 503, false); },
        dockerLaunchArgs: () => ['--network', 'none']
      }
    });
    const admit = vi.fn();
    await expect(executor.install({ ...target, admit })).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    expect(run).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  });

  it('admits the staged lockfile, installs exactly its digest on the dependency-access profile, and removes both helpers and the stage', async () => {
    const lock = lockfile({});
    const { target, run } = setup(lock, 1);
    const remove = vi.fn(async (_name: string) => undefined);
    const profiles: string[] = [];
    const executor = new LockfileInstallExecutor({
      image: 'executor:test', instanceId: 'i', registry: REGISTRY, run, remove,
      network: {
        ensureProfileReady: async (profile) => { profiles.push(profile); },
        dockerLaunchArgs: (profile) => { profiles.push(profile); return ['--network', 'deps']; }
      }
    });
    const admitted: string[] = [];
    expect(await executor.install({ ...target, admit: (bytes) => { admitted.push(bytes.toString('utf8')); } })).toMatchObject({ ok: false, code: 'CODING_INSTALL_FAILED', exitCode: 1 });
    expect(admitted).toEqual([lock]);
    expect(profiles).toEqual(['dependency-access', 'dependency-access']);
    const [copy, install] = run.mock.calls.map((call) => call[0]);
    expect(copy).toContain('coding-install-stage');
    expect(install!.at(-1)).toBe(createHash('sha256').update(lock).digest('hex'));
    expect(remove.mock.calls.map((call) => call[0])).toEqual([copy, install].map((args) => args![args!.indexOf('--name') + 1]));
    expect(readdirSync(target.workspacePath)).toEqual(['repo']);
  });

  it('runs no install when the admission refuses the staged bytes, and reports a refused checkout apart from a failed install', async () => {
    const { target, run } = setup('{}');
    const executor = new LockfileInstallExecutor({
      image: 'executor:test', instanceId: 'i', registry: REGISTRY, run, remove: vi.fn(async () => undefined),
      network: { ensureProfileReady: async () => undefined, dockerLaunchArgs: () => ['--network', 'deps'] }
    });
    await expect(executor.install({ ...target, admit: () => { throw new HarnessError('CONFLICT', 'refused', 409, false); } })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(readdirSync(target.workspacePath)).toEqual(['repo']);
    run.mockImplementationOnce(async () => ({ stdout: '', stderr: 'package-lock.json must be a regular file', exitCode: 65, truncated: false }));
    expect(await executor.install({ ...target, admit: vi.fn() })).toMatchObject({ ok: false, code: 'LOCKFILE_REFUSED', exitCode: 65 });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

/**
 * Both scripts themselves, run with the host's node and npm against a dependency-free checkout (nothing
 * is fetched). A dependency in the lockfile is not needed to show which configuration npm reads.
 */
const npmAvailable = !isWindows && spawnSync('npm', ['--version'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!npmAvailable)('the npm lockfile stage and install scripts', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function checkout(): { root: string; stage: string } {
    const job = mkdtempSync(join(tmpdir(), 'cloud-harness-install-script-'));
    roots.push(job);
    const root = join(job, 'repo');
    const stage = join(job, 'install-stage-0123456789abcdef');
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(stage);
    const manifest = { name: 'app', version: '1.0.0', engines: { node: '<1' } };
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': manifest } }));
    return { root, stage };
  }

  const sh = (root: string, args: string[]) => spawnSync('sh', ['-c', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(root, '.home') }, timeout: 120_000
  });
  const stageRun = (root: string, stage: string) => sh(root, [NPM_LOCKFILE_STAGE_SCRIPT, 'coding-install-stage', stage]);
  const installRun = (root: string, stage: string, digest: string) => sh(root, [NPM_LOCKFILE_INSTALL_SCRIPT, 'coding-install', REGISTRY, stage, digest]);
  const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

  it('stages copies, ignores the checkout .npmrc, installs and empties the stage', () => {
    const { root, stage } = checkout();
    // Read by npm, this would fail the install: the manifest's engines do not match any Node version.
    writeFileSync(join(root, '.npmrc'), 'engine-strict=true\n');
    const staged = stageRun(root, stage);
    expect(staged.status, staged.stderr).toBe(0);
    expect(readdirSync(stage).sort()).toEqual(['package-lock.json', 'package.json']);
    const result = installRun(root, stage, sha256(join(root, 'package-lock.json')));
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(stage)).toEqual([]);
    expect(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').split('\n')).toContain('/node_modules/');
  });

  it('installs only the lockfile bytes the runner admitted', () => {
    const { root, stage } = checkout();
    expect(stageRun(root, stage).status).toBe(0);
    const admitted = sha256(join(stage, 'package-lock.json'));
    // A staged lockfile that no longer matches the admitted bytes is refused before npm runs.
    writeFileSync(join(stage, 'package-lock.json'), readFileSync(join(stage, 'package-lock.json'), 'utf8').replace('"app"', '"app" '));
    const refused = installRun(root, stage, admitted);
    expect(refused.status).toBe(66);
    expect(refused.stderr).toContain('package-lock.json changed after it was admitted');
    expect(readdirSync(stage)).toEqual([]);
    expect(existsSync(join(root, 'node_modules'))).toBe(false);
  });

  it('refuses a checkout with an npm-shrinkwrap.json before copying anything', () => {
    const { root, stage } = checkout();
    writeFileSync(join(root, NPM_SHRINKWRAP), '{}');
    const result = stageRun(root, stage);
    expect(result.status).toBe(64);
    expect(result.stderr).toContain('npm-shrinkwrap.json is not supported');
    expect(readdirSync(stage)).toEqual([]);
  });

  it('copies a manifest the runner cannot read in place, as long as the copying user can', () => {
    const { root, stage } = checkout();
    chmodSync(join(root, 'package-lock.json'), 0o600);
    expect(stageRun(root, stage).status).toBe(0);
    expect(readFileSync(join(stage, 'package-lock.json'))).toEqual(readFileSync(join(root, 'package-lock.json')));
  });

  it.skipIf(!symlinksSupported)('refuses a symlinked manifest and a manifest that is not a regular file', () => {
    const { root, stage } = checkout();
    writeFileSync(join(root, 'other.json'), readFileSync(join(root, 'package-lock.json')));
    rmSync(join(root, 'package-lock.json'));
    symlinkSync('other.json', join(root, 'package-lock.json'));
    const linked = stageRun(root, stage);
    expect(linked.status).toBe(65);
    expect(linked.stderr).toContain('package-lock.json must be a regular file');
    rmSync(join(root, 'package-lock.json'));
    mkdirSync(join(root, 'package-lock.json'));
    rmSync(join(stage, 'package.json'));
    expect(stageRun(root, stage).status).toBe(65);
  });
});
