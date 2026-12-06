import { randomBytes } from 'node:crypto';
import { chmod, mkdir, realpath, rm } from 'node:fs/promises';
import { isAbsolute, normalize, sep } from 'node:path';
import { HarnessError } from '@cloud-harness/contracts';
import { z } from 'zod';
import { readVerifiedWorkspaceFile } from './bounded-workspace-file-reader.js';
import { removeContainer, runDocker, type CommandResult } from './docker-engine.js';
import { isSafeBindPath } from './toolbox-runner.js';

/**
 * Host-side reads of checkout files the runner may not open itself. The workspace tools write files
 * owner-only as the executor user, so a runner that is neither root nor that user gets EACCES on them.
 * Such a file is read by a one-shot helper that runs as the executor user with no network, the checkout
 * mounted read-only and a private staging directory beside it. The helper applies the same checks as the
 * runner's own reader (no link is followed, only a regular file within the size cap, the resolved path
 * stays inside the checkout, and the opened inode is the one the path names) and copies each admitted
 * file into the stage, where the runner reads it with its own verified reader. Nothing in the script
 * comes from the repository or the caller; the paths arrive as positional arguments.
 */

/** Per-file outcome the copy script reports, in request order. */
export const EXECUTOR_FILE_STATUSES = ['ok', 'missing', 'link', 'not-regular', 'too-large', 'outside', 'changed', 'denied'] as const;
export type ExecutorFileStatus = (typeof EXECUTOR_FILE_STATUSES)[number];
export type ExecutorFileRead = { path: string; status: ExecutorFileStatus; content?: Buffer };

export const MAX_EXECUTOR_FILE_PATHS = 16;
const MAX_PATH_LENGTH = 4_096;
const READ_TIMEOUT_MS = 60_000;
const READ_MAX_OUTPUT_BYTES = 65_536;
const CHECKOUT_MOUNT = '/checkout';
const STAGE_MOUNT = '/stage';
const CONTAINER_NAME = /^chm-read-[a-f0-9]{16}$/u;
const STAGE_DIRECTORY = /^read-stage-[a-f0-9]{16}$/u;
const INSTANCE_ID = /^[A-Za-z0-9._-]{1,128}$/u;
const WORKSPACE_ID = /^ws_[A-Za-z0-9_-]{1,128}$/u;

/**
 * The fixed copy script. It runs in the read-only checkout and writes each admitted file to
 * `<stage>/<index>`, then prints one JSON array of statuses. Copying is streamed, so the helper's memory
 * does not grow with the size cap; a file that grows past the cap while it is read is removed from the
 * stage and reported as too large.
 */
export const EXECUTOR_FILE_READ_SCRIPT = `set -eu
stage=$1
max=$2
shift 2
exec node -e '
const fs = require("fs");
const path = require("path");
const [stage, maxText, ...names] = process.argv.slice(1);
const max = Number(maxText);
const root = fs.realpathSync(process.cwd());
const inside = (candidate) => candidate.startsWith(root + path.sep);
const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const statuses = names.map((name, index) => {
  const requested = path.resolve(root, name);
  if (!inside(requested)) return "outside";
  let fd;
  try { fd = fs.openSync(requested, flags); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "missing";
    if (error.code === "ELOOP") return "link";
    if (error.code === "EACCES" || error.code === "EPERM") return "denied";
    throw error;
  }
  try {
    const descriptor = fs.fstatSync(fd);
    if (!descriptor.isFile()) return "not-regular";
    if (descriptor.size > max) return "too-large";
    let actual;
    try { actual = fs.realpathSync(requested); } catch { return "missing"; }
    if (!inside(actual)) return "outside";
    const named = fs.lstatSync(actual);
    if (!named.isFile() || named.dev !== descriptor.dev || named.ino !== descriptor.ino) return "changed";
    const target = path.join(stage, String(index));
    const out = fs.openSync(target, "wx", 0o644);
    const chunk = Buffer.alloc(65536);
    let total = 0;
    try {
      for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
        total += read;
        if (total > max) break;
        fs.writeSync(out, chunk, 0, read);
      }
    } finally { fs.closeSync(out); }
    if (total > max) { fs.rmSync(target, { force: true }); return "too-large"; }
    return "ok";
  } finally { fs.closeSync(fd); }
});
process.stdout.write(JSON.stringify(statuses));
' -- "$stage" "$max" "$@"
`;

type ReadHelperSpec = {
  name: string;
  image: string;
  instanceId: string;
  workspaceId: string;
  /** Canonical host path of the checkout to read; mounted read-only and nothing above it. */
  checkoutPath: string;
  /** Host path of the runner-created staging directory, directly inside the workspace job directory. */
  stagePath: string;
  maxBytes: number;
  paths: readonly string[];
};

export function executorFileReadContainerName(): string {
  return `chm-read-${randomBytes(8).toString('hex')}`;
}

/** A checkout-relative path the script may receive: no absolute path and no parent step. */
function isRelativeCheckoutPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH || path.includes('\0') || isAbsolute(path)) return false;
  const normalized = normalize(path);
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith(`..${sep}`);
}

/** The complete `docker run` argument list for one read helper. Validated, so no value can inject an option. */
export function executorFileReadContainerArgs(spec: ReadHelperSpec): string[] {
  if (!CONTAINER_NAME.test(spec.name) || !INSTANCE_ID.test(spec.instanceId) || !WORKSPACE_ID.test(spec.workspaceId)) {
    throw new HarnessError('INTERNAL_ERROR', 'read helper identity is invalid', 500, false);
  }
  const jobDirectory = spec.stagePath.slice(0, spec.stagePath.lastIndexOf('/'));
  const stage = spec.stagePath.slice(jobDirectory.length + 1);
  const treeRoot = `${jobDirectory}/repo`;
  if (!isSafeBindPath(spec.checkoutPath) || !isSafeBindPath(spec.stagePath) || !STAGE_DIRECTORY.test(stage)
    || (spec.checkoutPath !== treeRoot && !spec.checkoutPath.startsWith(`${treeRoot}/`))) {
    throw new HarnessError('INTERNAL_ERROR', 'read helper mount is invalid', 500, false);
  }
  if (!Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 1) throw new HarnessError('INTERNAL_ERROR', 'read helper size cap is invalid', 500, false);
  if (spec.paths.length === 0 || spec.paths.length > MAX_EXECUTOR_FILE_PATHS || !spec.paths.every(isRelativeCheckoutPath)) {
    throw new HarnessError('INVALID_INPUT', 'path must identify a workspace file', 400, false);
  }
  return [
    'run', '--rm', '--pull', 'never', '--name', spec.name,
    '--label', 'cloud-harness.managed=true',
    '--label', `cloud-harness.instance=${spec.instanceId}`,
    '--label', `cloud-harness.workspace=${spec.workspaceId}`,
    '--label', 'cloud-harness.role=executor-file-read',
    '--label', 'cloud-harness.ephemeral=true',
    '--user', '10001:10001', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--network', 'none',
    '--mount', `type=bind,source=${spec.checkoutPath},target=${CHECKOUT_MOUNT},readonly`,
    '--mount', `type=bind,source=${spec.stagePath},target=${STAGE_MOUNT}`,
    '--workdir', CHECKOUT_MOUNT,
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m',
    '--pids-limit', '32', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--ulimit', 'nofile=256:256',
    '--env', 'HOME=/tmp',
    '--entrypoint', '/bin/sh',
    spec.image,
    '-c', EXECUTOR_FILE_READ_SCRIPT, 'executor-file-read', STAGE_MOUNT, String(spec.maxBytes), ...spec.paths
  ];
}

const StatusesSchema = z.array(z.enum(EXECUTOR_FILE_STATUSES));

export type ExecutorFileReaderOptions = {
  image: string;
  instanceId: string;
  run?: (args: string[], options: { timeoutMs: number; maxBytes: number; signal?: AbortSignal }) => Promise<CommandResult>;
  remove?: (name: string) => Promise<void>;
};

export type ExecutorFileReadTarget = {
  workspaceId: string;
  /** Host path of the workspace job directory; the stage is created directly inside it. */
  workspacePath: string;
  /** Canonical host path of the checkout, as the runner verified it. */
  checkoutPath: string;
  paths: readonly string[];
  maxBytes: number;
};

export class ExecutorFileReader {
  private readonly run: NonNullable<ExecutorFileReaderOptions['run']>;
  private readonly remove: NonNullable<ExecutorFileReaderOptions['remove']>;

  constructor(private readonly options: ExecutorFileReaderOptions) {
    this.run = options.run ?? runDocker;
    this.remove = options.remove ?? removeContainer;
  }

  /**
   * Reads checkout files as the executor user. Returns one entry per path, in order, with the content of
   * each admitted file. A helper that cannot run or reports anything malformed is UNAVAILABLE; the stage
   * is removed in every case.
   */
  async read(target: ExecutorFileReadTarget, signal?: AbortSignal): Promise<ExecutorFileRead[]> {
    const jobDirectory = await realpath(target.workspacePath);
    const stagePath = `${jobDirectory}/read-stage-${randomBytes(8).toString('hex')}`;
    const name = executorFileReadContainerName();
    const args = executorFileReadContainerArgs({
      name, image: this.options.image, instanceId: this.options.instanceId, workspaceId: target.workspaceId,
      checkoutPath: target.checkoutPath, stagePath, maxBytes: target.maxBytes, paths: target.paths
    });
    try {
      await mkdir(stagePath, { mode: 0o700 });
      // The helper runs as the executor user; no workspace container mounts this directory.
      await chmod(stagePath, 0o777);
    } catch (error) {
      await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
      // The system message names the host job directory; return only the error code to the client.
      const code = typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code : 'unknown';
      throw new HarnessError('UNAVAILABLE', `read staging directory could not be created (${code})`, 503, true);
    }
    try {
      let result: CommandResult;
      try {
        result = await this.run(args, { timeoutMs: READ_TIMEOUT_MS, maxBytes: READ_MAX_OUTPUT_BYTES, ...(signal ? { signal } : {}) });
      } finally {
        await this.remove(name).catch(() => undefined);
      }
      if (result.exitCode !== 0 || result.truncated) {
        throw new HarnessError('UNAVAILABLE', 'the workspace file could not be read as the workspace user', 503, true);
      }
      let statuses: ExecutorFileStatus[];
      try {
        statuses = StatusesSchema.parse(JSON.parse(result.stdout));
      } catch {
        throw new HarnessError('UNAVAILABLE', 'the workspace file read helper returned an invalid result', 503, true);
      }
      if (statuses.length !== target.paths.length) {
        throw new HarnessError('UNAVAILABLE', 'the workspace file read helper returned an invalid result', 503, true);
      }
      const stage = await realpath(stagePath);
      const reads: ExecutorFileRead[] = [];
      for (const [index, status] of statuses.entries()) {
        const path = target.paths[index] as string;
        reads.push(status === 'ok' ? { path, status, content: await readVerifiedWorkspaceFile(stage, String(index), target.maxBytes) } : { path, status });
      }
      return reads;
    } finally {
      await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * The error an artifact read reports for a helper status, matching what the runner's own reader reports
 * for the same condition. A file the executor user cannot read either is FORBIDDEN, never NOT_FOUND.
 */
export function executorFileReadError(status: Exclude<ExecutorFileStatus, 'ok'>): HarnessError {
  switch (status) {
    case 'missing':
    case 'link':
    case 'outside':
      return new HarnessError('NOT_FOUND', 'artifact source not found', 404, false);
    case 'not-regular':
      return new HarnessError('INVALID_INPUT', 'artifact source must be a regular file', 400, false);
    case 'too-large':
      return new HarnessError('LIMIT_EXCEEDED', 'artifact exceeds per-artifact quota', 413, false);
    case 'changed':
      return new HarnessError('INVALID_INPUT', 'artifact source changed during validation', 400, false);
    case 'denied':
      return new HarnessError('FORBIDDEN', 'artifact source is not readable by the workspace user', 403, false);
  }
}
