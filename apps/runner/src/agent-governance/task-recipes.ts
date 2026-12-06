import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  TASK_RECIPE_LIMITS,
  TASK_RECIPE_NAMES,
  TASK_RECIPE_REVIEW_LIMITS,
  TaskRecipeCandidateSchema,
  TaskRecipeRepositorySchema,
  type TaskRecipeArgv,
  type TaskRecipeCandidate,
  type TaskRecipeName,
  type TaskRecipeReview,
  type TaskRecipeState,
  type TaskRecipeView
} from '@cloud-harness/contracts';
import { withEventSavepoint } from '../event-outbox.js';
import { canonicalJson, sha256 } from './policy-merge.js';

/** A manifest that exists but cannot be pinned: a link, not a regular file, or over the size cap. */
export const UNREADABLE_MANIFEST = Object.freeze({ unreadable: true as const });
/** A manifest's text, `null` when the file is absent, or `UNREADABLE_MANIFEST`. */
export type TaskRecipeManifestFile = string | null | typeof UNREADABLE_MANIFEST;

/**
 * The manifests a recipe depends on, read from the checkout root at a commit. `otherMakefile` is true
 * when `GNUmakefile` or `makefile` exists, because `make` reads either of those before `Makefile` and
 * the digest would then describe a file make does not run.
 */
export type TaskRecipeManifests = {
  packageJson: TaskRecipeManifestFile;
  /**
   * `.npmrc` changes how `npm run` starts scripts (`script-shell`, `node-options`), so it is pinned with
   * them, and one that sets such a key offers no npm recipe (`npmrcChangesExecution`). npm follows a link
   * and reads a file of any size, so an unreadable one offers no npm recipe either.
   */
  npmrc: TaskRecipeManifestFile;
  makefile: TaskRecipeManifestFile;
  otherMakefile: boolean;
  /** The commit the manifests match; recorded on each candidate for the owner's review. */
  commit?: string | undefined;
};

/** A manifest's committed tree entry: its mode and blob object ID. */
export type CommittedManifestEntry = { mode: string; oid: string };

/** The Git blob object ID of a file's bytes (SHA-1, or SHA-256 for a 64-character repository format). */
export function gitBlobId(content: Buffer, oidLength: number): string {
  return createHash(oidLength === 64 ? 'sha256' : 'sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

/** Parses `git ls-tree -z <commit> -- <paths>` output into entries keyed by path. */
export function parseCommittedManifests(output: string): Map<string, CommittedManifestEntry> {
  const entries = new Map<string, CommittedManifestEntry>();
  for (const record of output.split('\0')) {
    const match = /^(\d{6}) (\w+) ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/u.exec(record);
    if (match?.[1] && match[3] && match[4]) entries.set(match[4], { mode: match[1], oid: match[3] });
  }
  return entries;
}

/**
 * The manifests whose working-tree content differs from the commit: added, deleted or changed. Content
 * is compared by blob ID, so index flags such as `--skip-worktree` cannot hide a change. A manifest that
 * cannot be read is left out; it offers no recipe either way.
 */
export function uncommittedManifests(
  working: ReadonlyMap<string, Buffer | null>, committed: ReadonlyMap<string, CommittedManifestEntry>
): string[] {
  const dirty: string[] = [];
  for (const [path, content] of working) {
    const entry = committed.get(path);
    if (content === null) {
      if (entry) dirty.push(path);
      continue;
    }
    if (!entry || (entry.mode !== '100644' && entry.mode !== '100755') || gitBlobId(content, entry.oid.length) !== entry.oid) dirty.push(path);
  }
  return dirty;
}

/** The repository-root files detection reads. */
export const TASK_RECIPE_MANIFEST_FILES = Object.freeze({
  packageJson: 'package.json',
  npmrc: '.npmrc',
  makefile: 'Makefile',
  otherMakefiles: ['GNUmakefile', 'makefile'] as const
});

const RECIPE_NAMES = new Set<string>(TASK_RECIPE_NAMES);
/** A rule line: targets at column 0, then `:` or `::` that does not start an assignment (`:=`, `::=`). */
const MAKE_RULE = /^([^\s:#=][^:#=]*?)\s*::?(?![:=])/u;
const MAKE_INCLUDE = /^\s*-?s?include\s/u;

function packageScripts(packageJson: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(scripts as Record<string, unknown>)) {
    // A non-string script is malformed for npm too; refuse the whole object rather than pin part of it.
    if (typeof value !== 'string') return null;
    result[key] = value;
  }
  return result;
}

/** The rule lines of a Makefile, each with the recipe-named targets it defines and its recipe lines. */
function makeRules(makefile: string): Array<{ targets: Set<string>; text: string }> | null {
  const rules: Array<{ targets: Set<string>; lines: string[] }> = [];
  let current: { targets: Set<string>; lines: string[] } | undefined;
  for (const line of makefile.split(/\r?\n/u)) {
    // An included file can define or override any target, and its content is not part of the digest.
    if (MAKE_INCLUDE.test(line)) return null;
    if (line.startsWith('\t')) {
      current?.lines.push(line);
      continue;
    }
    current = undefined;
    const match = MAKE_RULE.exec(line);
    if (!match?.[1]) continue;
    const targets = new Set(match[1].trim().split(/\s+/u).filter((target) => RECIPE_NAMES.has(target)));
    if (targets.size === 0) continue;
    current = { targets, lines: [line] };
    rules.push(current);
  }
  return rules.map((rule) => ({ targets: rule.targets, text: rule.lines.join('\n') }));
}

const REVIEW_MAX = TASK_RECIPE_REVIEW_LIMITS.maxTextLength;
const cut = (text: string) => (text.length > REVIEW_MAX ? text.slice(0, REVIEW_MAX) : text);

/**
 * `.npmrc` keys that change what `npm run <name>` executes or which package's scripts it runs: the shell
 * and Node options it starts scripts with, a module loaded at start-up, another config file or prefix,
 * a workspace selection, or turning `ignore-scripts` off. An owner reviewing the scripts would not see
 * their effect, so a `.npmrc` that sets one offers no `package.json` recipe. Key names are compared
 * case-insensitively with `_` read as `-`, as npm does.
 */
const NPMRC_EXECUTION_KEYS = new Set([
  'script-shell', 'shell', 'node-options', 'init-module', 'onload-script', 'globalconfig', 'userconfig', 'prefix',
  'workspace', 'workspaces', 'include-workspace-root', 'scripts-prepend-node-path', 'node-gyp'
]);

/** The key characters npm config names and per-registry keys (`//host/:_authToken`, `@scope:registry`) use. */
const NPMRC_PLAIN_KEY = /^[A-Za-z0-9_.:/@-]+$/u;

/**
 * True when `.npmrc` may change what a reviewed script runs. It fails closed: besides a denied key or
 * `ignore-scripts` turned off, it refuses a line whose key, once unquoted as the ini parser does, could
 * name a denied key in a form this check does not resolve. That covers a key with an environment
 * reference (npm substitutes `${VAR}` in keys from the environment the recipe runs with), a key with any
 * character outside plain config names, and a `[section]` header, whose keys npm merges.
 */
export function npmrcChangesExecution(text: string): boolean {
  // The ini parser splits on any run of CR and LF.
  for (const raw of text.split(/[\r\n]+/u)) {
    const line = raw.trim();
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue;
    if (line.startsWith('[')) return true;
    const separator = line.indexOf('=');
    // npm reads a bare key as `key=true`.
    let key = (separator === -1 ? line : line.slice(0, separator)).trim();
    const quoted = /^(["'])(.*)\1$/u.exec(key);
    if (quoted) key = (quoted[2] as string).trim();
    key = key.replace(/\[\]$/u, '');
    if (key.includes('${') || !NPMRC_PLAIN_KEY.test(key)) return true;
    const name = key.toLowerCase().replaceAll('_', '-');
    const value = separator === -1 ? 'true' : line.slice(separator + 1).trim().replace(/^(["'])(.*)\1$/u, '$2').toLowerCase();
    if (NPMRC_EXECUTION_KEYS.has(name)) return true;
    if (name === 'ignore-scripts' && value !== 'true') return true;
  }
  return false;
}

/** The named script with its `pre`/`post` hooks, as npm runs them, for the owner to read. */
function scriptReview(scripts: Record<string, string>, name: TaskRecipeName, npmrc: boolean): TaskRecipeReview {
  const chain = [`pre${name}`, name, `post${name}`].filter((key) => Object.hasOwn(scripts, key));
  const entries = chain.map((key) => ({ name: key, command: scripts[key] as string }));
  return {
    scripts: entries.map((entry) => ({ name: entry.name, command: cut(entry.command) })),
    npmrc,
    truncated: entries.some((entry) => entry.command.length > REVIEW_MAX)
  };
}

/**
 * Detects recipe candidates from the repository's manifests. Pure: no file system, no clock. A
 * `package.json` script wins over a Makefile target of the same name. The digest covers everything the
 * command can be steered by that detection reads: the whole `scripts` object and `.npmrc` (a script
 * may call another one, and npm runs `pre`/`post` scripts), or the whole Makefile.
 */
export function detectTaskRecipes(manifests: TaskRecipeManifests): TaskRecipeCandidate[] {
  const candidates = new Map<TaskRecipeName, TaskRecipeCandidate>();
  const commit = manifests.commit === undefined ? {} : { commit: manifests.commit };
  const npmrc = manifests.npmrc;
  const npmrcAdmitted = npmrc === null || (typeof npmrc === 'string' && !npmrcChangesExecution(npmrc));
  const scripts = typeof manifests.packageJson === 'string' && npmrcAdmitted ? packageScripts(manifests.packageJson) : null;
  if (scripts) {
    const manifestDigest = sha256(canonicalJson({ source: 'package.json', scripts, npmrc }));
    for (const name of TASK_RECIPE_NAMES) {
      if (Object.hasOwn(scripts, name)) {
        candidates.set(name, TaskRecipeCandidateSchema.parse({
          name, argv: ['npm', 'run', name], source: 'package.json', manifestDigest, ...commit, review: scriptReview(scripts, name, npmrc !== null)
        }));
      }
    }
  }
  const rules = typeof manifests.makefile === 'string' && !manifests.otherMakefile ? makeRules(manifests.makefile) : null;
  if (rules && typeof manifests.makefile === 'string') {
    const manifestDigest = sha256(canonicalJson({ source: 'Makefile', makefile: manifests.makefile }));
    for (const name of TASK_RECIPE_NAMES) {
      const defining = rules.filter((rule) => rule.targets.has(name));
      if (defining.length === 0 || candidates.has(name)) continue;
      const text = defining.map((rule) => rule.text).join('\n');
      candidates.set(name, TaskRecipeCandidateSchema.parse({
        name, argv: ['make', name], source: 'Makefile', manifestDigest, ...commit,
        review: { makeRule: cut(text), truncated: text.length > REVIEW_MAX }
      }));
    }
  }
  return TASK_RECIPE_NAMES.flatMap((name) => candidates.get(name) ?? []);
}

/** The lower-case `owner/name` key of a GitHub HTTPS repository URL, or null for any other URL. */
export function taskRecipeRepository(repositoryUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(repositoryUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.search || url.hash) return null;
  const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u.exec(url.pathname);
  if (!match?.[1] || !match[2]) return null;
  const parsed = TaskRecipeRepositorySchema.safeParse(`${match[1]}/${match[2]}`.toLowerCase());
  return parsed.success ? parsed.data : null;
}

export class TaskRecipeError extends Error {
  constructor(readonly code: 'CONFLICT' | 'NOT_FOUND', message: string) {
    super(message);
  }
}

type Pin = Omit<TaskRecipeCandidate, 'name'>;
type RecipeRow = {
  repository: string; name: TaskRecipeName; detected_json: string | null; detected_at: number | null;
  approved_json: string | null; approved_at: number | null;
};

const iso = (epochMs: number) => new Date(epochMs).toISOString();
const sameArgv = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((token, index) => token === right[index]);

function readPin(json: string | null): Pin | null {
  if (json === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = TaskRecipeCandidateSchema.omit({ name: true }).safeParse(value);
  // A row this release cannot read approves nothing.
  return parsed.success ? parsed.data : null;
}

export function initializeTaskRecipeSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_recipes (
      principal_id TEXT NOT NULL,
      repository TEXT NOT NULL,
      name TEXT NOT NULL,
      detected_json TEXT,
      detected_at INTEGER,
      approved_json TEXT,
      approved_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(principal_id, repository, name)
    );
  `);
}

/**
 * Detected recipe candidates and the owner's approval pins, per (principal, repository, recipe). Every
 * method takes the principal explicitly; nothing reads across principals. Additive and idempotent,
 * like the policy tables, so a code-only rollback leaves the table unused.
 */
export class TaskRecipeStore {
  constructor(readonly database: DatabaseSync, private readonly now: () => number = Date.now) {
    initializeTaskRecipeSchema(database);
  }

  /**
   * Records what detection found in one repository: each candidate replaces the detected value of its
   * recipe, and a recipe detection no longer finds loses its detected value (an approval stays, and the
   * recipe then reads as `missing`). Approvals are never written here.
   */
  observe(principalId: string, repository: string, candidates: readonly TaskRecipeCandidate[]): void {
    const now = this.now();
    withEventSavepoint(this.database, () => {
      const found = new Set<string>();
      for (const candidate of candidates) {
        found.add(candidate.name);
        const detected = JSON.stringify({
          argv: candidate.argv, source: candidate.source, manifestDigest: candidate.manifestDigest,
          ...(candidate.commit ? { commit: candidate.commit } : {}), ...(candidate.review ? { review: candidate.review } : {})
        });
        this.database.prepare(`INSERT INTO task_recipes (principal_id, repository, name, detected_json, detected_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(principal_id, repository, name) DO UPDATE SET
            detected_at = CASE WHEN task_recipes.detected_json IS excluded.detected_json THEN task_recipes.detected_at ELSE excluded.detected_at END,
            detected_json = excluded.detected_json, updated_at = excluded.updated_at`)
          .run(principalId, repository, candidate.name, detected, now, now);
      }
      for (const name of TASK_RECIPE_NAMES) {
        if (found.has(name)) continue;
        this.database.prepare(`UPDATE task_recipes SET detected_json = NULL, detected_at = NULL, updated_at = ?
          WHERE principal_id = ? AND repository = ? AND name = ? AND detected_json IS NOT NULL`).run(now, principalId, repository, name);
      }
      this.database.prepare(`DELETE FROM task_recipes WHERE principal_id = ? AND repository = ? AND detected_json IS NULL AND approved_json IS NULL`)
        .run(principalId, repository);
    });
  }

  /** Recipes of one principal (optionally one repository), at most `maxListed`, ordered by repository and name. */
  list(principalId: string, repository?: string): { recipes: TaskRecipeView[]; truncated: boolean } {
    const rows = (repository === undefined
      ? this.database.prepare(`SELECT * FROM task_recipes WHERE principal_id = ? ORDER BY repository, name LIMIT ?`)
        .all(principalId, TASK_RECIPE_LIMITS.maxListed + 1)
      : this.database.prepare(`SELECT * FROM task_recipes WHERE principal_id = ? AND repository = ? ORDER BY name LIMIT ?`)
        .all(principalId, repository, TASK_RECIPE_LIMITS.maxListed + 1)) as RecipeRow[];
    const recipes = rows.slice(0, TASK_RECIPE_LIMITS.maxListed).map((row) => this.view(row));
    return { recipes, truncated: rows.length > TASK_RECIPE_LIMITS.maxListed };
  }

  get(principalId: string, repository: string, name: TaskRecipeName): TaskRecipeView | null {
    const row = this.row(principalId, repository, name);
    return row ? this.view(row) : null;
  }

  /** The owner's approval pin the gate compares a recipe command with, or null. */
  pin(principalId: string, repository: string, name: TaskRecipeName): { name: TaskRecipeName; argv: TaskRecipeArgv; manifestDigest: string } | null {
    const pin = readPin(this.row(principalId, repository, name)?.approved_json ?? null);
    return pin ? { name, argv: pin.argv, manifestDigest: pin.manifestDigest } : null;
  }

  /**
   * Pins the owner's approval to exactly the candidate the owner was shown. The argv and digest must
   * equal the latest detected candidate, so an approval can never be spent on content nobody reviewed.
   * Runs in the caller's transaction when there is one, so the audit row lands with it.
   */
  approve(principalId: string, repository: string, name: TaskRecipeName, argv: TaskRecipeArgv, manifestDigest: string): TaskRecipeView {
    const row = this.row(principalId, repository, name);
    const detected = readPin(row?.detected_json ?? null);
    if (!row || !detected) throw new TaskRecipeError('NOT_FOUND', 'the repository does not define this recipe; list the recipes again');
    if (detected.manifestDigest !== manifestDigest || !sameArgv(detected.argv, argv)) {
      throw new TaskRecipeError('CONFLICT', 'the recipe changed since it was listed; review the new candidate and approve again');
    }
    const now = this.now();
    this.database.prepare(`UPDATE task_recipes SET approved_json = ?, approved_at = ?, updated_at = ?
      WHERE principal_id = ? AND repository = ? AND name = ?`)
      .run(JSON.stringify(detected), now, now, principalId, repository, name);
    return this.view(this.row(principalId, repository, name)!);
  }

  /** Removes the approval pin; the recipe needs approval again. */
  revoke(principalId: string, repository: string, name: TaskRecipeName): TaskRecipeView {
    const row = this.row(principalId, repository, name);
    if (!row?.approved_json) throw new TaskRecipeError('NOT_FOUND', 'this recipe has no approval');
    const now = this.now();
    this.database.prepare(`UPDATE task_recipes SET approved_json = NULL, approved_at = NULL, updated_at = ?
      WHERE principal_id = ? AND repository = ? AND name = ?`).run(now, principalId, repository, name);
    const remaining = this.row(principalId, repository, name)!;
    const view = this.view(remaining);
    if (remaining.detected_json === null) {
      this.database.prepare('DELETE FROM task_recipes WHERE principal_id = ? AND repository = ? AND name = ?').run(principalId, repository, name);
    }
    return view;
  }

  private row(principalId: string, repository: string, name: TaskRecipeName): RecipeRow | undefined {
    return this.database.prepare('SELECT * FROM task_recipes WHERE principal_id = ? AND repository = ? AND name = ?')
      .get(principalId, repository, name) as RecipeRow | undefined;
  }

  private view(row: RecipeRow): TaskRecipeView {
    const detected = readPin(row.detected_json);
    const approved = readPin(row.approved_json);
    return {
      repository: row.repository,
      name: row.name,
      state: recipeState(detected, approved),
      detected: detected && row.detected_at !== null ? { ...detected, detectedAt: iso(row.detected_at) } : null,
      approved: approved && row.approved_at !== null ? { ...approved, approvedAt: iso(row.approved_at) } : null
    };
  }
}

export function recipeState(detected: Pin | null, approved: Pin | null): TaskRecipeState {
  if (!approved) return 'suggested';
  if (!detected) return 'missing';
  return detected.manifestDigest === approved.manifestDigest && detected.source === approved.source && sameArgv(detected.argv, approved.argv)
    ? 'approved' : 'changed';
}
