import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError } from '@cloud-harness/contracts';
import {
  admitNpmLockfile,
  installContainerName,
  LockfileInstallExecutor,
  NPM_INSTALL_STAGE,
  NPM_LOCKFILE_INSTALL_SCRIPT,
  NPM_SHRINKWRAP,
  npmInstallContainerArgs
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

describe('install container', () => {
  const spec = {
    name: installContainerName(), image: 'executor:test', instanceId: 'instance-1', workspaceId: 'ws_abc',
    workspacePath: '/var/lib/cloud-harness/jobs/ws_abc', registry: REGISTRY,
    networkArgs: ['--network', 'cloud-harness-dependency-access', '--dns', '8.8.8.8']
  };

  it('mounts only the checkout and runs a frozen, script-free install under the executor hardening', () => {
    const args = npmInstallContainerArgs(spec);
    const joined = args.join(' ');
    expect(args.slice(0, 2)).toEqual(['run', '--rm']);
    expect(args.filter((arg) => arg === '--mount' || arg === '--volume' || arg === '-v')).toEqual(['--mount']);
    expect(args).toContain(`type=bind,source=${spec.workspacePath}/repo,target=/workspace`);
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
    // The registry is a positional argument to a fixed script, never part of the script text.
    expect(args.slice(-4)).toEqual(['-c', NPM_LOCKFILE_INSTALL_SCRIPT, 'coding-install', REGISTRY]);
  });

  it('rejects identities and paths that could inject options', () => {
    expect(() => npmInstallContainerArgs({ ...spec, name: 'other' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, workspaceId: 'ws_a,b' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, workspacePath: 'relative/path' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, workspacePath: '/jobs/a,readonly=false' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, registry: 'https://user:pw@registry.npmjs.org/' })).toThrow(HarnessError);
    expect(() => npmInstallContainerArgs({ ...spec, lockfileSha256: '--rm' })).toThrow(HarnessError);
  });

  it('passes the admitted lockfile digest as a positional argument after the registry', () => {
    const digest = 'a'.repeat(64);
    expect(npmInstallContainerArgs({ ...spec, lockfileSha256: digest }).slice(-5)).toEqual(['-c', NPM_LOCKFILE_INSTALL_SCRIPT, 'coding-install', REGISTRY, digest]);
  });
});

describe('LockfileInstallExecutor', () => {
  const target = { workspaceId: 'ws_abc', workspacePath: '/var/lib/cloud-harness/jobs/ws_abc' };

  it('attests dependency-access first and fails closed when it is unavailable', async () => {
    const run = vi.fn();
    const executor = new LockfileInstallExecutor({
      image: 'executor:test', instanceId: 'i', registry: REGISTRY, run, remove: vi.fn(async () => undefined),
      network: {
        ensureProfileReady: async () => { throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', 'no attestation', 503, false); },
        dockerLaunchArgs: () => ['--network', 'none']
      }
    });
    await expect(executor.install(target)).rejects.toMatchObject({ code: 'DEPENDENCY_EGRESS_UNAVAILABLE' });
    expect(run).not.toHaveBeenCalled();
  });

  it('runs one container on the dependency-access profile and removes it by name', async () => {
    const run = vi.fn(async () => ({ stdout: '', stderr: 'npm ERR! integrity', exitCode: 1, truncated: false }));
    const remove = vi.fn(async () => undefined);
    const profiles: string[] = [];
    const executor = new LockfileInstallExecutor({
      image: 'executor:test', instanceId: 'i', registry: REGISTRY, run, remove,
      network: {
        ensureProfileReady: async (profile) => { profiles.push(profile); },
        dockerLaunchArgs: (profile) => { profiles.push(profile); return ['--network', 'deps']; }
      }
    });
    expect(await executor.install(target)).toMatchObject({ ok: false, code: 'CODING_INSTALL_FAILED', exitCode: 1 });
    expect(profiles).toEqual(['dependency-access', 'dependency-access']);
    const args = run.mock.calls[0]?.[0] as string[];
    expect(remove).toHaveBeenCalledWith(args[args.indexOf('--name') + 1]);
  });
});

/**
 * The install script itself, run with the host's npm against a dependency-free checkout (nothing is
 * fetched). A dependency in the lockfile is not needed to show which configuration npm reads.
 */
const npmAvailable = !isWindows && spawnSync('npm', ['--version'], { encoding: 'utf8' }).status === 0;

describe.skipIf(!npmAvailable)('the npm lockfile install script', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function checkout(): string {
    const root = mkdtempSync(join(tmpdir(), 'cloud-harness-install-script-'));
    roots.push(root);
    mkdirSync(join(root, '.git'));
    const manifest = { name: 'app', version: '1.0.0', engines: { node: '<1' } };
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': manifest } }));
    return root;
  }

  const run = (root: string, ...extra: string[]) => spawnSync('sh', ['-c', NPM_LOCKFILE_INSTALL_SCRIPT, 'coding-install', REGISTRY, ...extra], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: join(root, '.home') }, timeout: 120_000
  });

  it('ignores the checkout .npmrc, installs from a staged copy and removes the stage', () => {
    const root = checkout();
    // Read by npm, this would fail the install: the manifest's engines do not match any Node version.
    writeFileSync(join(root, '.npmrc'), 'engine-strict=true\n');
    const result = run(root);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, NPM_INSTALL_STAGE))).toBe(false);
    expect(readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8').split('\n')).toEqual(expect.arrayContaining(['/node_modules/', `/${NPM_INSTALL_STAGE}/`]));
  });

  it('installs only the lockfile bytes the runner admitted', () => {
    const root = checkout();
    const admitted = createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex');
    const installed = run(root, admitted);
    expect(installed.status, installed.stderr).toBe(0);
    // A lockfile swapped on the shared mount after its admission is refused before npm runs.
    writeFileSync(join(root, 'package-lock.json'), readFileSync(join(root, 'package-lock.json'), 'utf8').replace('"app"', '"app" '));
    const refused = run(root, admitted);
    expect(refused.status).toBe(66);
    expect(refused.stderr).toContain('package-lock.json changed after it was admitted');
    expect(existsSync(join(root, NPM_INSTALL_STAGE))).toBe(false);
  });

  it('refuses a checkout with an npm-shrinkwrap.json before npm runs', () => {
    const root = checkout();
    writeFileSync(join(root, NPM_SHRINKWRAP), '{}');
    const result = run(root);
    expect(result.status).toBe(64);
    expect(result.stderr).toContain('npm-shrinkwrap.json is not supported');
    expect(existsSync(join(root, NPM_INSTALL_STAGE))).toBe(false);
  });

  it.skipIf(!symlinksSupported)('refuses a symlinked package.json', () => {
    const root = checkout();
    writeFileSync(join(root, 'other.json'), readFileSync(join(root, 'package.json')));
    rmSync(join(root, 'package.json'));
    symlinkSync('other.json', join(root, 'package.json'));
    expect(run(root).status).toBe(65);
  });
});
