import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, realpath, rm } from 'node:fs/promises';
import { HarnessError, type ExecutorNetworkProfile } from '@cloud-harness/contracts';
import { readVerifiedWorkspaceFile } from '../bounded-workspace-file-reader.js';
import { removeContainer, runDocker, type CommandResult } from '../docker-engine.js';
import { isSafeBindPath } from '../toolbox-runner.js';

/**
 * The lockfile install executor for coding workflows. A coding agent stays on `network-none` and never
 * installs anything; when the owner turns on AGENT_CODING_PACKAGE_INSTALL_ENABLED and the policy allows
 * each locked package, the runner installs the checkout's npm lockfile once, before the agent starts, in
 * a one-shot container on the `dependency-access` profile. The install is frozen to the lockfile
 * (`npm ci`), lifecycle scripts are off, and the container gets the checkout and nothing else: no
 * secrets, no Docker socket, no tools or cache mounts, and the executor hardening and resource bounds.
 * The workspace record's network profile is never changed.
 */

export const NPM_LOCKFILE = 'package-lock.json';
/** Larger lockfiles are refused rather than parsed; `files_read` also returns at most 1 MiB in one call. */
export const MAX_LOCKFILE_BYTES = 1_048_576;
export const MAX_LOCKED_PACKAGES = 5_000;
export const INSTALL_TIMEOUT_MS = 600_000;
const INSTALL_MAX_OUTPUT_BYTES = 262_144;
const CONTAINER_NAME = /^chm-install-[a-f0-9]{16}$/u;
const INSTANCE_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,128}$/u;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const SRI_SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/u;

export type LockedPackage = { name: string; version: string; registryHost: string };

export type LockfileAdmission =
  | { ok: true; packages: LockedPackage[] }
  | { ok: false; reason: string };

/**
 * Supply-chain admission for an npm lockfile. Every installed entry must be a registry tarball from an
 * allowed registry with a sha512 integrity hash, so `npm ci` can only fetch exactly what the lockfile
 * pins. Git, file, link and workspace entries, lockfile v1, and unpinned entries are refused.
 */
export function admitNpmLockfile(text: string, allowedRegistries: readonly string[]): LockfileAdmission {
  if (Buffer.byteLength(text) > MAX_LOCKFILE_BYTES) return { ok: false, reason: 'lockfile is too large' };
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'lockfile is not valid JSON' };
  }
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) return { ok: false, reason: 'lockfile is not an object' };
  const { lockfileVersion, packages } = lock as { lockfileVersion?: unknown; packages?: unknown };
  if (lockfileVersion !== 2 && lockfileVersion !== 3) return { ok: false, reason: 'lockfileVersion 2 or 3 is required' };
  if (packages === null || typeof packages !== 'object' || Array.isArray(packages)) return { ok: false, reason: 'lockfile has no packages map' };
  const registries = allowedRegistries.map((registry) => new URL(registry));
  const admitted: LockedPackage[] = [];
  const entries = Object.entries(packages as Record<string, unknown>);
  if (entries.length > MAX_LOCKED_PACKAGES + 1) return { ok: false, reason: 'lockfile has too many packages' };
  for (const [key, value] of entries) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, reason: 'lockfile entry is not an object' };
    const entry = value as { version?: unknown; resolved?: unknown; integrity?: unknown; link?: unknown; inBundle?: unknown; workspaces?: unknown };
    if (key === '') {
      if (entry.workspaces !== undefined) return { ok: false, reason: 'npm workspaces are not supported' };
      continue;
    }
    if (!key.startsWith('node_modules/')) return { ok: false, reason: 'lockfile names a package outside node_modules' };
    if (entry.link === true) return { ok: false, reason: 'linked packages are not supported' };
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (!NPM_NAME.test(name) || name.length > 200) return { ok: false, reason: 'lockfile names an invalid package' };
    // A bundled dependency ships inside its parent's verified tarball and has no source of its own.
    if (entry.inBundle === true) continue;
    if (typeof entry.version !== 'string' || entry.version.length > 128) return { ok: false, reason: `${name} has no pinned version` };
    if (typeof entry.resolved !== 'string' || typeof entry.integrity !== 'string') return { ok: false, reason: `${name} is not pinned to a registry tarball` };
    if (!SRI_SHA512.test(entry.integrity)) return { ok: false, reason: `${name} has no sha512 integrity` };
    let resolved: URL;
    try {
      resolved = new URL(entry.resolved);
    } catch {
      return { ok: false, reason: `${name} has an invalid source` };
    }
    const registry = registries.find((allowed) => resolved.origin === allowed.origin && resolved.pathname.startsWith(allowed.pathname)
      && resolved.username === '' && resolved.password === '');
    if (!registry || !resolved.pathname.endsWith('.tgz')) return { ok: false, reason: `${name} is not from an allowed registry` };
    admitted.push({ name, version: entry.version, registryHost: registry.hostname });
  }
  return { ok: true, packages: admitted };
}

/** npm installs from a shrinkwrap file in preference to the lockfile, so its presence refuses the install. */
export const NPM_SHRINKWRAP = 'npm-shrinkwrap.json';
/** Where both helpers mount the runner-created staging directory; nothing else ever mounts it. */
const STAGE_MOUNT = '/stage';
const STAGE_DIRECTORY = /^install-stage-[a-f0-9]{16}$/u;

/**
 * The fixed copy script, run with no network and the checkout mounted read-only. It refuses an
 * `npm-shrinkwrap.json` (npm would install from it instead of the lockfile) and copies `package.json` and
 * `package-lock.json` into the staging directory, opening each without following a link and refusing
 * anything but a regular file within the size cap. It runs as the executor user, so it can read files the
 * workspace tools wrote with owner-only permissions, which the runner may not be able to.
 */
export const NPM_LOCKFILE_STAGE_SCRIPT = `set -eu
stage=$1
if [ -e ${NPM_SHRINKWRAP} ] || [ -L ${NPM_SHRINKWRAP} ]; then
  echo '${NPM_SHRINKWRAP} is not supported; remove it to install from package-lock.json' >&2
  exit 64
fi
node -e '
const fs = require("fs");
const [stage, max] = [process.argv[1], Number(process.argv[2])];
for (const name of ["package.json", "package-lock.json"]) {
  let fd;
  try { fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch { process.stderr.write(name + " must be a regular file\\n"); process.exit(65); }
  const stats = fs.fstatSync(fd);
  if (!stats.isFile()) { process.stderr.write(name + " must be a regular file\\n"); process.exit(65); }
  const buffer = Buffer.alloc(max + 1);
  let length = 0;
  for (let read; length <= max && (read = fs.readSync(fd, buffer, length, buffer.length - length, length)) > 0;) length += read;
  if (length > max) { process.stderr.write(name + " is too large\\n"); process.exit(65); }
  fs.writeFileSync(stage + "/" + name, buffer.subarray(0, length), { flag: "wx", mode: 0o644 });
}
' "$stage" ${MAX_LOCKFILE_BYTES}
`;

/**
 * The fixed install script. It keeps `node_modules` out of the commit the runner makes later by adding
 * it to the clone's local exclude file, then runs a frozen, script-free install in the staging
 * directory, which holds only the copied `package.json` and the `package-lock.json` the runner admitted.
 * The staging directory is mounted into the two helpers and nowhere else, so neither the workspace
 * executor nor an agent sandbox can change the bytes npm reads; the staged lockfile must still match the
 * admitted SHA-256 before npm runs and after. No repository npm configuration is read: not the checkout's
 * `.npmrc`, and no parent `package.json` workspace declaration. User and global config each point at
 * their own empty, read-only file (npm refuses to load one file as both). The installed tree is then
 * moved into the checkout and the stage emptied, also when the install fails. Nothing in the script
 * comes from the repository, the agent or the workflow; the registry, the stage and the digest arrive as
 * positional arguments.
 */
export const NPM_LOCKFILE_INSTALL_SCRIPT = `set -eu
registry=$1
stage=$2
expected=$3
trap 'rm -rf "$stage/node_modules" "$stage/package.json" "$stage/package-lock.json"' EXIT
staged_digest() {
  node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"
}
check_lockfile() {
  if [ "$(staged_digest "$stage/package-lock.json")" != "$expected" ]; then
    echo 'package-lock.json changed after it was admitted' >&2
    exit 66
  fi
}
check_lockfile
mkdir -p .git/info /tmp/cloud-harness-home /tmp/npm-cache
grep -qxF /node_modules/ .git/info/exclude 2>/dev/null || printf '%s\\n' /node_modules/ >> .git/info/exclude
rm -f /tmp/cloud-harness-home/empty-user-npmrc /tmp/cloud-harness-home/empty-global-npmrc
: > /tmp/cloud-harness-home/empty-user-npmrc
: > /tmp/cloud-harness-home/empty-global-npmrc
chmod 0444 /tmp/cloud-harness-home/empty-user-npmrc /tmp/cloud-harness-home/empty-global-npmrc
checkout=$(pwd)
cd "$stage"
npm ci --ignore-scripts --no-audit --no-fund --workspaces=false \\
  --userconfig /tmp/cloud-harness-home/empty-user-npmrc --globalconfig /tmp/cloud-harness-home/empty-global-npmrc \\
  --registry "$registry"
cd "$checkout"
check_lockfile
rm -rf node_modules
if [ -d "$stage/node_modules" ]; then mv "$stage/node_modules" node_modules; fi
`;

type HelperSpec = {
  name: string;
  image: string;
  instanceId: string;
  workspaceId: string;
  /** Host path of the workspace job directory; only its `repo` subdirectory is mounted. */
  workspacePath: string;
  /** Host path of the runner-created staging directory, directly inside the workspace job directory. */
  stagePath: string;
};

export type InstallContainerSpec = HelperSpec & {
  registry: string;
  networkArgs: readonly string[];
  /** SHA-256 (hex) of the lockfile bytes the runner admitted; the staged copy must match it. */
  lockfileSha256: string;
};

export function installContainerName(): string {
  return `chm-install-${randomBytes(8).toString('hex')}`;
}

function helperMounts(spec: HelperSpec, checkout: 'readonly' | 'writable'): string[] {
  if (!CONTAINER_NAME.test(spec.name) || !INSTANCE_ID.test(spec.instanceId) || !WORKSPACE_ID.test(spec.workspaceId)) {
    throw new HarnessError('INTERNAL_ERROR', 'install container identity is invalid', 500, false);
  }
  const repo = `${spec.workspacePath}/repo`;
  const stage = spec.stagePath.slice(spec.workspacePath.length + 1);
  if (!isSafeBindPath(repo) || !isSafeBindPath(spec.stagePath) || !spec.stagePath.startsWith(`${spec.workspacePath}/`) || !STAGE_DIRECTORY.test(stage)) {
    throw new HarnessError('INTERNAL_ERROR', 'install mount is invalid', 500, false);
  }
  return [
    '--label', 'cloud-harness.managed=true',
    '--label', `cloud-harness.instance=${spec.instanceId}`,
    '--label', `cloud-harness.workspace=${spec.workspaceId}`,
    '--label', 'cloud-harness.role=coding-install',
    '--label', 'cloud-harness.ephemeral=true',
    '--user', '10001:10001', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--mount', `type=bind,source=${repo},target=/workspace${checkout === 'readonly' ? ',readonly' : ''}`,
    '--mount', `type=bind,source=${spec.stagePath},target=${STAGE_MOUNT}`,
    '--workdir', '/workspace'
  ];
}

/** The `docker run` arguments of the no-network helper that copies the manifests into the stage. */
export function npmStageContainerArgs(spec: HelperSpec): string[] {
  return [
    'run', '--rm', '--pull', 'never', '--name', spec.name,
    ...helperMounts(spec, 'readonly'),
    '--network', 'none',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m',
    '--pids-limit', '32', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--ulimit', 'nofile=256:256',
    '--env', 'HOME=/tmp',
    '--entrypoint', '/bin/sh',
    spec.image,
    '-c', NPM_LOCKFILE_STAGE_SCRIPT, 'coding-install-stage', STAGE_MOUNT
  ];
}

/** The complete `docker run` argument list for one install. Validated, so no value can inject an option. */
export function npmInstallContainerArgs(spec: InstallContainerSpec): string[] {
  const mounts = helperMounts(spec, 'writable');
  const registry = new URL(spec.registry);
  if ((registry.protocol !== 'https:' && registry.protocol !== 'http:') || registry.username || registry.password) {
    throw new HarnessError('INTERNAL_ERROR', 'install registry is invalid', 500, false);
  }
  if (!/^[a-f0-9]{64}$/u.test(spec.lockfileSha256)) {
    throw new HarnessError('INTERNAL_ERROR', 'install lockfile digest is invalid', 500, false);
  }
  return [
    'run', '--rm', '--pull', 'never', '--name', spec.name,
    ...mounts,
    ...spec.networkArgs,
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m', '--tmpfs', '/run:rw,nosuid,nodev,size=8m',
    '--pids-limit', '256', '--memory', '1g', '--memory-swap', '1g', '--cpus', '1', '--ulimit', 'nofile=1024:1024',
    // The environment is fixed: no secret, token or proxy credential is ever passed.
    '--env', 'HOME=/tmp/cloud-harness-home',
    '--env', 'npm_config_cache=/tmp/npm-cache',
    '--env', 'npm_config_ignore_scripts=true',
    '--env', 'npm_config_update_notifier=false',
    '--env', 'npm_config_fund=false',
    '--env', 'npm_config_audit=false',
    '--entrypoint', '/bin/sh',
    spec.image,
    '-c', NPM_LOCKFILE_INSTALL_SCRIPT, 'coding-install', registry.href, STAGE_MOUNT, spec.lockfileSha256
  ];
}

export type InstallNetwork = {
  ensureProfileReady(profile: ExecutorNetworkProfile): Promise<void>;
  dockerLaunchArgs(profile: ExecutorNetworkProfile): string[];
};

export type LockfileInstallOptions = {
  image: string;
  instanceId: string;
  network: InstallNetwork;
  registry: string;
  run?: (args: string[], options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal }) => Promise<CommandResult>;
  remove?: (name: string) => Promise<void>;
};

export type InstallResult = { ok: true; exitCode: 0 } | { ok: false; code: string; exitCode: number | null; output: string };

export type InstallTarget = {
  workspaceId: string;
  workspacePath: string;
  /**
   * Admits the staged lockfile bytes before anything is fetched; it throws to refuse them. The install
   * then runs only these bytes: their SHA-256 is handed to the install helper.
   */
  admit: (lockfile: Buffer) => void;
};

export class LockfileInstallExecutor {
  private readonly run: NonNullable<LockfileInstallOptions['run']>;
  private readonly remove: NonNullable<LockfileInstallOptions['remove']>;

  constructor(private readonly options: LockfileInstallOptions) {
    this.run = options.run ?? runDocker;
    this.remove = options.remove ?? removeContainer;
  }

  /**
   * Installs the checkout's lockfile. The dependency-access attestation runs first and a failure stops
   * the install with DEPENDENCY_EGRESS_UNAVAILABLE: egress is never silently downgraded or widened. A
   * no-network helper then copies the manifests into a staging directory beside the checkout, the runner
   * reads and admits the staged lockfile there, and the install helper runs `npm ci` on exactly those
   * bytes. The staging directory is removed afterwards; one left by a killed helper goes with the
   * workspace directory.
   */
  async install(target: InstallTarget, signal?: AbortSignal): Promise<InstallResult> {
    await this.options.network.ensureProfileReady('dependency-access');
    const stagePath = `${target.workspacePath}/install-stage-${randomBytes(8).toString('hex')}`;
    const identity = { image: this.options.image, instanceId: this.options.instanceId, workspaceId: target.workspaceId, workspacePath: target.workspacePath, stagePath };
    // Validates the paths before anything is created on the host.
    npmStageContainerArgs({ ...identity, name: installContainerName() });
    try {
      await mkdir(stagePath, { mode: 0o700 });
      // The helpers run as the executor user; no workspace container mounts this directory.
      await chmod(stagePath, 0o777);
    } catch (error) {
      throw new HarnessError('UNAVAILABLE', `install staging directory could not be created (${(error as Error).message})`.slice(0, 500), 503, true);
    }
    try {
      const staged = await this.helper(npmStageContainerArgs({ ...identity, name: installContainerName() }), signal);
      // The copy script exits 64 for a shrinkwrap and 65 for a manifest that is a link, not a regular file
      // or too large: the checkout is refused, not the install environment.
      if (staged) return staged.ok === false && (staged.exitCode === 64 || staged.exitCode === 65) ? { ...staged, code: 'LOCKFILE_REFUSED' } : staged;
      const lockfile = await readVerifiedWorkspaceFile(await realpath(stagePath), NPM_LOCKFILE, MAX_LOCKFILE_BYTES);
      target.admit(lockfile);
      const lockfileSha256 = createHash('sha256').update(lockfile).digest('hex');
      const installed = await this.helper(npmInstallContainerArgs({
        ...identity, name: installContainerName(), registry: this.options.registry,
        networkArgs: this.options.network.dockerLaunchArgs('dependency-access'), lockfileSha256
      }), signal);
      return installed ?? { ok: true, exitCode: 0 };
    } finally {
      // The helpers empty the stage; a stage a killed helper left is removed with the workspace directory.
      await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Runs one helper to completion and removes it by name; returns the failure, or undefined on success. */
  private async helper(args: string[], signal?: AbortSignal): Promise<InstallResult | undefined> {
    const name = args[args.indexOf('--name') + 1] as string;
    try {
      const result = await this.run(args, { timeoutMs: INSTALL_TIMEOUT_MS, maxBytes: INSTALL_MAX_OUTPUT_BYTES, ...(signal ? { signal } : {}) });
      if (result.exitCode === 0) return undefined;
      return { ok: false, code: 'CODING_INSTALL_FAILED', exitCode: result.exitCode, output: `${result.stdout}${result.stderr}`.slice(-4_000) };
    } finally {
      await this.remove(name);
    }
  }
}
