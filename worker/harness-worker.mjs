import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { chmod, copyFile, cp, link, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { TextDecoder } from 'node:util';

function getWorkspaceRoot() {
  const raw = process.env.HARNESS_WORKSPACE_ROOT || process.env.CH_WORKSPACE_ROOT || '/workspace';
  try { return realpathSync(raw); } catch { return raw; }
}
const MAX_INTERNAL_OUTPUT = 1_048_576;
const MAX_DEPLOYMENTS_FILE_BYTES = 262_144;
const MAX_DEPLOYMENTS = 100;
const gitEnvironment = {
  ...process.env,
  HOME: process.env.HARNESS_WORKSPACE_ROOT ? (process.env.HOME || '/tmp') : '/tmp/cloud-harness-home',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  PAGER: 'cat'
};

/** The hooks_run bound; the runner allows a hook run that names no timeout this much executor time. */
const HOOK_MAX_TIMEOUT_MS = 300_000;

function fail(code, message, retryable = false) {
  return { ok: false, message, error: { code, message, retryable }, truncated: false };
}

function ok(message, data, extra = {}) {
  return { ok: true, message, data, truncated: false, ...extra };
}

async function safePath(input, allowMissing = false) {
  const normalized = input.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.split('/').includes('..') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) throw new Error('path escapes workspace');
  const root = getWorkspaceRoot();
  const candidate = resolve(root, normalized);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) throw new Error('path escapes workspace');
  if (!allowMissing) {
    const actual = await realpath(candidate);
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('symlink escapes workspace');
    return actual;
  }
  const parent = await realpath(dirname(candidate));
  if (parent !== root && !parent.startsWith(`${root}${sep}`)) throw new Error('parent symlink escapes workspace');
  try {
    const actual = await realpath(candidate);
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('symlink escapes workspace');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return candidate;
}
// On win32, a recursive mkdir reports the outermost directory it created as a `\\?\` namespaced path,
// while the paths it was given are plain. Strip the namespace so the two compare as strings.
function withoutWin32Namespace(path) {
  if (typeof path !== 'string') return path;
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`;
  return path.startsWith('\\\\?\\') ? path.slice(4) : path;
}
const LINK_UNSUPPORTED = ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV'];
// Refusals where a fresh link from a temporary copy in the target's directory can still
// succeed: a cross-device source, or a source this process may not link (protected
// hard links). The other codes mean the file system has no hard links at all.
const LINK_RETRY_FROM_COPY = ['EPERM', 'EXDEV'];

// Creates target as a copy of a file or symlink source, failing with EEXIST when target
// exists, and returns the identity (dev, ino) of the entry it placed. A symlink is
// recreated from its text (link() follows symlinks on some platforms). A file gets a
// second name with link(). Where that is refused for this source only, a copy is written
// to a temporary name and linked into place, so target appears complete or not at all;
// on a file system without hard links the copy is written exclusively straight to target.
// Only a regular file is copied: reading a FIFO, socket, device or directory would block
// or fail.
async function placeEntryExclusively(source, target) {
  const metadata = await lstat(source);
  if (metadata.isSymbolicLink()) {
    await symlink(await readlink(source), target);
    return lstat(target);
  }
  let linkError;
  try {
    await link(source, target);
    return metadata;
  } catch (err) {
    if (!LINK_UNSUPPORTED.includes(err?.code)) throw err;
    linkError = err;
  }
  if (!metadata.isFile()) throw new Error('cannot copy a source that is not a regular file where hard links are refused');
  if (!LINK_RETRY_FROM_COPY.includes(linkError.code)) {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
    return lstat(target);
  }
  const temporary = join(dirname(target), `.cloud-harness-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  try {
    await copyFile(source, temporary, fsConstants.COPYFILE_EXCL);
    try {
      await link(temporary, target);
      return await lstat(temporary);
    } catch (err) {
      // No hard links at all on this file system: an exclusive copy is the best left.
      if (!LINK_UNSUPPORTED.includes(err?.code)) throw err;
      await copyFile(temporary, target, fsConstants.COPYFILE_EXCL);
      return await lstat(target);
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

// Whether the destination is the source's own entry under another spelling, as on a case- or
// normalization-insensitive file system (Foo -> foo, NFC -> NFD): 'same' when it is literally the
// same name in the same directory (only a parent was spelled differently), 'alias' when it is
// another spelling of the source's name, and false when it is a separate entry. Parents are
// compared by identity because a casefold directory keeps the spelling the caller typed. Two
// names listed in one directory are separate hard links, whatever their link count; either
// spelling may be the one the caller typed, so a listed destination is still an alias when the
// source name is not listed.
async function aliasOfSource(source, destination, destinationMetadata) {
  const sourceMetadata = await lstat(source);
  if (sourceMetadata.dev !== destinationMetadata.dev || sourceMetadata.ino !== destinationMetadata.ino) return false;
  const [sourceParent, destinationParent] = await Promise.all([stat(dirname(source)), stat(dirname(destination))]);
  const sameParent = sourceParent.dev === destinationParent.dev && sourceParent.ino === destinationParent.ino;
  if (sameParent && basename(source) === basename(destination)) return 'same';
  // An entry in another directory is never the source's own entry, only a hard link to it.
  if (!sameParent) return false;
  const names = await readdir(dirname(destination));
  if (!names.includes(basename(destination))) return 'alias';
  return names.includes(basename(source)) ? false : 'alias';
}

// A hard link refused because the file system has none, including win32 FAT/exFAT (EISDIR).
const ALIAS_LINK_UNSUPPORTED = [...LINK_UNSUPPORTED, 'EISDIR'];

// Puts an entry at a new name: a file through link(), which refuses to replace an entry another
// writer created there meanwhile, anything else (or a file system without hard links) by rename.
async function placeAliasStep(from, to) {
  if ((await lstat(from)).isFile()) {
    try {
      await link(from, to);
      await rm(from, { force: false }).catch(() => undefined);
      return;
    } catch (error) {
      if (!ALIAS_LINK_UNSUPPORTED.includes(error?.code)) throw error;
    }
  }
  await rename(from, to);
}

// Renames an entry to another spelling of its own name through a temporary name, because a
// direct rename between two names of one entry is a no-op on some file systems (Linux casefold
// directories). The temporary is named after the destination (cut to stay within name limits)
// so a crash between the steps leaves a recognisable entry. If placing fails the entry goes back
// to its source name; if that fails too, the error says where the entry was left.
async function renameAlias(source, destination) {
  const stem = Buffer.from(basename(destination)).subarray(0, 120).toString();
  const temporary = join(dirname(destination), `.${stem}.cloud-harness-rename-${randomBytes(6).toString('hex')}`);
  await rename(source, temporary);
  try {
    await placeAliasStep(temporary, destination);
  } catch (error) {
    try {
      // link() first, so an entry another writer created at the name is never replaced; a
      // refusal other than EEXIST falls back to rename.
      await placeAliasStep(temporary, source).catch((restoreError) => {
        if (restoreError?.code === 'EEXIST') throw restoreError;
        return rename(temporary, source);
      });
    } catch {
      throw Object.assign(new Error(`case-only rename failed and the entry was left at ${basename(temporary)}`), { code: error?.code });
    }
    throw error;
  }
}

const MOVE_REFUSED = ['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'];

// Undoes a placement whose source could not be removed, but only while the destination
// is still the entry that was placed.
async function removePlacedEntry(destination, placed) {
  try {
    const current = await lstat(destination);
    if (current.dev === placed.dev && current.ino === placed.ino) await rm(destination, { force: true });
  } catch {
    // Leave both names rather than hide the original error.
  }
}

// A create-only batch entry whose path appeared between the batch's checks and its placement.
class BatchCreateOnlyConflict extends Error {
  constructor(path) {
    super(`file ${path} already exists and createOnly refuses to replace it`);
  }
}

async function safeBatchFilePath(input, allowMissingParent = false) {
  const normalized = input.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.split('/').includes('..') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) throw new Error('path escapes workspace');
  const root = getWorkspaceRoot();
  const candidate = resolve(root, normalized);
  if (!candidate.startsWith(`${root}${sep}`)) throw new Error('path escapes workspace');
  if (!allowMissingParent) {
    const parent = await realpath(dirname(candidate));
    if (parent !== root && !parent.startsWith(`${root}${sep}`)) throw new Error('parent symlink escapes workspace');
  } else {
    let ancestor = dirname(candidate);
    let valid = false;
    while (ancestor.startsWith(root)) {
      try {
        const actual = await realpath(ancestor);
        if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('ancestor symlink escapes workspace');
        valid = true;
        break;
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        if (ancestor === root) break;
        ancestor = dirname(ancestor);
      }
    }
    if (!valid) throw new Error('directory ancestor is unavailable');
  }
  try {
    const actual = await realpath(candidate);
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('symlink escapes workspace');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return candidate;
}
async function safeEntryPath(input, allowMissing = false) {
  const normalized = input.replaceAll('\\', '/');
  if (normalized === '.' || normalized.startsWith('/') || normalized.split('/').includes('..') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) throw new Error('path escapes workspace');
  const root = getWorkspaceRoot();
  const candidate = resolve(root, normalized);
  if (!candidate.startsWith(`${root}${sep}`)) throw new Error('path escapes workspace');
  const actualParent = await realpath(dirname(candidate));
  if (actualParent !== root && !actualParent.startsWith(`${root}${sep}`)) throw new Error('parent symlink escapes workspace');
  if (!allowMissing) await lstat(candidate);
  return join(actualParent, basename(candidate));
}

async function safeRecursiveCreatePath(input) {
  const normalized = input.replaceAll('\\', '/');
  if (normalized === '.' || normalized.startsWith('/') || normalized.split('/').includes('..') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) throw new Error('path escapes workspace');
  const root = getWorkspaceRoot();
  const candidate = resolve(root, normalized);
  if (!candidate.startsWith(`${root}${sep}`)) throw new Error('path escapes workspace');
  let ancestor = dirname(candidate);
  while (ancestor.startsWith(root)) {
    try {
      const actual = await realpath(ancestor);
      if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('ancestor symlink escapes workspace');
      return candidate;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      if (ancestor === root) break;
      ancestor = dirname(ancestor);
    }
  }
  throw new Error('directory ancestor is unavailable');
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/**
 * The exclusive end of a byte page that never splits a UTF-8 character. Each page is decoded on its
 * own, so a seam inside a multi-byte sequence yields U+FFFD on both sides and joining the pages no
 * longer reproduces the source. A page ending at the buffer end is already a boundary.
 *
 * A limit smaller than one character would step back to the page start and never advance, so the
 * page extends forward to the next boundary instead; a UTF-8 character is at most four bytes.
 */
function utf8PageEnd(buffer, offset, limit) {
  const totalBytes = buffer.length;
  const requested = Math.min(totalBytes, offset + limit);
  if (requested >= totalBytes) return requested;
  let boundary = requested;
  while (boundary > offset && (buffer[boundary] & 0xc0) === 0x80) boundary -= 1;
  if (boundary > offset) return boundary;
  boundary = requested;
  while (boundary < totalBytes && (buffer[boundary] & 0xc0) === 0x80) boundary += 1;
  return boundary;
}

/**
 * Stops a command and everything it started by signalling its process group. Windows has no process
 * groups, so there only the direct child is stopped.
 */
function terminate(child, signal) {
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch { /* process already exited */ }
}

async function command(program, args, { cwd = getWorkspaceRoot(), env = process.env, stdin, timeoutMs = 60_000, maxBytes = MAX_INTERNAL_OUTPUT, includeStderr = true } = {}) {
  return await new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(program, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      // Some exec failures (ENOEXEC on macOS's posix_spawn, EMFILE/EAGAIN anywhere, and Windows refusing a
      // file that is not a program) throw synchronously instead of emitting 'error'; they are the same
      // failed run, not an invalid request.
      resolvePromise({ output: error instanceof Error ? error.message : String(error), exitCode: 1, truncated: false });
      return;
    }
    if (process.env.CH_OPERATION_PID_FILE) {
      writeFileSync(process.env.CH_OPERATION_PID_FILE, `${process.pid}\n${child.pid}\n`, { mode: 0o600 });
    }
    let output = Buffer.alloc(0);
    let truncated = false;
    const append = (chunk) => {
      const remaining = Math.max(0, maxBytes - output.length);
      if (chunk.length > remaining) truncated = true;
      if (remaining > 0) output = Buffer.concat([output, chunk.subarray(0, remaining)]);
      if (truncated) terminate(child, 'SIGTERM');
    };
    child.stdout.on('data', append);
    if (includeStderr) child.stderr.on('data', append);
    else child.stderr.resume();
    const timer = setTimeout(() => {
      terminate(child, 'SIGTERM');
      setTimeout(() => terminate(child, 'SIGKILL'), 1_000).unref();
    }, timeoutMs);
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolvePromise({ output: output.toString('utf8'), bytes: output, exitCode: exitCode ?? 1, signal, truncated });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ output: error.message, exitCode: 1, truncated: false });
    });
    child.stdin.end(stdin);
  });
}

/** The harness wrapper directory the executor's login shell puts first on PATH. */
const HARNESS_BIN = '/opt/harness/bin';
function argvEnvironment() {
  const path = process.env.PATH ?? '';
  return { ...process.env, PATH: path.split(':').includes(HARNESS_BIN) ? path : `${HARNESS_BIN}:${path}` };
}

/** Caller env entries: string values under upper-case identifiers only, as a last line of defence. */
function execEnvironment(env) {
  if (env === undefined || env === null) return {};
  if (typeof env !== 'object' || Array.isArray(env)) throw new Error('env must be an object');
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(key) || typeof value !== 'string' || value.includes('\0')) throw new Error('env entries must be upper-case keys with string values');
    result[key] = value;
  }
  return result;
}

/** The fixed author of runner-made mission commits and merges. */
const MISSION_GIT_AUTHOR = Object.freeze({ name: 'Cloud Harness Mission', email: 'mission@cloud-harness.invalid' });

/** Paths of `git status --porcelain -z --no-renames` output: one `XY path` entry per NUL. */
function statusPaths(output) {
  return output.split('\0').filter((entry) => entry.length > 3).map((entry) => entry.slice(3));
}

const gitArgs = (args) => ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...args];
async function git(args, options = {}) {
  return await command('git', gitArgs(args), { ...options, env: { ...gitEnvironment, ...options.env } });
}

/**
 * The emergency checkpoint keeps only changed, non-ignored files that are neither Git metadata nor
 * named like a credential store. The names below are skipped and listed, never read into the patch.
 */
const CHECKPOINT_CREDENTIAL_NAME = /^(?:\.env(?:\..*)?|\.envrc|\.netrc|_netrc|\.git-credentials|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.pgpass|\.htpasswd|\.dockercfg|\.terraformrc|terraform\.rc|kubeconfig(?:\..*)?|.*\.kubeconfig|.*\.tfstate(?:\.backup)?|service-account.*\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg))$/i;
/** Credential stores known by their directory as well as their name, such as `~/.docker/config.json`. */
const CHECKPOINT_CREDENTIAL_PATH = /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)$/i;
const CHECKPOINT_MAX_FILES = 1_000;
const CHECKPOINT_MAX_SKIPPED_LISTED = 200;
/** JSON bytes the listed skipped files may take; the rest are counted but not named. */
const CHECKPOINT_MAX_SKIPPED_LISTING_BYTES = 65_536;
const CHECKPOINT_MAX_LISTED_PATH_CHARS = 300;

function checkpointSkipReason(path) {
  const segments = path.split('/');
  if (segments.some((segment) => segment === '.git')) return 'git-metadata';
  if (CHECKPOINT_CREDENTIAL_NAME.test(segments.at(-1) ?? '') || CHECKPOINT_CREDENTIAL_PATH.test(path)) return 'credential-like';
  return undefined;
}

const boundedInteger = (value, fallback, min, max) => (Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback);
/** The size a string adds to the JSON response, escapes included, which is what the runner's output cap counts. */
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * Configuration that keeps every repository-controlled program out of the checkpoint's Git calls. Hooks,
 * fsmonitor, external diff and text conversion are off per call; here every configured filter driver gets
 * empty clean, smudge and process commands and is no longer required, attributes come from the empty tree
 * and no attributes file, so no clean filter runs when the work tree is diffed. It is passed through the
 * environment, which takes a key and value apart and so carries any driver name unchanged.
 */
async function checkpointGitEnvironment(emptyTree) {
  const listed = await git(['config', '--null', '--name-only', '--get-regexp', '^filter\\.']);
  const drivers = new Set();
  for (const key of listed.exitCode === 0 ? listed.output.split('\0') : []) {
    const last = key.lastIndexOf('.');
    if (key.startsWith('filter.') && last > 'filter.'.length) drivers.add(key.slice('filter.'.length, last));
  }
  const entries = [['core.attributesFile', '/dev/null']];
  for (const driver of drivers) {
    for (const field of ['clean', 'smudge', 'process']) entries.push([`filter.${driver}.${field}`, '']);
    entries.push([`filter.${driver}.required`, 'false']);
  }
  const env = { ...gitEnvironment, GIT_ATTR_SOURCE: emptyTree, GIT_CONFIG_COUNT: String(entries.length) };
  delete env.GIT_CONFIG_PARAMETERS;
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/**
 * A unified diff of the tracked changes and the untracked files Git does not ignore, against HEAD (or
 * the empty tree before the first commit), built on a throwaway index so the checkout and its index are
 * never changed. No repository-controlled program runs: hooks, fsmonitor, external diff drivers, text
 * conversion and filter drivers are all off. Binary and non-UTF-8 files, files over `maxFileBytes`, Git
 * metadata, credential-shaped names and anything past the file count, the JSON byte budget
 * (`maxTotalBytes`, counted as the patch adds to the response, escapes included) or the time budget are
 * left out and returned in `skipped`.
 */
async function workspaceCheckpoint(input) {
  const maxFileBytes = boundedInteger(input.maxFileBytes, 262_144, 1_024, 1_048_576);
  const maxTotalBytes = boundedInteger(input.maxTotalBytes, 4_194_304, 4_096, 16_777_216);
  const deadline = Date.now() + boundedInteger(input.timeBudgetMs, 45_000, 1_000, 300_000);
  const tempIndex = resolve(tmpdir(), `cloud-harness-checkpoint-index-${process.pid}-${randomBytes(6).toString('hex')}`);
  const root = getWorkspaceRoot();
  try {
    const inside = await git(['rev-parse', '--is-inside-work-tree']);
    if (inside.exitCode !== 0 || inside.output.trim() !== 'true') return fail('INVALID_INPUT', 'checkpoint needs a Git checkout');
    try {
      await writeFile(tempIndex, await readFile(resolve(root, '.git/index')));
    } catch { /* no index yet: the throwaway index starts empty */ }
    const emptyTree = (await git(['hash-object', '-t', 'tree', '/dev/null'])).output.trim();
    if (!/^[0-9a-f]{40,64}$/.test(emptyTree)) return fail('INTERNAL_ERROR', 'checkpoint could not name the empty tree');
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const base = head.exitCode === 0 ? 'HEAD' : emptyTree;
    const env = { ...(await checkpointGitEnvironment(emptyTree)), GIT_INDEX_FILE: tempIndex, GIT_LITERAL_PATHSPECS: '1' };
    const added = await command('git', gitArgs(['add', '--intent-to-add', '--all']), { env, maxBytes: 65_536 });
    if (added.exitCode !== 0) return fail('INTERNAL_ERROR', 'checkpoint could not list untracked files');
    const listing = await command('git', gitArgs(['diff', base, '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']), { env, maxBytes: 4_194_304, includeStderr: false });
    if (listing.exitCode !== 0 && !listing.truncated) return fail('INTERNAL_ERROR', 'checkpoint could not list changed files');
    const entries = listing.output.split('\0').filter(Boolean);
    // A truncated listing may end inside an entry, so its last one is dropped and counted as skipped.
    let unlisted = 0;
    if (listing.truncated) { entries.pop(); unlisted = 1; }
    const skipped = [];
    let skippedListingBytes = 0;
    const skip = (path, reason) => {
      const shown = path.length > CHECKPOINT_MAX_LISTED_PATH_CHARS ? `${path.slice(0, CHECKPOINT_MAX_LISTED_PATH_CHARS)}…` : path;
      const entry = { path: shown, reason };
      const bytes = jsonBytes(entry) + 1;
      if (skipped.length >= CHECKPOINT_MAX_SKIPPED_LISTED || skippedListingBytes + bytes > CHECKPOINT_MAX_SKIPPED_LISTING_BYTES) { unlisted += 1; return; }
      skipped.push(entry);
      skippedListingBytes += bytes;
    };
    const parts = [];
    let totalBytes = 0;
    let responseBytes = 0;
    let fileCount = 0;
    for (const entry of entries) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const path = match[3];
      if (fileCount >= CHECKPOINT_MAX_FILES) { skip(path, 'file-limit'); continue; }
      if (Date.now() >= deadline) { skip(path, 'time-limit'); continue; }
      const denied = checkpointSkipReason(path);
      if (denied) { skip(path, denied); continue; }
      if (match[1] === '-' || match[2] === '-') { skip(path, 'binary'); continue; }
      const info = await lstat(resolve(root, path)).catch(() => undefined);
      if (info?.isFile() && info.size > maxFileBytes) { skip(path, 'oversized'); continue; }
      const diff = await command('git', gitArgs(['diff', base, '--no-ext-diff', '--no-textconv', '--no-renames', '--', path]), {
        env, maxBytes: maxFileBytes * 2 + 4_096, includeStderr: false, timeoutMs: Math.max(1_000, deadline - Date.now())
      });
      if (diff.truncated) { skip(path, 'oversized'); continue; }
      if (diff.exitCode !== 0) { skip(path, diff.signal ? 'time-limit' : 'unreadable'); continue; }
      // A patch that is not valid UTF-8 would not survive the JSON response intact, so it cannot be applied.
      try { strictUtf8.decode(diff.bytes); } catch { skip(path, 'binary'); continue; }
      const escaped = jsonBytes(diff.output) - 2;
      if (responseBytes + escaped > maxTotalBytes) { skip(path, 'total-limit'); continue; }
      parts.push(diff.output);
      totalBytes += diff.bytes.length;
      responseBytes += escaped;
      fileCount += 1;
    }
    return ok('Workspace checkpoint', {
      patch: parts.join(''),
      files: fileCount,
      patchBytes: totalBytes,
      skipped,
      skippedCount: skipped.length + unlisted
    });
  } finally {
    try { await rm(tempIndex, { force: true }); } catch { /* cleanup temp index */ }
  }
}

const DEFAULT_GIT_NAME = 'Cloud Harness Agent';
const DEFAULT_GIT_EMAIL = 'agent@cloud-harness.local';

/**
 * The identity a commit-creating operation records: the runner-resolved identity first, then the
 * executor environment, then the harness default. It is passed per command with `-c`, never written
 * to a Git config file, so it cannot leak into another workspace or persist in the checkout.
 */
function gitIdentityArgs(input) {
  const name = input.authorName || process.env.GIT_AUTHOR_NAME || DEFAULT_GIT_NAME;
  const email = input.authorEmail || process.env.GIT_AUTHOR_EMAIL || DEFAULT_GIT_EMAIL;
  return { name, email, args: ['-c', `user.name=${name}`, '-c', `user.email=${email}`] };
}

/**
 * Identity arguments for a merge or rebase. Without a runner-resolved identity, an identity the
 * checkout's own Git config already provides is kept; only a checkout with none gets the default.
 */
async function mergeIdentityArgs(input) {
  if (!input.authorName && !process.env.GIT_AUTHOR_NAME) {
    const [name, email] = await Promise.all([git(['config', '--get', 'user.name']), git(['config', '--get', 'user.email'])]);
    if (name.exitCode === 0 && name.output.trim() && email.exitCode === 0 && email.output.trim()) return [];
  }
  return gitIdentityArgs(input).args;
}

const MISSING_IDENTITY = /Committer identity unknown|Author identity unknown|Please tell me who you are|unable to auto-detect email address/i;

/** Names the missing identity instead of letting it read as a source conflict. */
function gitFailure(output, fallback) {
  const message = output || fallback;
  return MISSING_IDENTITY.test(message)
    ? fail('CONFLICT', `${message}\nGit has no usable author/committer identity for this operation; configure one with git_identity_set.`)
    : fail('CONFLICT', message);
}

async function computeSkillBundleDigest(skillDir) {
  const parts = [];
  let canonicalRoot;
  try {
    canonicalRoot = realpathSync(skillDir);
  } catch {
    canonicalRoot = skillDir;
  }

  async function walk(dir, rel) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        let linkTarget;
        try {
          linkTarget = realpathSync(full);
        } catch {
          throw new Error(`broken symlink ${nextRel}`);
        }
        const relTarget = relative(canonicalRoot, linkTarget);
        if (relTarget.startsWith('..') || isAbsolute(relTarget)) {
          throw new Error(`symlink ${nextRel} escapes skill directory root`);
        }
        const st = await lstat(full);
        const mode = (st.mode & 0o777).toString(8);
        parts.push(`${nextRel}:${st.size}:${mode}:symlink->${relTarget}`);
      } else if (entry.isDirectory()) {
        await walk(full, nextRel);
      } else if (entry.isFile()) {
        const raw = await readFile(full);
        const st = await stat(full);
        const mode = (st.mode & 0o777).toString(8);
        parts.push(`${nextRel}:${st.size}:${mode}:${sha256(raw)}`);
      } else {
        throw new Error(`unsupported special directory entry ${nextRel}`);
      }
    }
  }
  await walk(skillDir, '');
  return sha256(parts.join('\n'));
}

async function skillEntries() {
  // `BUILTIN_SKILLS_ROOT` is the single operator-facing name for this tier. The runner mounts it
  // at this fixed executor path, so the literal stays authoritative when the name is unset.
  const builtinRoot = process.env.BUILTIN_SKILLS_ROOT || '/opt/cloud-harness/skills';
  const ownerRoot = process.env.CH_OWNER_SKILLS_ROOT || '/opt/cloud-harness/owner-skills';
  const sources = [
    { source: 'built-in', roots: [builtinRoot] },
    { source: 'owner', roots: [ownerRoot] },
    { source: 'workspace', roots: ['.cloud-harness/skills'] },
    { source: 'repository', roots: ['.agents/skills', '.codex/skills', '.claude/skills'] }
  ];

  // The runner records which library revision each projected owner skill is; it is a file beside the
  // skill directories, so the directory scan below never mistakes it for a skill.
  let ownerRevisions = {};
  try {
    const parsed = JSON.parse(await readFile(join(ownerRoot, '.cloud-harness-skill-revisions.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ownerRevisions = parsed;
  } catch { /* no skill set was launched */ }

  const allCandidates = [];
  for (const group of sources) {
    for (const root of group.roots) {
      try {
        let absolute;
        if (group.source === 'built-in' || group.source === 'owner') {
          absolute = root;
        } else {
          absolute = await safePath(root);
        }
        for (const item of await readdir(absolute, { withFileTypes: true })) {
          if (item.isDirectory()) {
            const skillDir = join(absolute, item.name);
            const file = join(skillDir, 'SKILL.md');
            try {
              const st = await stat(file);
              const bundleDigest = await computeSkillBundleDigest(skillDir, file);
              allCandidates.push({
                name: item.name,
                source: group.source,
                root,
                file,
                skillDir,
                contentSha256: bundleDigest,
                byteCount: st.size,
                ...(group.source === 'owner' && typeof ownerRevisions[item.name]?.revisionId === 'string'
                  ? { revisionId: ownerRevisions[item.name].revisionId }
                  : {})
              });
            } catch { /* not a skill */ }
          }
        }
      } catch { /* root absent */ }
    }
  }

  const precedenceRank = { 'built-in': 4, 'owner': 3, 'workspace': 2, 'repository': 1 };
  const repoSubRank = { '.agents/skills': 3, '.codex/skills': 2, '.claude/skills': 1 };

  const grouped = new Map();
  for (const cand of allCandidates) {
    const list = grouped.get(cand.name) || [];
    list.push(cand);
    grouped.set(cand.name, list);
  }

  const resolvedSkills = [];
  for (const [name, candidates] of grouped.entries()) {
    candidates.sort((a, b) => {
      const pDiff = precedenceRank[b.source] - precedenceRank[a.source];
      if (pDiff !== 0) return pDiff;
      if (a.source === 'repository' && b.source === 'repository') {
        return (repoSubRank[b.root] || 0) - (repoSubRank[a.root] || 0);
      }
      return 0;
    });

    const selected = candidates[0];
    const shadowed = candidates.slice(1).map(c => ({
      source: c.source,
      root: c.root,
      contentSha256: c.contentSha256,
      reason: `Shadowed by higher-precedence ${selected.source} skill in ${selected.root}`
    }));

    resolvedSkills.push({
      name,
      selectedSource: selected.source,
      source: selected.source,
      root: selected.root,
      file: selected.file,
      contentSha256: selected.contentSha256,
      ...(selected.revisionId ? { revisionId: selected.revisionId } : {}),
      shadowed,
      allCandidates: candidates
    });
  }

  return resolvedSkills.sort((a, b) => a.name.localeCompare(b.name));
}

const ROSTER_INDEX_MAX = 60;
const ROSTER_DESCRIPTION_MAX = 400;
const ROSTER_BODY_MAX = 700;
const ROSTER_FILE_MAX_BYTES = 262_144;

/**
 * Drops C0/C1 controls and DEL while keeping tab, newline, and carriage return. Written as an explicit
 * filter rather than a character class, because the range is exactly the thing that is easy to get
 * wrong and the code should say which characters survive.
 */
function stripControlCharacters(text) {
  return [...String(text)]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .join('');
}

function boundRosterText(text, max) {
  const cleaned = stripControlCharacters(text).trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(0, max - 1))}\u2026`;
}

/**
 * Roster text is attacker-influenceable whenever a repository ships skills, so frontmatter is parsed as
 * bounded text: it is never followed, never interpreted as instructions, and never read past the cap.
 */
function parseSkillDocument(content) {
  const text = stripControlCharacters(content);
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const frontmatter = match ? match[1] : '';
  const body = match ? text.slice(match[0].length) : text;
  const description = /^\s*description\s*:\s*(.+)$/m.exec(frontmatter);
  return {
    description: description ? description[1].replace(/^["']|["']$/g, '').trim() : '',
    body
  };
}

function firstProseLine(body) {
  for (const line of String(body).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('```') || trimmed.startsWith('---')) continue;
    return trimmed;
  }
  return '';
}

/**
 * The roster the suggestion engine ranks against. The digest covers only the fields a suggestion
 * depends on, so an unrelated file changing does not invalidate a cached suggestion.
 */
async function skillRosterEntries() {
  const entries = [];
  for (const skill of await skillEntries()) {
    let content = '';
    try {
      if ((await stat(skill.file)).size <= ROSTER_FILE_MAX_BYTES) content = await readFile(skill.file, 'utf8');
    } catch { /* an unreadable skill still appears in the roster by name */ }
    const { description, body } = parseSkillDocument(content);
    // Falling back to the first prose line and then to the name keeps every entry presentable.
    const fallback = firstProseLine(body) || skill.name;
    entries.push({
      name: skill.name,
      source: skill.source,
      contentSha256: skill.contentSha256,
      indexDescription: boundRosterText(description || fallback, ROSTER_INDEX_MAX),
      descriptionFull: boundRosterText(description || fallback, ROSTER_DESCRIPTION_MAX),
      bodyExcerpt: boundRosterText(body, ROSTER_BODY_MAX)
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const digest = sha256(entries
    .map((entry) => [entry.name, entry.source, entry.contentSha256, entry.indexDescription].join('\u0000'))
    .join('\n'));
  return { entries, rosterDigest: digest };
}


async function deploymentEntries() {
  let content;
  try {
    const path = await safePath('.cloud-harness/deployments.json');
    if ((await stat(path)).size > MAX_DEPLOYMENTS_FILE_BYTES) throw new Error('deployments configuration is too large');
    content = await readFile(path, 'utf8');
  }
  catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  let config;
  try {
    config = JSON.parse(content);
  } catch {
    throw new Error('deployments configuration must contain valid JSON');
  }
  if (!config || Array.isArray(config) || typeof config !== 'object') throw new Error('deployments configuration must be an object');
  const configured = Object.entries(config);
  if (configured.length > MAX_DEPLOYMENTS) throw new Error('too many deployment targets');
  return configured.map(([name, value]) => {
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error('invalid deployment name');
    const entry = typeof value === 'string' ? { command: value, cwd: '.' } : value;
    if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string' || entry.command.length < 1 || entry.command.length > 32_768) throw new Error(`invalid deployment ${name}`);
    if (entry.cwd !== undefined && typeof entry.cwd !== 'string') throw new Error(`invalid deployment cwd for ${name}`);
    const cwd = entry.cwd ?? '.';
    const normalizedCwd = cwd.replaceAll('\\', '/');
    if (cwd.length < 1 || cwd.length > 1_024 || normalizedCwd.startsWith('/') || /^[A-Za-z]:/.test(normalizedCwd) || normalizedCwd.split('/').includes('..') || normalizedCwd.includes('\0')) throw new Error(`invalid deployment cwd for ${name}`);
    return { name, command: entry.command, cwd };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Repository guidance candidates in scan order. Shared cross-agent guidance precedes the
 * per-directory rule files so a byte-budget cut drops rule files first. Which discovered files are
 * active for a client is decided by `selectRepositoryGuidance` in the contracts package, not here.
 */
const INSTRUCTION_CANDIDATES = [
  { path: 'AGENTS.md', kind: 'instruction', format: 'codex', clients: ['codex'] },
  { path: 'AGENTS.override.md', kind: 'instruction', format: 'codex', clients: ['codex'] },
  { path: 'CLAUDE.md', kind: 'instruction', format: 'claude', clients: ['claude'] },
  { path: '.claude/CLAUDE.md', kind: 'instruction', format: 'claude', clients: ['claude'] },
  { path: 'CLAUDE.local.md', kind: 'instruction', format: 'claude', clients: ['claude'] },
  { path: '.cursorrules', kind: 'instruction', format: 'cursor', clients: ['cursor'] },
  // Client configuration, not prose: listed for visibility but never read as content.
  { path: '.aider.conf.yml', kind: 'instruction', format: 'aider', clients: ['aider'], contentEligible: false },
  { path: 'CONVENTIONS.md', kind: 'instruction', format: 'aider', clients: ['aider'] },
  { path: '.github/copilot-instructions.md', kind: 'instruction', format: 'copilot', clients: ['all'] },
  { path: 'REVIEW.md', kind: 'instruction', format: 'shared', clients: ['all'] },
  { path: 'DESIGN.md', kind: 'instruction', format: 'shared', clients: ['all'] }
];
const INSTRUCTION_RULE_DIRECTORIES = [
  { directory: '.claude/rules', extension: '.md', format: 'claude' },
  { directory: '.cursor/rules', extension: '.mdc', format: 'cursor' }
];
const INSTRUCTION_RULE_DIRECTORY_MAX_ENTRIES = 32;
const BOOTSTRAP_DOCUMENT_MAX_BYTES = 32_768;
const BOOTSTRAP_BUDGET_BYTES = 262_144;

function boundedUtf8(buffer, maxBytes) {
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false };
  let text = buffer.subarray(0, maxBytes).toString('utf8');
  // A cut inside a multi-byte sequence decodes to a trailing replacement character.
  while (text.endsWith('\uFFFD')) text = text.slice(0, -1);
  return { text, truncated: true };
}

async function instructionCandidates(checkDeadline = () => false) {
  const candidates = INSTRUCTION_CANDIDATES.map((candidate) => ({ ...candidate }));
  for (const rule of INSTRUCTION_RULE_DIRECTORIES) {
    if (checkDeadline()) break;
    try {
      const fullPath = await safePath(rule.directory);
      const entries = (await readdir(fullPath, { withFileTypes: true }))
        .sort((left, right) => left.name.localeCompare(right.name))
        .slice(0, INSTRUCTION_RULE_DIRECTORY_MAX_ENTRIES);
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(rule.extension)) {
          // A rule file targets the client that reads its directory, not every client.
          candidates.push({ path: `${rule.directory}/${entry.name}`, kind: 'instruction', format: rule.format, clients: [rule.format] });
        }
      }
    } catch { /* rule directory absent */ }
  }
  return candidates;
}

/**
 * A cheap identity of every guidance candidate: path, type, size, inode, and change times. Any
 * write, rename, or replacement of a candidate changes it, so an unchanged fingerprint lets the
 * runner reuse its snapshot without reading or hashing file content again.
 */
async function instructionFingerprint() {
  const lines = [];
  for (const candidate of await instructionCandidates()) {
    try {
      const fullPath = await safePath(candidate.path);
      const st = await lstat(fullPath, { bigint: true });
      lines.push([candidate.path, st.isFile() ? 'f' : 'o', st.size, st.ino, st.mtimeNs, st.ctimeNs].join('\u0000'));
    } catch (error) {
      lines.push([candidate.path, error?.code === 'ENOENT' ? 'missing' : 'error'].join('\u0000'));
    }
  }
  return sha256(lines.join('\n'));
}

async function scanWorkspaceContext(input = {}) {
  const startTime = Date.now();
  const maxFiles = 256;
  const maxExcerptBytes = 8192;
  const maxPerFileBytes = 262_144; // 256 KiB max size to parse
  const contentMode = input.contentMode || 'none';
  // A bootstrap snapshot is reused by every agent until a guidance file changes, so it gets more
  // time than an interactive manifest rather than caching a scan the clock cut short.
  const deadlineMs = contentMode === 'bootstrap' ? 2_000 : 250;
  // `bootstrap` is internal to the runner's repository-guidance snapshot; the public schema
  // offers only `none` and `excerpt`.
  const budgetBytes = contentMode === 'bootstrap'
    ? BOOTSTRAP_BUDGET_BYTES
    : Math.min(Math.max(Number(input.maxBytes || 32768), 4096), 131072);
  const clientProfile = input.clientProfile || 'all';
  const include = new Set(input.include || ['instructions', 'languages', 'test_commands', 'skills']);

  const items = [];
  const warnings = [];
  let scannedFiles = 0;
  let scannedSourceBytes = 0;
  let truncated = false;
  const truncationReasons = [];

  const checkDeadline = () => {
    if (Date.now() - startTime >= deadlineMs) {
      truncated = true;
      if (!truncationReasons.includes('time-limit')) truncationReasons.push('time-limit');
      return true;
    }
    return false;
  };

  const candidateInstructionPaths = include.has('instructions') ? await instructionCandidates(checkDeadline) : [];

  // A guidance file may be a symlink to another guidance file (CLAUDE.md -> AGENTS.md), but bootstrap
  // content is never read through a link whose target is not itself content-eligible guidance.
  const contentEligiblePaths = new Set(candidateInstructionPaths.filter((cand) => cand.contentEligible !== false).map((cand) => cand.path));

  // Scan instruction candidates
  if (include.has('instructions')) {
    for (const cand of candidateInstructionPaths) {
      if (checkDeadline()) break;
      if (clientProfile !== 'all' && !cand.clients.includes(clientProfile) && !cand.clients.includes('all')) {
        continue;
      }
      if (scannedFiles >= maxFiles) {
        truncated = true;
        if (!truncationReasons.includes('file-count')) truncationReasons.push('file-count');
        break;
      }
      try {
        const fullPath = await safePath(cand.path);
        const st = await lstat(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        scannedFiles++;
        scannedSourceBytes += st.size;

        if (st.size > maxPerFileBytes) {
          warnings.push({ code: 'FILE_TOO_LARGE', path: cand.path, message: `file size ${st.size} exceeds maximum parse bound ${maxPerFileBytes}` });
          items.push({
            id: `ctx_inst_${sha256(cand.path).slice(0, 12)}`,
            kind: 'instruction',
            format: cand.format,
            clients: cand.clients,
            path: cand.path,
            activeForClient: true,
            contentSha256: '0'.repeat(64),
            byteCount: st.size,
            provenance: {
              source: 'repository',
              trust: 'untrusted-executor',
              mutableBy: 'repository-commit',
              path: cand.path,
              contentSha256: '0'.repeat(64),
              discoveredAt: new Date().toISOString()
            }
          });
          continue;
        }

        const rawContent = await readFile(fullPath);
        const hash = sha256(rawContent);
        const excerpt = contentMode === 'excerpt' ? rawContent.subarray(0, maxExcerptBytes).toString('utf8') : undefined;
        const target = relative(getWorkspaceRoot(), fullPath).split(sep).join('/');
        const bootstrapContent = contentMode === 'bootstrap' && cand.contentEligible !== false && contentEligiblePaths.has(target)
          ? boundedUtf8(rawContent, BOOTSTRAP_DOCUMENT_MAX_BYTES)
          : undefined;

        const item = {
          id: `ctx_inst_${sha256(cand.path).slice(0, 12)}`,
          kind: 'instruction',
          format: cand.format,
          clients: cand.clients,
          path: cand.path,
          activeForClient: true,
          contentSha256: hash,
          byteCount: st.size,
          excerpt,
          ...(bootstrapContent ? { content: bootstrapContent.text, contentTruncated: bootstrapContent.truncated } : {}),
          provenance: {
            source: 'repository',
            trust: 'untrusted-executor',
            mutableBy: 'repository-commit',
            path: cand.path,
            contentSha256: hash,
            discoveredAt: new Date().toISOString()
          }
        };
        items.push(item);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          warnings.push({ code: 'SCAN_ERROR', path: cand.path, message: String(err?.message || err) });
        }
      }
    }
  }

  // Known language manifests
  const candidateManifestPaths = [
    { path: 'package.json', format: 'npm/node' },
    { path: 'Cargo.toml', format: 'cargo/rust' },
    { path: 'pyproject.toml', format: 'poetry/flit/python' },
    { path: 'go.mod', format: 'go' },
    { path: 'pom.xml', format: 'maven/java' },
    { path: 'build.gradle', format: 'gradle/java' },
    { path: 'composer.json', format: 'composer/php' },
    { path: 'Gemfile', format: 'bundler/ruby' },
    { path: 'Makefile', format: 'make' },
    { path: 'justfile', format: 'just' }
  ];

  if (include.has('languages') || include.has('test_commands')) {
    for (const cand of candidateManifestPaths) {
      if (checkDeadline()) break;
      if (scannedFiles >= maxFiles) {
        truncated = true;
        if (!truncationReasons.includes('file-count')) truncationReasons.push('file-count');
        break;
      }
      try {
        const fullPath = await safePath(cand.path);
        const st = await lstat(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        scannedFiles++;
        scannedSourceBytes += st.size;

        if (st.size > maxPerFileBytes) {
          warnings.push({ code: 'FILE_TOO_LARGE', path: cand.path, message: `file size ${st.size} exceeds maximum parse bound ${maxPerFileBytes}` });
          if (include.has('languages')) {
            items.push({
              id: `ctx_lang_${sha256(cand.path).slice(0, 12)}`,
              kind: 'language-manifest',
              format: cand.format,
              clients: ['all'],
              path: cand.path,
              activeForClient: true,
              contentSha256: '0'.repeat(64),
              byteCount: st.size,
              provenance: {
                source: 'repository',
                trust: 'untrusted-executor',
                mutableBy: 'repository-commit',
                path: cand.path,
                contentSha256: '0'.repeat(64),
                discoveredAt: new Date().toISOString()
              }
            });
          }
          continue;
        }

        const rawContent = await readFile(fullPath);
        const hash = sha256(rawContent);

        if (include.has('languages')) {
          items.push({
            id: `ctx_lang_${sha256(cand.path).slice(0, 12)}`,
            kind: 'language-manifest',
            format: cand.format,
            clients: ['all'],
            path: cand.path,
            activeForClient: true,
            contentSha256: hash,
            byteCount: st.size,
            provenance: {
              source: 'repository',
              trust: 'untrusted-executor',
              mutableBy: 'repository-commit',
              path: cand.path,
              contentSha256: hash,
              discoveredAt: new Date().toISOString()
            }
          });
        }

        // Static test command extraction
        if (include.has('test_commands')) {
          if (cand.path === 'package.json') {
            try {
              const pkg = JSON.parse(rawContent.toString('utf8'));
              if (pkg.scripts && typeof pkg.scripts === 'object') {
                for (const scriptName of ['test', 'lint', 'build', 'typecheck']) {
                  if (typeof pkg.scripts[scriptName] === 'string') {
                    items.push({
                      id: `ctx_cmd_npm_${scriptName}`,
                      kind: 'test-command',
                      format: 'npm-script',
                      clients: ['all'],
                      path: 'package.json',
                      appliesTo: scriptName,
                      activeForClient: true,
                      contentSha256: sha256(`npm run ${scriptName}`),
                      byteCount: Buffer.byteLength(`npm run ${scriptName}`),
                      excerpt: `npm run ${scriptName}: ${pkg.scripts[scriptName].slice(0, 120)}`,
                      provenance: {
                        source: 'repository',
                        trust: 'untrusted-executor',
                        mutableBy: 'repository-commit',
                        path: 'package.json',
                        contentSha256: hash,
                        discoveredAt: new Date().toISOString()
                      }
                    });
                  }
                }
              }
            } catch { /* json parse error ignored */ }
          } else if (cand.path === 'Cargo.toml') {
            items.push({
              id: 'ctx_cmd_cargo_test',
              kind: 'test-command',
              format: 'cargo-test',
              clients: ['all'],
              path: 'Cargo.toml',
              activeForClient: true,
              contentSha256: sha256('cargo test'),
              byteCount: 10,
              excerpt: 'cargo test',
              provenance: {
                source: 'repository',
                trust: 'untrusted-executor',
                mutableBy: 'repository-commit',
                path: 'Cargo.toml',
                contentSha256: hash,
                discoveredAt: new Date().toISOString()
              }
            });
          } else if (cand.path === 'go.mod') {
            items.push({
              id: 'ctx_cmd_go_test',
              kind: 'test-command',
              format: 'go-test',
              clients: ['all'],
              path: 'go.mod',
              activeForClient: true,
              contentSha256: sha256('go test ./...'),
              byteCount: 13,
              excerpt: 'go test ./...',
              provenance: {
                source: 'repository',
                trust: 'untrusted-executor',
                mutableBy: 'repository-commit',
                path: 'go.mod',
                contentSha256: hash,
                discoveredAt: new Date().toISOString()
              }
            });
          }
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          warnings.push({ code: 'SCAN_ERROR', path: cand.path, message: String(err?.message || err) });
        }
      }
    }
  }

  // Discovered skills summary
  if (include.has('skills')) {
    try {
      const skills = await skillEntries();
      for (const s of skills) {
        const relPath = s.root.startsWith('/') ? s.file : `${s.root}/${s.name}/SKILL.md`;
        items.push({
          id: `ctx_skill_${s.name}`,
          kind: 'skill-summary',
          format: 'skill-md',
          partition: s.source,
          clients: ['all'],
          path: relPath,
          activeForClient: true,
          contentSha256: s.contentSha256 || '0'.repeat(64),
          byteCount: 0,
          excerpt: `Skill "${s.name}" (selected: ${s.selectedSource}${s.shadowed.length > 0 ? `, shadows ${s.shadowed.length}` : ''})`,
          provenance: {
            source: s.source,
            trust: s.source === 'built-in' ? 'trusted-control-plane' : s.source === 'owner' ? 'owner-controlled' : 'untrusted-executor',
            mutableBy: s.source === 'built-in' ? 'release' : s.source === 'owner' ? 'owner' : s.source === 'workspace' ? 'workspace-process' : 'repository-commit',
            path: relPath,
            contentSha256: s.contentSha256 || '0'.repeat(64),
            discoveredAt: new Date().toISOString()
          }
        });
      }
    } catch { /* skills discovery is non-blocking */ }
  }

  // Calculate size and apply budget limit
  let accumulatedBytes = 0;
  const budgetedItems = [];
  for (const it of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(it));
    if (accumulatedBytes + itemBytes > budgetBytes) {
      truncated = true;
      if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
      // A bootstrap snapshot keeps scanning so one large client-specific file cannot crowd out
      // smaller shared guidance, and names each dropped file instead of losing it silently.
      if (contentMode === 'bootstrap') {
        warnings.push({ code: 'BUDGET_EXCEEDED', path: it.path, message: `omitted: the guidance snapshot budget of ${budgetBytes} bytes is spent` });
        continue;
      }
      break;
    }
    budgetedItems.push(it);
    accumulatedBytes += itemBytes;
  }

  return {
    contractVersion: 1,
    returnedBytes: accumulatedBytes,
    scannedFiles,
    scannedSourceBytes,
    truncated,
    truncationReasons,
    items: budgetedItems,
    warnings
  };
}

async function hookEntries() {
  try {
    const path = await safePath('.cloud-harness/hooks.json');
    const content = await readFile(path, 'utf8');
    const manifestSha256 = sha256(content);
    const parsed = JSON.parse(content);
    
    // Check if new declarative JSON format (version: 1, hooks: Array)
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.hooks)) {
      const hooks = parsed.hooks.map((h) => ({
        name: h.name,
        events: Array.isArray(h.events) ? h.events : (h.event ? [h.event] : ['manual']),
        argv: Array.isArray(h.argv) ? h.argv : (typeof h.command === 'string' ? ['/bin/bash', '-lc', h.command] : []),
        cwd: typeof h.cwd === 'string' ? h.cwd : '.',
        order: typeof h.order === 'number' ? h.order : 100,
        timeoutMs: typeof h.timeoutMs === 'number' ? h.timeoutMs : 60000,
        maxOutputBytes: typeof h.maxOutputBytes === 'number' ? h.maxOutputBytes : 65536,
        failurePolicy: h.failurePolicy === 'block' ? 'block' : 'warn',
        manifestSha256
      }));
      return { manifestSha256, hooks };
    }

    // Legacy format: { [name]: "command string" }
    if (parsed && typeof parsed === 'object') {
      const hooks = Object.entries(parsed).map(([name, cmd]) => ({
        name,
        events: ['manual'],
        argv: ['/bin/bash', '-lc', String(cmd)],
        cwd: '.',
        order: 100,
        timeoutMs: 60000,
        maxOutputBytes: 65536,
        failurePolicy: 'warn',
        manifestSha256
      }));
      return { manifestSha256, hooks };
    }
    return { manifestSha256, hooks: [] };
  } catch {
    return { manifestSha256: null, hooks: [] };
  }
}


const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Whether a file cannot round-trip through `files_read` text: a NUL byte or any invalid UTF-8
 * sequence. `content` is decoded lossily (U+FFFD) while `sha256` covers the raw bytes, so writing
 * such content back would pass the `expectedSha256` fence and corrupt the file. Judged on the whole
 * file, never on the returned window, so a multi-byte character split at a window edge does not
 * make a text file look binary.
 */
function isBinaryContent(buffer) {
  if (buffer.includes(0)) return true;
  try { strictUtf8.decode(buffer); return false; } catch { return true; }
}

const handlers = {
  async workspace_context(input) {
    const manifest = await scanWorkspaceContext(input);
    return ok('Workspace context scanned', { manifest });
  },
  async workspace_context_scan(input) {
    const manifest = await scanWorkspaceContext(input);
    return ok('Workspace context scanned', { manifest });
  },
  /**
   * Runner-internal: the repository-guidance snapshot behind agent bootstrap. A matching
   * `knownFingerprint` means no candidate changed, so content is neither read nor returned.
   */
  async workspace_bootstrap_context(input) {
    const fingerprint = await instructionFingerprint();
    if (typeof input.knownFingerprint === 'string' && input.knownFingerprint === fingerprint) {
      return ok('Repository guidance unchanged', { fingerprint, unchanged: true });
    }
    const manifest = await scanWorkspaceContext({ include: ['instructions'], clientProfile: 'all', contentMode: 'bootstrap' });
    return ok('Repository guidance scanned', { fingerprint, unchanged: false, manifest });
  },
  async files_list(input) {
    const target = await safePath(input.path ?? '.');
    const entries = (await readdir(target, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    const offset = Number(input.cursor ?? 0);
    const limit = input.limit ?? 100;
    const page = entries.slice(offset, offset + limit).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file' }));
    const next = offset + page.length < entries.length ? String(offset + page.length) : undefined;
    return ok(`Listed ${page.length} entries`, { path: input.path ?? '.', entries: page }, next ? { cursor: next } : {});
  },
  async files_read(input) {
    const target = await safePath(input.path);
    const value = await readFile(target);
    const totalBytes = value.length;
    const fileSha = sha256(value);
    const fileTag = fileSha.slice(0, 16);
    const binary = isBinaryContent(value);
    // Each page is decoded on its own, so a text page ends on a UTF-8 character boundary and joined
    // pages reproduce the file. Binary content has no character boundaries and already decodes lossily,
    // so its pages keep the exact requested byte length.
    const pageEnd = (start, limit) => binary ? Math.min(totalBytes, start + limit) : utf8PageEnd(value, start, limit);

    let offset = input.offset ?? 0;
    if (input.cursor !== undefined) {
      const raw = String(input.cursor);
      const parts = raw.split(':');
      offset = Number(parts[0]);
      if (!Number.isSafeInteger(offset) || offset < 0) return fail('INVALID_INPUT', 'invalid cursor offset');
      if (parts.length > 1 && parts[1] && parts[1] !== fileTag) {
        return fail('CONFLICT', 'stale cursor: file changed since initial read', false);
      }
    }

    // An offset at the end reads an empty final page; one past it names no byte of this file, so it is
    // refused rather than reported as a negative length.
    if (!Number.isSafeInteger(offset) || offset < 0) return fail('INVALID_INPUT', 'invalid offset');
    if (offset > totalBytes) {
      return fail('INVALID_INPUT', `offset ${offset} is beyond the end of the file (${totalBytes} bytes)`);
    }

    // readAll is a 1 MiB page that honours offset and cursor like any other, so a truncated readAll
    // continues from its cursor instead of returning the first page again.
    const limit = input.readAll ? 1_048_576 : (input.limit ?? 65_536);
    const end = pageEnd(offset, limit);
    const isTruncated = end < totalBytes;
    return ok(isTruncated ? `Read ${end - offset} of ${totalBytes} bytes (truncated; continue with the cursor)` : `Read ${end - offset} bytes`, {
      path: input.path,
      content: value.subarray(offset, end).toString('utf8'),
      sha256: fileSha,
      bytesReturned: end - offset,
      totalBytes,
      eof: !isTruncated,
      binary
    }, isTruncated ? { truncated: true, cursor: `${end}:${fileTag}` } : { truncated: false });
  },
  async files_write(input) {
    const target = await safePath(input.path, true);
    if (input.expectedSha256) {
      let current;
      try { current = await readFile(target); } catch { return fail('CONFLICT', 'target does not exist for expectedSha256'); }
      if (sha256(current) !== input.expectedSha256) return fail('CONFLICT', 'file changed since it was read');
    }
    const temporary = `${target}.cloud-harness-${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(temporary, input.content, { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
    return ok('File written', { path: input.path, bytes: Buffer.byteLength(input.content), sha256: sha256(input.content) });
  },
  async artifacts_restore(input) {
    if (!input.path || typeof input.path !== 'string') return fail('INVALID_INPUT', 'invalid destination path');
    if (typeof input.contentBase64 !== 'string') return fail('INVALID_INPUT', 'contentBase64 is required');
    let target;
    try {
      target = await safeBatchFilePath(input.path, true);
    } catch {
      return fail('INVALID_INPUT', `path ${input.path} escapes workspace`);
    }
    let exists = false;
    try {
      const st = await lstat(target);
      exists = true;
      if (st.isDirectory()) return fail('INVALID_INPUT', 'destination path is a directory');
    } catch (err) {
      if (err?.code !== 'ENOENT') return fail('INTERNAL_ERROR', `failed to inspect ${input.path}`);
    }
    if (exists && !input.overwrite) {
      return fail('CONFLICT', 'destination file already exists');
    }
    const content = Buffer.from(input.contentBase64, 'base64');
    const contentSha = sha256(content);
    if (input.expectedSha256 && contentSha !== input.expectedSha256) {
      return fail('CONFLICT', 'artifact hash mismatch');
    }
    const targetDir = dirname(target);
    await mkdir(targetDir, { recursive: true });
    const temporary = join(targetDir, `.cloud-harness-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
      if (input.overwrite) {
        await rename(temporary, target);
      } else {
        // link() refuses an existing destination atomically, so a file created after the
        // existence check above is never replaced when the caller did not ask to overwrite.
        try {
          await placeEntryExclusively(temporary, target);
        } catch (err) {
          if (err?.code === 'EEXIST') return fail('CONFLICT', 'destination file already exists');
          throw err;
        }
      }
    } finally {
      await rm(temporary, { force: true });
    }
    return ok('Artifact restored to workspace', { path: input.path, sizeBytes: content.length, sha256: contentSha });
  },
  async files_write_batch(input) {
    if (!Array.isArray(input.files) || input.files.length === 0) {
      return fail('INVALID_INPUT', 'files array is required and cannot be empty');
    }
    const createParents = input.createParents !== false;
    const atomic = input.atomic !== false;
    if (input.files.some((f) => f?.createOnly === true && (!atomic || f.expectedSha256))) {
      return fail('INVALID_INPUT', 'createOnly requires atomic and cannot be combined with expectedSha256');
    }
    const prepared = [];
    const normalizedPaths = input.files.map((f) => posix.normalize(f.path.replaceAll('\\', '/')).replace(/\/+$/, ''));
    const seenPaths = new Set();
    for (const path of normalizedPaths) {
      // Two entries for one path would let the later one silently replace the earlier.
      if (seenPaths.has(path)) return fail('INVALID_INPUT', `duplicate path in batch: ${path}`);
      seenPaths.add(path);
    }
    for (let i = 0; i < normalizedPaths.length; i++) {
      for (let j = 0; j < normalizedPaths.length; j++) {
        if (i !== j && normalizedPaths[j].startsWith(`${normalizedPaths[i]}/`)) {
          return fail('CONFLICT', `ancestor conflict: ${normalizedPaths[i]} is both a file and parent of ${normalizedPaths[j]}`);
        }
      }
    }
    for (const item of input.files) {
      if (!item.path || typeof item.path !== 'string') return fail('INVALID_INPUT', 'invalid file path');
      if (typeof item.content !== 'string') return fail('INVALID_INPUT', `content for ${item.path} must be string`);
      let target;
      try {
        target = await safeBatchFilePath(item.path, createParents);
      } catch {
        return fail('INVALID_INPUT', `path ${item.path} escapes workspace`);
      }
      const createOnly = item.createOnly === true;
      if (createOnly) {
        try {
          await lstat(target);
          return fail('CONFLICT', `file ${item.path} already exists and createOnly refuses to replace it`);
        } catch (err) {
          if (err?.code !== 'ENOENT') return fail('INTERNAL_ERROR', `failed to inspect ${item.path}`);
        }
      }
      let existingContent = null;
      let exists = false;
      try {
        existingContent = await readFile(target);
        exists = true;
      } catch (err) {
        if (err?.code !== 'ENOENT') return fail('INTERNAL_ERROR', `failed to inspect ${item.path}`);
      }
      if (item.expectedSha256) {
        if (!exists) return fail('CONFLICT', `target ${item.path} does not exist for expectedSha256`);
        if (sha256(existingContent) !== item.expectedSha256) return fail('CONFLICT', `file ${item.path} changed since it was read`);
      }
      prepared.push({
        path: item.path,
        target,
        content: item.content,
        exists,
        createOnly,
        originalContent: existingContent,
        parentDir: dirname(target)
      });
    }

    const tempFiles = [];
    const placed = [];
    const createdDirs = new Set();
    const writtenResults = [];
    let createdCount = 0;
    let updatedCount = 0;

    try {
      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i];
        if (createParents) {
          let firstCreated;
          try {
            firstCreated = withoutWin32Namespace(await mkdir(item.parentDir, { recursive: true, mode: 0o700 }));
          } catch (err) {
            if (err?.code !== 'EEXIST') throw err;
          }
          // mkdir reports the outermost directory it created; every directory from there down to the
          // parent is this call's, and a rollback removes them again.
          for (let dir = item.parentDir; firstCreated && dir.length >= firstCreated.length; dir = dirname(dir)) {
            createdDirs.add(dir);
            if (dir === firstCreated) break;
          }
        }
        const batchId = randomBytes(8).toString('hex');
        const tempPath = `${item.target}.cloud-harness-batch-${process.pid}-${batchId}-${i}.tmp`;
        tempFiles.push({ tempPath, target: item.target, item });
        await writeFile(tempPath, item.content, { mode: 0o600, flag: 'wx' });
      }

      // Create-only entries go first, placed with link(), which refuses an existing path atomically.
      // A path that appeared after the checks above therefore aborts the batch before any existing
      // file is replaced, and the rollback removes only the entries this call placed.
      const ordered = [...tempFiles.filter((entry) => entry.item.createOnly), ...tempFiles.filter((entry) => !entry.item.createOnly)];
      for (const { tempPath, target, item } of ordered) {
        if (item.createOnly) {
          let identity;
          try {
            identity = await placeEntryExclusively(tempPath, target);
          } catch (err) {
            if (err?.code === 'EEXIST') throw new BatchCreateOnlyConflict(item.path);
            throw err;
          }
          placed.push({ item, identity });
          await rm(tempPath, { force: true });
        } else {
          await rename(tempPath, target);
          placed.push({ item });
        }
      }
      for (const item of prepared) {
        const status = item.exists ? 'updated' : 'created';
        if (item.exists) updatedCount++;
        else createdCount++;
        writtenResults.push({
          path: item.path,
          sha256: sha256(item.content),
          bytes: Buffer.byteLength(item.content),
          status,
          // Lets a caller tell a create-only write from a worker that predates the flag and ignored it.
          ...(item.createOnly ? { createOnly: true } : {})
        });
      }
    } catch (error) {
      for (const { tempPath } of tempFiles) {
        try { await rm(tempPath, { force: true }); } catch { /* temporary file cleanup */ }
      }
      if (atomic) {
        for (const { item, identity } of placed.reverse()) {
          try {
            if (identity) {
              await removePlacedEntry(item.target, identity);
            } else if (item.exists) {
              const rollbackTemp = `${item.target}.cloud-harness-rollback-${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
              await writeFile(rollbackTemp, item.originalContent, { mode: 0o600, flag: 'wx' });
              await rename(rollbackTemp, item.target);
            } else {
              await rm(item.target, { force: true });
            }
          } catch { /* rollback error ignore */ }
        }
        // Innermost first, and rmdir only: a directory another writer put anything into is kept.
        for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
          try { await rmdir(dir); } catch { /* not empty or already gone */ }
        }
      }
      if (error instanceof BatchCreateOnlyConflict) return fail('CONFLICT', error.message);
      return fail('INTERNAL_ERROR', error instanceof Error ? error.message : 'batch write failed');
    }

    return ok(`Batch wrote ${writtenResults.length} files (${createdCount} created, ${updatedCount} updated)`, {
      createdCount,
      updatedCount,
      totalFiles: writtenResults.length,
      files: writtenResults
    });
  },
  async files_apply_patch(input) {
    const target = await safePath(input.path);
    // Fence on the raw bytes, the digest files_read reports. A binary file never round-trips through
    // a string, so it is refused rather than rewritten as lossy UTF-8.
    const bytes = await readFile(target);
    if (input.expectedSha256 && sha256(bytes) !== input.expectedSha256) return fail('CONFLICT', 'file changed since it was read');
    if (isBinaryContent(bytes)) return fail('INVALID_INPUT', 'files_apply_patch edits UTF-8 text files only; this file is binary');
    const current = bytes.toString('utf8');
    const first = current.indexOf(input.oldText);
    if (first < 0) return fail('CONFLICT', 'oldText was not found');
    if (current.indexOf(input.oldText, first + Math.max(1, input.oldText.length)) >= 0) return fail('CONFLICT', 'oldText is not unique');
    const next = current.slice(0, first) + input.newText + current.slice(first + input.oldText.length);
    const temporary = `${target}.cloud-harness-patch-${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(temporary, next, { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
    return ok('Patch applied', { path: input.path, sha256: sha256(next) });
  },
  async files_delete(input) {
    const target = await safeEntryPath(input.path);
    const metadata = await lstat(target);
    if (input.expectedSha256) {
      if (!metadata.isFile()) return fail('INVALID_INPUT', 'expectedSha256 is valid only for files');
      if (sha256(await readFile(target)) !== input.expectedSha256) return fail('CONFLICT', 'file changed since it was read');
    }
    if (metadata.isDirectory() && !input.recursive) return fail('CONFLICT', 'directory deletion requires recursive=true');
    await rm(target, { recursive: Boolean(input.recursive), force: false });
    return ok('Path deleted', { path: input.path, type: metadata.isDirectory() ? 'directory' : metadata.isSymbolicLink() ? 'symlink' : 'file' });
  },
  async files_move(input) {
    const source = await safeEntryPath(input.source);
    const destination = await safeEntryPath(input.destination, true);
    if (source === destination) return ok('Path already at destination', { source: input.source, destination: input.destination });
    let alias = false;
    try {
      const destinationMetadata = await lstat(destination);
      // On a case-insensitive file system a case-only rename (Foo -> foo) finds the source
      // itself at the destination; removing it as an existing destination would delete the
      // only copy. A destination that is only another name of the source is renamed in place.
      alias = await aliasOfSource(source, destination, destinationMetadata);
      if (alias === 'same') return ok('Path already at destination', { source: input.source, destination: input.destination });
      if (!alias && !input.overwrite) return fail('CONFLICT', 'destination already exists');
      if (!alias && destinationMetadata.isDirectory()) return fail('CONFLICT', 'overwrite does not replace directories');
      if (!alias) await rm(destination, { force: false });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (alias) {
      await renameAlias(source, destination);
      return ok('Path moved', { source: input.source, destination: input.destination });
    }
    if (input.overwrite) {
      await rename(source, destination);
    } else if ((await lstat(source)).isDirectory()) {
      // rename() replaces an empty directory, so claim the destination with an exclusive
      // mkdir() first; rename() then replaces only that placeholder, and refuses it once
      // anything was put inside. A worker stopped between the two calls leaves an empty
      // directory. This relies on POSIX rename(2). Windows will not rename a directory onto
      // another one, and this worker also runs on the host in win32 local stdio mode, so
      // there the directory is renamed straight onto the name found free above: an entry
      // created at the destination in between is not guarded against on that platform.
      if (process.platform === 'win32') {
        await rename(source, destination);
        return ok('Path moved', { source: input.source, destination: input.destination });
      }
      try { await mkdir(destination, { mode: 0o700 }); }
      catch (error) {
        if (error?.code === 'EEXIST') return fail('CONFLICT', 'destination already exists');
        throw error;
      }
      try { await rename(source, destination); }
      catch (error) {
        await rmdir(destination).catch(() => {});
        if (MOVE_REFUSED.includes(error?.code)) return fail('CONFLICT', 'destination already exists');
        throw error;
      }
    } else {
      // rename() would replace a file created after the check above, so the source is
      // placed exclusively and then removed. A worker stopped in between leaves both
      // names; a retry then reports CONFLICT.
      let placed;
      try { placed = await placeEntryExclusively(source, destination); }
      catch (error) {
        if (error?.code === 'EEXIST') return fail('CONFLICT', 'destination already exists');
        throw error;
      }
      try { await rm(source, { force: false }); }
      catch (error) {
        // The source already vanished: the destination is now the only copy, keep it.
        if (error?.code !== 'ENOENT') {
          await removePlacedEntry(destination, placed);
          throw error;
        }
      }
    }
    return ok('Path moved', { source: input.source, destination: input.destination });
  },
  async files_mkdir(input) {
    const target = input.recursive ? await safeRecursiveCreatePath(input.path) : await safeEntryPath(input.path, true);
    try { await mkdir(target, { recursive: input.recursive, mode: 0o700 }); }
    catch (error) {
      if (error?.code !== 'EEXIST' || !(await lstat(target)).isDirectory()) throw error;
    }
    const root = getWorkspaceRoot();
    const actual = await realpath(target);
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error('directory escapes workspace');
    return ok('Directory created', { path: input.path });
  },
  async grep_search(input) {
    const target = await safePath(input.path ?? '.');
    const args = ['--line-number', '--column', '--no-heading', '--color', 'never', '--max-count', String(input.maxResults ?? 100)];
    if (input.glob) args.push('--glob', input.glob);
    args.push('--', input.pattern, target);
    const result = await command('rg', args, { timeoutMs: 30_000, maxBytes: 262_144 });
    if (![0, 1].includes(result.exitCode)) return fail('INTERNAL_ERROR', result.output || 'search failed');
    return ok('Search complete', { matches: result.output.split('\n').filter(Boolean).slice(0, input.maxResults ?? 100) }, { truncated: result.truncated });
  },
  async symbols_search(input) {
    const target = await safePath(input.path ?? '.');
    const args = ['--output-format=json', '--fields=+nK', '--extras=-F', '--recurse=yes', '--sort=no', '-f', '-'];
    if (input.language) args.push(`--languages=${input.language}`);
    args.push(target);
    const result = await command('ctags', args, { timeoutMs: 60_000, maxBytes: MAX_INTERNAL_OUTPUT });
    if (result.exitCode !== 0) return fail('INTERNAL_ERROR', result.output || 'symbol indexing failed');
    const query = input.query.toLocaleLowerCase();
    const maxResults = input.maxResults ?? 100;
    const symbols = [];
    for (const line of result.output.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry.name !== 'string' || !entry.name.toLocaleLowerCase().includes(query)) continue;
        const root = getWorkspaceRoot();
        const path = typeof entry.path === 'string' && entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.path;
        symbols.push({ name: entry.name, path, line: entry.line, kind: entry.kind, language: entry.language, scope: entry.scope });
        if (symbols.length >= maxResults) break;
      } catch { /* ignore non-JSON diagnostic lines */ }
    }
    return ok(`Found ${symbols.length} symbol definitions`, { symbols }, { truncated: result.truncated || symbols.length >= maxResults });
  },
  async symbols_references(input) {
    const target = await safePath(input.path ?? '.');
    const args = ['--line-number', '--column', '--no-heading', '--color', 'never', '--fixed-strings', '--word-regexp'];
    if (input.glob) args.push('--glob', input.glob);
    args.push('--', input.symbol, target);
    const result = await command('rg', args, { timeoutMs: 30_000, maxBytes: 262_144 });
    if (![0, 1].includes(result.exitCode)) return fail('INTERNAL_ERROR', result.output || 'reference search failed');
    const maxResults = input.maxResults ?? 100;
    const references = result.output.split('\n').filter(Boolean).slice(0, maxResults);
    return ok(`Found ${references.length} lexical references`, { references }, { truncated: result.truncated || result.output.split('\n').filter(Boolean).length > maxResults });
  },
  async exec_run(input) {
    const cwd = await safePath(input.cwd ?? '.');
    // A structured argv runs as exactly one process with exactly these arguments: no shell parses it,
    // so it is the argv the runner's policy gate analyzed. The program resolves against the same PATH
    // the login shell builds (/etc/profile.d/harness.sh puts the harness wrappers, such as npx, first).
    // `env` was validated by the runner against the platform allowlist; it is layered over the
    // executor environment and never logged.
    const extra = execEnvironment(input.env);
    const result = Array.isArray(input.argv)
      ? await command(input.argv[0], input.argv.slice(1), { cwd, env: { ...argvEnvironment(), ...extra }, timeoutMs: input.timeoutMs, maxBytes: input.maxOutputBytes })
      : await command('/bin/bash', ['-lc', input.command], { cwd, env: { ...process.env, ...extra }, timeoutMs: input.timeoutMs, maxBytes: input.maxOutputBytes });
    return ok(`Command exited with ${result.exitCode}`, result, { truncated: result.truncated });
  },
  async git_status() {
    const result = await git(['status', '--short', '--branch', '--untracked-files=all']);
    return ok('Git status', { output: result.output, exitCode: result.exitCode }, { truncated: result.truncated });
  },
  async git_diff(input) {
    const args = ['diff', '--no-ext-diff', '--no-textconv'];
    if (input.staged) args.push('--cached');
    if (input.path) args.push('--', input.path);

    const offset = input.cursor ? Number(String(input.cursor).split(':')[0]) : 0;
    const result = await git(args, { maxBytes: 10_485_760 });
    if (result.truncated) {
      return fail('LIMIT_EXCEEDED', 'diff exceeds maximum supported size (10 MB); narrow scope with a path filter', false);
    }
    const buffer = Buffer.from(result.output, 'utf8');
    const totalBytes = buffer.length;
    const diffSignature = sha256(buffer).slice(0, 16);

    if (input.cursor !== undefined) {
      const raw = String(input.cursor);
      const parts = raw.split(':');
      const parsedOffset = Number(parts[0]);
      if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0) return fail('INVALID_INPUT', 'invalid cursor offset');
      if (parts.length > 1 && parts[1] && parts[1] !== diffSignature) {
        return fail('CONFLICT', 'stale cursor: working tree or index diff changed since initial read', false);
      }
    }

    const effectiveLimit = input.readAll ? 1_048_576 : (input.limit ?? 65_536);
    const end = utf8PageEnd(buffer, offset, effectiveLimit);
    const sliceBuffer = buffer.subarray(offset, end);
    const sliceText = sliceBuffer.toString('utf8');
    const isTruncated = end < totalBytes;
    return ok('Git diff', {
      output: sliceText,
      exitCode: result.exitCode,
      bytesReturned: sliceBuffer.length,
      totalBytes,
      eof: !isTruncated
    }, isTruncated ? { truncated: true, cursor: `${end}:${diffSignature}` } : { truncated: false });
  },
  async git_log(input) {
    const headRes = await git(['rev-parse', 'HEAD']).catch(() => ({ output: '' }));
    const headSha = headRes.output.trim().slice(0, 16) || 'empty';
    let offset = 0;
    if (input.cursor !== undefined) {
      const raw = String(input.cursor);
      const parts = raw.split(':');
      offset = Number(parts[0]);
      if (!Number.isSafeInteger(offset) || offset < 0) return fail('INVALID_INPUT', 'invalid cursor offset');
      if (parts.length > 1 && parts[1] && parts[1] !== headSha) {
        return fail('CONFLICT', 'stale cursor: commit history changed since initial log', false);
      }
    }

    const limit = input.readAll ? 500 : (input.limit ?? 20);
    const fetchCount = Math.min(501, offset + limit + 1);
    const result = await git(['log', `-${fetchCount}`, '--date=iso-strict', '--pretty=format:%H%x09%aI%x09%an%x09%s']);
    const lines = result.output.split('\n').filter(Boolean);
    const pageLines = lines.slice(offset, offset + limit);
    const hasMore = lines.length > offset + limit;
    const nextCursor = hasMore ? `${offset + pageLines.length}:${headSha}` : undefined;
    return ok('Git log', {
      output: pageLines.join('\n'),
      exitCode: result.exitCode,
      count: pageLines.length,
      totalCount: lines.length,
      eof: !hasMore
    }, hasMore ? { truncated: true, cursor: nextCursor } : { truncated: false });
  },
  async git_branch(input) {
    let args;
    if (input.action === 'list') args = ['branch', '--list', '--format=%(refname:short)'];
    else if (input.action === 'create') args = ['branch', input.name, ...(input.startPoint ? [input.startPoint] : [])];
    else args = ['branch', input.force ? '-D' : '-d', input.name];
    const result = await git(args);
    return result.exitCode === 0 ? ok('Git branch operation complete', { output: result.output }) : fail('CONFLICT', result.output || 'Git branch operation failed');
  },
  async git_checkout(input) {
    const result = await git(['checkout', ...(input.create ? ['-b'] : []), input.ref]);
    return result.exitCode === 0 ? ok('Git checkout complete', { output: result.output }) : fail('CONFLICT', result.output || 'Git checkout failed');
  },
  async git_add(input) {
    const args = ['add'];
    if (input.all) args.push('--all');
    else args.push('--', ...input.paths);
    const result = await git(args);
    return result.exitCode === 0 ? ok('Git changes staged', { output: result.output }) : fail('CONFLICT', result.output || 'Git add failed');
  },
  async git_commit(input) {
    if (input.all) {
      const add = await git(['add', '--all']);
      if (add.exitCode !== 0) return fail('CONFLICT', add.output || 'Git add failed');
    }
    const identity = gitIdentityArgs(input);
    const result = await git([...identity.args, 'commit', '--no-gpg-sign', '-m', input.message]);
    return result.exitCode === 0 ? ok('Git commit created', { output: result.output, authorName: identity.name, authorEmail: identity.email }) : gitFailure(result.output, 'Git commit failed');
  },
  async git_fetch(input) {
    // History options only deepen a shallow checkout; a complete checkout is never cut back.
    const history = [];
    if (input.depth || input.shallowSince || input.unshallow) {
      const shallow = await git(['rev-parse', '--is-shallow-repository']);
      if (shallow.output.trim() === 'true') {
        if (input.unshallow) history.push('--unshallow');
        else if (input.depth) history.push(`--depth=${Number(input.depth)}`);
        else history.push(`--shallow-since=${input.shallowSince}`);
      }
    }
    const result = await git(['fetch', '--no-tags', ...history, input.remote ?? 'origin', ...(input.refspec ? [input.refspec] : [])], { timeoutMs: 120_000 });
    return result.exitCode === 0 ? ok('Git fetch complete', { output: result.output }) : fail('UNAVAILABLE', result.output || 'Git fetch failed', true);
  },
  async git_merge(input) {
    const args = [...await mergeIdentityArgs(input), 'merge', '--no-edit', '--no-gpg-sign'];
    if (input.fastForward === 'only') args.push('--ff-only');
    if (input.fastForward === 'never') args.push('--no-ff');
    if (input.message) args.push('-m', input.message);
    args.push(input.ref);
    const result = await git(args, { timeoutMs: 120_000 });
    return result.exitCode === 0 ? ok('Git merge complete', { output: result.output }) : gitFailure(result.output, 'Git merge failed');
  },
  async git_rebase(input) {
    // Replayed commits keep their original author; the identity only becomes their committer.
    // `--no-gpg-sign` is refused alongside `--continue`, so signing is disabled through config instead.
    const args = [...await mergeIdentityArgs(input), '-c', 'commit.gpgsign=false', 'rebase'];
    if (input.action === 'continue') args.push('--continue');
    else if (input.action === 'abort') args.push('--abort');
    else args.push(input.upstream);
    const result = await git(args, { timeoutMs: 120_000, env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } });
    return result.exitCode === 0 ? ok(`Git rebase ${input.action} complete`, { output: result.output }) : gitFailure(result.output, `Git rebase ${input.action} failed`);
  },
  async worktrees_list() {
    const result = await git(['worktree', 'list', '--porcelain']);
    return ok('Git worktrees', { output: result.output });
  },
  async worktrees_create(input) {
    const location = `.worktrees/${input.name}`;
    await safePath('.worktrees', true).then((path) => mkdir(path, { recursive: true }));
    const result = await git(['worktree', 'add', ...(input.createBranch ? ['-b', input.name] : []), location, input.ref]);
    return result.exitCode === 0 ? ok('Worktree created', { name: input.name, path: location, output: result.output }) : fail('CONFLICT', result.output || 'Worktree creation failed');
  },
  async worktrees_remove(input) {
    const location = `.worktrees/${input.name}`;
    const result = await git(['worktree', 'remove', ...(input.force ? ['--force'] : []), location]);
    return result.exitCode === 0 ? ok('Worktree removed', { name: input.name, output: result.output }) : fail('CONFLICT', result.output || 'Worktree removal failed');
  },
  async skills_list(input = {}) {
    const entries = await skillEntries();
    const limit = input.limit || 50;
    const offset = Number(input.cursor || 0);
    const page = entries.slice(offset, offset + limit);
    const next = offset + page.length < entries.length ? String(offset + page.length) : undefined;
    const outputList = page.map((e) => ({
      name: e.name,
      selectedSource: e.selectedSource,
      source: e.source,
      root: e.root,
      contentSha256: e.contentSha256,
      ...(e.revisionId ? { revisionId: e.revisionId } : {}),
      shadowed: (input.includeShadowed ?? true) ? e.shadowed : []
    }));
    return ok(`Found ${entries.length} skills`, { skills: outputList }, next ? { cursor: next } : {});
  },
  async skills_read(input) {
    const skills = await skillEntries();
    const entry = skills.find((candidate) => candidate.name === input.name);
    if (!entry) return fail('NOT_FOUND', 'skill not found');

    const selectedCand = (input.source ? entry.allCandidates.find(c => c.source === input.source) : null) || entry.allCandidates[0];
    if (!selectedCand) return fail('NOT_FOUND', 'skill source not found');

    const content = await readFile(selectedCand.file, 'utf8');
    const offset = input.offset || 0;
    const limit = input.limit || 65536;
    const sliced = content.slice(offset, offset + limit);

    return ok('Skill read', {
      name: entry.name,
      source: selectedCand.source,
      root: selectedCand.root,
      content: sliced,
      contentSha256: selectedCand.contentSha256,
      totalBytes: content.length,
      provenance: {
        source: selectedCand.source,
        trust: selectedCand.source === 'built-in' ? 'trusted-control-plane' : selectedCand.source === 'owner' ? 'owner-controlled' : 'untrusted-executor',
        mutableBy: selectedCand.source === 'built-in' ? 'release' : selectedCand.source === 'owner' ? 'owner' : selectedCand.source === 'workspace' ? 'workspace-process' : 'repository-commit',
        path: selectedCand.file,
        contentSha256: selectedCand.contentSha256,
        ...(selectedCand.revisionId ? { revisionId: selectedCand.revisionId } : {}),
        discoveredAt: new Date().toISOString()
      }
    }, { truncated: offset + sliced.length < content.length });
  },
  async skills_roster() {
    const { entries, rosterDigest } = await skillRosterEntries();
    return ok(`Roster of ${entries.length} skills`, { entries, rosterDigest });
  },
  async skills_run(input) {
    const skills = await skillEntries();
    const entry = skills.find((candidate) => candidate.name === input.name);
    if (!entry) return fail('NOT_FOUND', 'skill not found');

    const selectedCand = (input.source ? entry.allCandidates.find(c => c.source === input.source) : null) || entry.allCandidates[0];
    if (!selectedCand) return fail('NOT_FOUND', 'skill source not found');
    let skillDir;
    if (selectedCand.source === 'built-in' || selectedCand.source === 'owner') {
      skillDir = join(selectedCand.root, entry.name);
    } else {
      skillDir = join(await safePath(selectedCand.root), entry.name);
    }
    const runId = `run-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const snapDir = `/tmp/cloud-harness-exec/${runId}`;
    await mkdir(snapDir, { recursive: true, mode: 0o700 });
    try {
      await cp(skillDir, snapDir, { recursive: true, verbatimSymlinks: true });
      let currentBundleDigest;
      try {
        currentBundleDigest = await computeSkillBundleDigest(snapDir);
      } catch (err) {
        return fail('CONFLICT', `skill integrity validation failed: ${err instanceof Error ? err.message : String(err)}`, false);
      }
      const snapScriptPath = join(snapDir, 'scripts', input.script);
      let actualScriptSha = null;
      try {
        const snapScriptContent = await readFile(snapScriptPath);
        actualScriptSha = sha256(snapScriptContent);
      } catch {
        const altScriptPath = join(snapDir, input.script);
        try {
          const snapScriptContent = await readFile(altScriptPath);
          actualScriptSha = sha256(snapScriptContent);
        } catch {
          // A revision that ships instructions but no scripts has nothing to run, which is a different
          // fact from a named script being absent, so it gets its own code instead of a generic miss.
          if (!existsSync(join(snapDir, 'scripts'))) {
            return fail('NO_EXECUTABLE_ASSETS', 'this skill revision carries instructions but no scripts to run');
          }
          return fail('NOT_FOUND', `skill script ${input.script} not found in snapshot`);
        }
      }

      const expectedSha = input.expectedContentSha256 || input.expectedSha256;
      if (!expectedSha) {
        return fail('INVALID_INPUT', 'expectedContentSha256 or expectedSha256 is required to run a skill');
      }
      if (expectedSha !== currentBundleDigest && expectedSha !== actualScriptSha) {
        return fail('CONFLICT', `skill digest mismatch: expected ${expectedSha}, got bundle ${currentBundleDigest} (script: ${actualScriptSha})`, false);
      }

      async function makeReadOnly(dir) {
        const items = await readdir(dir, { withFileTypes: true });
        for (const item of items) {
          const full = join(dir, item.name);
          if (item.isDirectory()) {
            await makeReadOnly(full);
            await chmod(full, 0o500).catch(() => undefined);
          } else if (item.isFile()) {
            await chmod(full, 0o500).catch(() => undefined);
          }
        }
        await chmod(dir, 0o500).catch(() => undefined);
      }
      await makeReadOnly(snapDir);

      const targetExecPath = existsSync(snapScriptPath) ? snapScriptPath : join(snapDir, input.script);
      const result = await command(targetExecPath, input.args ?? [], { timeoutMs: input.timeoutMs });
      // The script runs as a local child process of this worker, under the same unprivileged UID and
      // from the verified read-only snapshot. The disposable-helper-container path is gated on an owner
      // privilege grant, so without one the run stays local, and reporting the mode keeps the caller
      // from reading an isolation guarantee into a run that does not have it.
      const executionMode = 'local';
      if (result.exitCode !== 0) {
        return {
          ok: false,
          message: `Skill script exited with ${result.exitCode}`,
          data: { ...result, executionMode },
          error: { code: 'EXECUTION_FAILED', message: `Skill script exited with ${result.exitCode}`, retryable: false },
          truncated: result.truncated
        };
      }
      return ok(`Skill script exited with ${result.exitCode}`, { ...result, executionMode }, { truncated: result.truncated });
    } finally {
      await chmod(snapDir, 0o700).catch(() => undefined);
      await rm(snapDir, { recursive: true, force: true }).catch(() => undefined);
    }
  },
  async hooks_list(input = {}) {
    const { manifestSha256, hooks } = await hookEntries();
    let filtered = hooks;
    if (input.event) {
      filtered = hooks.filter(h => h.events.includes(input.event));
    }
    const limit = input.limit || 50;
    const offset = Number(input.cursor || 0);
    const page = filtered.slice(offset, offset + limit);
    const next = offset + page.length < filtered.length ? String(offset + page.length) : undefined;
    return ok(`Found ${filtered.length} hooks`, {
      manifestSha256,
      hooks: page.map(h => ({
        name: h.name,
        events: h.events,
        failurePolicy: h.failurePolicy,
        order: h.order,
        provenance: {
          source: 'repository',
          trust: 'untrusted-executor',
          mutableBy: 'repository-commit',
          path: '.cloud-harness/hooks.json',
          contentSha256: manifestSha256 || '0'.repeat(64),
          discoveredAt: new Date().toISOString()
        }
      }))
    }, next ? { cursor: next } : {});
  },
  async hooks_run(input) {
    const { manifestSha256, hooks } = await hookEntries();
    const hook = hooks.find((h) => h.name === input.name);
    if (!hook) return fail('NOT_FOUND', 'hook not found');

    const expectedSha = input.expectedManifestSha256 || input.expectedSha256;
    if (!expectedSha) {
      return fail('INVALID_INPUT', 'expectedManifestSha256 or expectedSha256 is required to run a hook');
    }
    if (expectedSha !== manifestSha256) {
      return fail('CONFLICT', `hook manifest SHA-256 mismatch: expected ${expectedSha}, got ${manifestSha256}`, false);
    }

    if (hook.argv.length === 0) return fail('INVALID_INPUT', 'hook has empty argv');
    const program = hook.argv[0];
    const args = hook.argv.slice(1);
    // An explicit caller timeout wins, then the manifest's own; the manifest value is repository
    // controlled, so it is held to the same bounds as the tool input instead of trusted.
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : hook.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > HOOK_MAX_TIMEOUT_MS) {
      return fail('INVALID_INPUT', `hook timeoutMs must be an integer between 100 and ${HOOK_MAX_TIMEOUT_MS}`);
    }
    const cwd = await safePath(hook.cwd || '.');

    const result = await command(program, args, { cwd, timeoutMs, maxBytes: hook.maxOutputBytes || 65536 });
    if (result.exitCode !== 0) {
      return {
        ok: false,
        message: `Hook exited with ${result.exitCode}`,
        data: result,
        error: { code: 'EXECUTION_FAILED', message: `Hook exited with ${result.exitCode}`, retryable: false },
        truncated: result.truncated
      };
    }
    return ok(`Hook exited with ${result.exitCode}`, result, { truncated: result.truncated });
  },
  async memories_list() {
    try {
      const root = await safePath('.cloud-harness/memories');
      const names = (await readdir(root)).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3)).sort();
      return ok(`Found ${names.length} memories`, { memories: names });
    } catch { return ok('No memories', { memories: [] }); }
  },
  async memories_read(input) {
    try {
      const content = await readFile(await safePath(`.cloud-harness/memories/${input.name}.md`), 'utf8');
      return ok('Memory read', { name: input.name, content });
    } catch { return fail('NOT_FOUND', 'memory not found'); }
  },
  async memories_write(input) {
    const memoryDir = await safeRecursiveCreatePath('.cloud-harness/memories');
    await mkdir(memoryDir, { recursive: true, mode: 0o700 });
    const root = getWorkspaceRoot();
    const actualMemDir = await realpath(memoryDir);
    if (actualMemDir !== root && !actualMemDir.startsWith(`${root}${sep}`)) {
      throw new Error('memory directory escapes workspace');
    }
    const target = await safeEntryPath(`.cloud-harness/memories/${input.name}.md`, true);
    const temporary = join(actualMemDir, `.tmp-mem-${input.name}-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
    await writeFile(temporary, input.content, { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
    return ok('Memory written', { name: input.name, bytes: Buffer.byteLength(input.content) });
  },
  async memories_search(input = {}) {
    try {
      const root = await safePath('.cloud-harness/memories');
      const files = (await readdir(root)).filter((name) => name.endsWith('.md')).sort();
      const query = (input.query || '').toLowerCase().trim();
      const matched = [];
      for (const file of files) {
        const name = file.slice(0, -3);
        const content = await readFile(join(root, file), 'utf8');
        if (!query || name.toLowerCase().includes(query) || content.toLowerCase().includes(query)) {
          matched.push({
            id: `mem_file_${sha256(name).slice(0, 12)}`,
            name,
            content,
            scope: 'workspace',
            tags: [],
            generation: 1
          });
        }
      }
      return ok(`Found ${matched.length} matching memories`, { memories: matched });
    } catch {
      return ok('No memories', { memories: [] });
    }
  },
  async memories_delete(input) {
    try {
      if (input.name) {
        const target = await safePath(`.cloud-harness/memories/${input.name}.md`);
        await rm(target, { force: true });
        return ok('Memory deleted', { deleted: true });
      }
      return fail('NOT_FOUND', 'memory not found');
    } catch {
      return fail('NOT_FOUND', 'memory not found');
    }
  },
  async hooks_activate(input) {
    return ok('Hooks activated', { activations: [{ event: input.events?.[0] || 'pre_commit', manifestSha256: input.manifestSha256 }] });
  },
  async hooks_deactivate() {
    return ok('Hooks deactivated', { deactivated: true });
  },
  async deployments_list() {
    const entries = await deploymentEntries();
    return ok(`Found ${entries.length} deployment targets`, { deployments: entries.map(({ name, cwd }) => ({ name, cwd })) });
  },
  async deployments_run(input) {
    const entry = (await deploymentEntries()).find((candidate) => candidate.name === input.name);
    if (!entry) return fail('NOT_FOUND', 'deployment target not found');
    const cwd = await safePath(entry.cwd);
    const result = await command('/bin/bash', ['-lc', entry.command], { cwd, timeoutMs: input.timeoutMs, maxBytes: MAX_INTERNAL_OUTPUT });
    if (result.exitCode !== 0) {
      const message = `Deployment target exited with ${result.exitCode}`;
      return { ok: false, message, data: result, error: { code: 'CONFLICT', message, retryable: false }, truncated: result.truncated };
    }
    return ok('Deployment target completed', result, { truncated: result.truncated });
  },
  async workspace_recover(input) {
    const mode = input.mode ?? 'status';
    if (mode === 'status') {
      const statusRes = await git(['status', '--short', '--branch', '--untracked-files=all']);
      const logRes = await git(['log', '-10', '--date=iso-strict', '--pretty=format:%H%x09%aI%x09%an%x09%s']);
      const unpushedRes = await git(['log', '@{u}..HEAD', '--oneline']).catch(() => ({ output: '' }));
      return ok('Workspace recovery status', {
        status: statusRes.output,
        recentLog: logRes.output,
        unpushed: unpushedRes.output || logRes.output,
        hasUncommitted: Boolean(statusRes.output.split('\n').filter((l) => l && !l.startsWith('##')).length)
      });
    }
    if (mode === 'patch') {
      const tempIndex = resolve(tmpdir(), `cloud-harness-temp-index-${process.pid}-${randomBytes(6).toString('hex')}`);
      const tempEnv = { ...gitEnvironment, GIT_INDEX_FILE: tempIndex };
      try {
        const realIndex = resolve(getWorkspaceRoot(), '.git/index');
        try {
          const indexData = await readFile(realIndex);
          await writeFile(tempIndex, indexData);
        } catch { /* no prior index */ }

        await command('git', gitArgs(['add', '-N', '--all']), { env: tempEnv, maxBytes: 1_048_576 });
        const headDiff = await command('git', gitArgs(['diff', 'HEAD', '--no-ext-diff', '--no-textconv']), { env: tempEnv, maxBytes: 1_048_576 });
        const stagedDiff = await git(['diff', '--cached', '--no-ext-diff', '--no-textconv'], { maxBytes: 1_048_576 });
        const unpushedDiff = await git(['diff', '@{u}..HEAD', '--no-ext-diff', '--no-textconv'], { maxBytes: 1_048_576 }).catch(() => ({ output: '' }));
        return ok('Workspace recovery patch', {
          workingTreePatch: headDiff.output || stagedDiff.output,
          stagedPatch: stagedDiff.output,
          unpushedPatch: unpushedDiff.output,
          combinedPatch: [unpushedDiff.output, headDiff.output].filter(Boolean).join('\n')
        });
      } finally {
        try { await rm(tempIndex, { force: true }); } catch { /* cleanup temp index */ }
      }
    }
    if (mode === 'checkpoint') return await workspaceCheckpoint(input);
    if (mode === 'snapshot_commit') {
      const statusRes = await git(['status', '--short', '--untracked-files=all']);
      if (statusRes.exitCode !== 0) return fail('INTERNAL_ERROR', statusRes.output || 'git status failed');
      const hasChanges = Boolean(statusRes.output.split('\n').filter((l) => l && !l.startsWith('##')).length);
      if (hasChanges) {
        const addRes = await git(['add', '--all']);
        if (addRes.exitCode !== 0) return fail('INTERNAL_ERROR', addRes.output || 'git add failed during recovery snapshot');
        const authorName = input.authorName || 'Cloud Harness Recovery';
        const authorEmail = input.authorEmail || 'recovery@cloud-harness.local';
        const commitRes = await git(['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '--no-gpg-sign', '-m', input.message || 'chore(recovery): snapshot uncommitted work for export']);
        if (commitRes.exitCode !== 0) return fail('INTERNAL_ERROR', commitRes.output || 'git commit failed during recovery snapshot');
      }
      const headRes = await git(['rev-parse', 'HEAD']);
      if (headRes.exitCode !== 0) return fail('INTERNAL_ERROR', headRes.output || 'failed to resolve HEAD after recovery snapshot');
      return ok('Recovery snapshot committed', {
        headCommitSha: headRes.output.trim(),
        committedChanges: hasChanges
      });
    }
    if (mode === 'close_check') {
      // Counts the work an automatic close would discard. Any git failure is reported as a failure so the
      // caller keeps the workspace instead of guessing that it is clean. Only stdout is counted, so a git
      // warning on stderr cannot pass for a path, a stash, or a count.
      const quiet = { includeStderr: false };
      // Linked worktrees live under `.worktrees/` inside the checkout. Each is checked on its own, so a
      // clean one does not count as an untracked directory and the paths inside a dirty one are counted.
      // NUL-separated, so a path containing a newline is read whole.
      const worktreeRes = await git(['worktree', 'list', '--porcelain', '-z'], quiet);
      if (worktreeRes.exitCode !== 0 || worktreeRes.truncated) return fail('INTERNAL_ERROR', 'git worktree list failed');
      const worktreeBlocks = worktreeRes.output.split('\0\0').filter(Boolean);
      const mainPath = worktreeBlocks[0]?.split('\0').find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      if (!mainPath) return fail('INTERNAL_ERROR', 'git worktree list returned no main worktree');
      const linkedWorktrees = worktreeBlocks.slice(1).map((block) => {
        const lines = block.split('\0');
        const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
        const head = lines.find((line) => line.startsWith('HEAD '))?.slice('HEAD '.length);
        return { path, head, prunable: lines.some((line) => line === 'prunable' || line.startsWith('prunable ')) };
      }).filter((worktree) => worktree.path);
      const statusArgs = ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'];
      // Only the live linked worktrees checked below are excluded, so files a repository keeps elsewhere, and
      // whatever is left in a prunable worktree's directory, are still counted by the main status.
      const worktreeExclusions = linkedWorktrees
        .filter((worktree) => !worktree.prunable)
        .map((worktree) => relative(mainPath, worktree.path))
        .filter((path) => path && !path.startsWith('..') && !isAbsolute(path))
        // A literal pathspec takes `/` only, and `relative` joins with `\` on Windows.
        .map((path) => `:(exclude,literal)${path.split(sep).join('/')}`);
      const statusRes = await git([...statusArgs, '--', '.', ...worktreeExclusions], quiet);
      if (statusRes.exitCode !== 0 || statusRes.truncated) return fail('INTERNAL_ERROR', 'git status failed');
      const worktreeStatuses = [];
      // A prunable worktree has lost its link to the repository, so the main status covers its directory instead.
      for (const worktree of linkedWorktrees.filter((candidate) => !candidate.prunable)) {
        const result = await git(['-C', worktree.path, ...statusArgs], quiet);
        if (result.exitCode !== 0 || result.truncated) return fail('INTERNAL_ERROR', 'git status failed in a linked worktree');
        worktreeStatuses.push(result.output);
      }
      const stashRes = await git(['--no-optional-locks', 'stash', 'list'], quiet);
      if (stashRes.exitCode !== 0 || stashRes.truncated) return fail('INTERNAL_ERROR', 'git stash list failed');
      // Commits reachable from HEAD or any local branch but from no remote-tracking ref, so work on other
      // local branches counts too. The commit the workspace was cloned at is on the remote even when the
      // clone made no remote-tracking ref, as a clone of a tag does.
      const tips = ['--branches'];
      const headRes = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], quiet);
      if (headRes.exitCode === 0) tips.push('HEAD');
      // A linked worktree's detached HEAD can hold commits no branch contains.
      for (const worktree of linkedWorktrees) {
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(worktree.head ?? '') && !/^0+$/.test(worktree.head)) tips.push(worktree.head);
      }
      const exclusions = ['--remotes'];
      const cloneRef = typeof input.cloneRef === 'string' ? input.cloneRef : '';
      if (/^[A-Za-z0-9._/-]{1,255}$/.test(cloneRef) && !cloneRef.includes('..') && !cloneRef.startsWith('-')) {
        const candidates = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(cloneRef) ? [cloneRef] : [`refs/tags/${cloneRef}`];
        for (const candidate of candidates) {
          const baseRes = await git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], quiet);
          if (baseRes.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(baseRes.output.trim())) exclusions.push(baseRes.output.trim());
        }
      }
      const unpushedRes = await git(['rev-list', '--count', ...tips, '--not', ...exclusions], quiet);
      if (unpushedRes.exitCode !== 0) return fail('INTERNAL_ERROR', 'git rev-list failed');
      const unpushedCommits = Number(unpushedRes.output.trim());
      if (!Number.isSafeInteger(unpushedCommits) || unpushedCommits < 0) return fail('INTERNAL_ERROR', 'git rev-list returned an unexpected count');
      const countLines = (output) => output.split('\n').filter((line) => line.trim()).length;
      return ok('Workspace close check', {
        uncommittedPaths: [statusRes.output, ...worktreeStatuses].reduce((total, output) => total + countLines(output), 0),
        stashes: countLines(stashRes.output),
        unpushedCommits
      });
    }
    if (mode === 'track_push') {
      // A push sent from a separate transfer repository leaves this checkout's remote-tracking ref behind,
      // so record what the remote branch now holds the way `git push` itself would.
      const branch = typeof input.branch === 'string' ? input.branch : '';
      const commit = input.commit;
      if (!/^[A-Za-z0-9._/-]{1,255}$/.test(branch) || branch.includes('..') || branch.startsWith('-')) return fail('INVALID_INPUT', 'invalid branch');
      if (commit !== null && (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))) return fail('INVALID_INPUT', 'invalid commit');
      // `origin/HEAD` is the symbolic ref naming the remote default branch; writing through it would move
      // that branch's tracking ref instead, so a push to a branch named HEAD is not tracked.
      if (branch === 'HEAD') return fail('INVALID_INPUT', 'invalid branch');
      const ref = `refs/remotes/origin/${branch}`;
      const formatRes = await git(['check-ref-format', ref]);
      if (formatRes.exitCode !== 0) return fail('INVALID_INPUT', 'invalid branch');
      const updateRes = commit === null
        ? await git(['update-ref', '--no-deref', '-d', ref])
        : await git(['update-ref', '--no-deref', ref, commit]);
      if (updateRes.exitCode !== 0) return fail('INTERNAL_ERROR', 'remote-tracking ref could not be updated');
      return ok('Remote-tracking ref updated', { ref, commit });
    }
    return fail('INVALID_INPUT', `unsupported recovery mode ${mode}`);
  },
  /**
   * Runner-internal Git steps of a mission: never an MCP tool. Every call names its Git directory and
   * work tree explicitly, so a `.git` file an agent rewrote inside its worktree cannot redirect it, runs
   * with hooks and fsmonitor off, and commits and merges under a fixed author.
   */
  async mission_git(input) {
    const action = input?.action;
    const root = getWorkspaceRoot();
    const common = resolve(root, '.git');
    const name = input?.name;
    const validName = (value) => typeof value === 'string' && /^mission-[a-z0-9]{8,40}-[a-z0-9]{8,40}$/u.test(value);
    const validSha = (value) => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
    const identity = ['-c', `user.name=${MISSION_GIT_AUTHOR.name}`, '-c', `user.email=${MISSION_GIT_AUTHOR.email}`, '-c', 'commit.gpgsign=false'];
    const main = (args, options = {}) => git([`--git-dir=${common}`, `--work-tree=${root}`, ...args], options);
    const inWorktree = (worktree, args, options = {}) => git(
      [`--git-dir=${resolve(common, 'worktrees', worktree)}`, `--work-tree=${resolve(root, '.worktrees', worktree)}`, ...args],
      { ...options, cwd: resolve(root, '.worktrees', worktree) }
    );
    const head = async (run) => {
      const result = await run(['rev-parse', '--verify', 'HEAD^{commit}']);
      const sha = result.output.trim();
      return result.exitCode === 0 && validSha(sha) ? sha : null;
    };
    if (action === 'head') {
      const sha = await head(main);
      return sha ? ok('Mission head', { sha }) : fail('CONFLICT', 'the checkout has no commit');
    }
    if (action === 'prepare') {
      if (!validName(name)) return fail('INVALID_INPUT', 'invalid mission worktree name');
      if (input.base !== undefined && !validSha(input.base)) return fail('INVALID_INPUT', 'invalid base commit');
      // Linked worktrees are kept out of the checkout's own status and commits.
      const exclude = resolve(common, 'info', 'exclude');
      await mkdir(dirname(exclude), { recursive: true });
      const existing = await readFile(exclude, 'utf8').catch(() => '');
      if (!existing.split('\n').includes('/.worktrees/')) await writeFile(exclude, `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}/.worktrees/\n`);
      const location = resolve(root, '.worktrees', name);
      if (existsSync(resolve(common, 'worktrees', name)) && existsSync(location)) {
        const sha = await head((args) => inWorktree(name, args));
        return sha ? ok('Mission worktree ready', { name, path: `.worktrees/${name}`, branch: name, baseSha: sha, reused: true }) : fail('CONFLICT', 'mission worktree has no commit');
      }
      await safePath('.worktrees', true).then((path) => mkdir(path, { recursive: true }));
      const base = input.base ?? await head(main);
      if (!base) return fail('CONFLICT', 'the checkout has no commit to base a worktree on');
      const created = await main(['worktree', 'add', '--quiet', '-b', name, `.worktrees/${name}`, base], { cwd: root });
      if (created.exitCode !== 0) return fail('CONFLICT', created.output || 'mission worktree creation failed');
      return ok('Mission worktree ready', { name, path: `.worktrees/${name}`, branch: name, baseSha: base, reused: false });
    }
    if (action === 'commit') {
      const worktree = input.worktree ?? null;
      if (worktree !== null && !validName(worktree)) return fail('INVALID_INPUT', 'invalid mission worktree name');
      if (typeof input.message !== 'string' || input.message.length === 0 || input.message.length > 2_000) return fail('INVALID_INPUT', 'invalid commit message');
      const run = worktree === null ? main : (args, options) => inWorktree(worktree, args, options);
      const status = await run(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], { includeStderr: false, maxBytes: 1_048_576 });
      if (status.exitCode !== 0 || status.truncated) return fail('CONFLICT', 'git status failed');
      if (status.output.length === 0) {
        const sha = await head(run);
        return sha ? ok('Nothing to commit', { committed: false, sha }) : fail('CONFLICT', 'no commit');
      }
      // The runner checks every pending path before it asks for a commit; worktree metadata is refused
      // here as well, so no mission commit can ever carry another worktree's files.
      if (statusPaths(status.output).some((path) => path === '.worktrees' || path.startsWith('.worktrees/'))) {
        return fail('CONFLICT', 'refusing to commit worktree metadata');
      }
      const added = await run(['add', '--all']);
      if (added.exitCode !== 0) return fail('CONFLICT', added.output || 'git add failed');
      const committed = await run([...identity, 'commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', input.message]);
      if (committed.exitCode !== 0) return fail('CONFLICT', committed.output || 'git commit failed');
      const sha = await head(run);
      return sha ? ok('Mission commit created', { committed: true, sha }) : fail('CONFLICT', 'commit not found');
    }
    if (action === 'merge') {
      if (!validName(input.branch)) return fail('INVALID_INPUT', 'invalid mission branch');
      if (typeof input.message !== 'string' || input.message.length === 0 || input.message.length > 2_000) return fail('INVALID_INPUT', 'invalid merge message');
      const before = await head(main);
      if (!before) return fail('CONFLICT', 'the checkout has no commit');
      const merged = await main([...identity, 'merge', '--no-ff', '--no-edit', '--no-verify', '--no-gpg-sign', '-m', input.message, `refs/heads/${input.branch}`], { cwd: root, timeoutMs: 120_000 });
      if (merged.exitCode === 0) {
        const after = await head(main);
        return after ? ok('Mission branch merged', { merged: true, sha: after, conflicts: [] }) : fail('CONFLICT', 'merge commit not found');
      }
      const unmerged = await main(['diff', '--name-only', '-z', '--diff-filter=U'], { includeStderr: false });
      const conflicts = unmerged.output.split('\0').filter(Boolean).slice(0, 50);
      await main(['merge', '--abort'], { cwd: root });
      const reset = await main(['reset', '--hard', '--quiet', before], { cwd: root });
      if (reset.exitCode !== 0) return fail('CONFLICT', 'merge failed and the checkout could not be reset');
      return ok('Mission branch conflicts', { merged: false, sha: before, conflicts });
    }
    if (action === 'reset') {
      if (!validSha(input.sha)) return fail('INVALID_INPUT', 'invalid commit');
      // `mixed` moves the branch and index back but keeps every file in the working tree.
      const mode = input.mode ?? 'hard';
      if (mode !== 'hard' && mode !== 'mixed') return fail('INVALID_INPUT', 'invalid reset mode');
      const reset = await main(['reset', `--${mode}`, '--quiet', input.sha], { cwd: root });
      return reset.exitCode === 0 ? ok('Checkout reset', { sha: input.sha, mode }) : fail('CONFLICT', 'reset failed');
    }
    if (action === 'pending_paths') {
      // What a commit and merge of this tree would bring in: its pending changes and, for a worktree,
      // what its branch already holds beyond the checkout's head.
      const worktree = input.worktree ?? null;
      if (worktree !== null && !validName(worktree)) return fail('INVALID_INPUT', 'invalid mission worktree name');
      const run = worktree === null ? main : (args, options) => inWorktree(worktree, args, options);
      const status = await run(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], { includeStderr: false, maxBytes: 1_048_576 });
      if (status.exitCode !== 0) return fail('CONFLICT', 'git status failed');
      const paths = statusPaths(status.output);
      let truncated = status.truncated;
      if (worktree !== null) {
        const base = await head(main);
        if (!base) return fail('CONFLICT', 'the checkout has no commit');
        const diff = await main(['diff', '--name-only', '-z', '--no-renames', `${base}...refs/heads/${worktree}`], { includeStderr: false, maxBytes: 1_048_576 });
        if (diff.exitCode !== 0) return fail('CONFLICT', 'git diff failed');
        paths.push(...diff.output.split('\0').filter(Boolean));
        truncated ||= diff.truncated;
      }
      const unique = [...new Set(paths)];
      return ok('Pending paths', { paths: unique.slice(0, 5_000), truncated: truncated || unique.length > 5_000 });
    }
    if (action === 'remove_worktrees') {
      // Removes finished mission worktrees whose work is already on the checkout's branch. A worktree
      // with uncommitted files, or a branch the checkout does not contain, is kept for inspection.
      const names = Array.isArray(input.names) ? input.names : null;
      if (!names || names.length > 64 || !names.every(validName)) return fail('INVALID_INPUT', 'invalid mission worktree names');
      const removed = [];
      const kept = [];
      for (const worktree of new Set(names)) {
        const branchRef = `refs/heads/${worktree}`;
        const branch = await main(['rev-parse', '--verify', '--quiet', `${branchRef}^{commit}`], { includeStderr: false });
        if (branch.exitCode !== 0) {
          if (!existsSync(resolve(common, 'worktrees', worktree))) continue;
          kept.push(worktree);
          continue;
        }
        const merged = await main(['merge-base', '--is-ancestor', branchRef, 'HEAD'], { includeStderr: false });
        if (merged.exitCode !== 0) { kept.push(worktree); continue; }
        if (existsSync(resolve(common, 'worktrees', worktree))) {
          // Without --force Git refuses a worktree with modified or untracked files.
          const removedTree = await main(['worktree', 'remove', `.worktrees/${worktree}`], { cwd: root });
          if (removedTree.exitCode !== 0) { kept.push(worktree); continue; }
        }
        // `-d` refuses a branch that is not merged, so no commit is lost.
        const deleted = await main(['branch', '--quiet', '-d', worktree], { cwd: root });
        if (deleted.exitCode !== 0) { kept.push(worktree); continue; }
        removed.push(worktree);
      }
      return ok('Mission worktrees removed', { removed, kept });
    }
    if (action === 'changed_paths') {
      if (!validSha(input.base)) return fail('INVALID_INPUT', 'invalid base commit');
      const diff = await main(['diff', '--name-only', '-z', '--no-renames', input.base, 'HEAD'], { includeStderr: false, maxBytes: 1_048_576 });
      if (diff.exitCode !== 0) return fail('CONFLICT', 'git diff failed');
      const paths = diff.output.split('\0').filter(Boolean);
      return ok('Changed paths', { paths: paths.slice(0, 5_000), truncated: diff.truncated || paths.length > 5_000 });
    }
    return fail('INVALID_INPUT', 'unsupported mission git action');
  },
};

export async function executeWorkerRequest(operation, input = {}) {
  const handler = handlers[operation];
  if (!handler) return fail('INVALID_INPUT', `unsupported worker operation ${operation}`);
  try {
    return await handler(input);
  } catch (error) {
    return fail('INVALID_INPUT', error instanceof Error ? error.message : 'operation failed');
  }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let request;
  try {
    request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return fail('INVALID_INPUT', 'worker request must contain valid JSON', false);
  }
  return await executeWorkerRequest(request.operation, request.input ?? {});
}

export { handlers, fail, ok, safePath, sha256 };

if (process.argv[1] && process.argv[1].endsWith('harness-worker.mjs') && process.env.VITEST !== 'true') {
  main().then((res) => process.stdout.write(JSON.stringify(res)));
}
