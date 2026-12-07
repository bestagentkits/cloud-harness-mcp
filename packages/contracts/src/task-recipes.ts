import { z } from 'zod';

/**
 * Project verified recipes: a named command (`test`, `lint`, `typecheck`, `build`) with a fixed argv,
 * pinned to a digest of the manifest content it runs. The runner detects candidates from a
 * repository's committed `package.json` scripts and `Makefile` targets, and refuses while those files
 * have uncommitted changes; a candidate is only a suggestion until
 * the owner approves that exact argv and digest on the Dashboard. When the manifest content changes,
 * the approval no longer matches and the recipe falls back to needing approval again.
 */

export const TASK_RECIPE_NAMES = ['test', 'lint', 'typecheck', 'build'] as const;
export const TaskRecipeNameSchema = z.enum(TASK_RECIPE_NAMES);
export type TaskRecipeName = z.infer<typeof TaskRecipeNameSchema>;

export const TASK_RECIPE_LIMITS = Object.freeze({ maxManifestBytes: 262_144, maxListed: 200 });

/** A GitHub repository as `owner/name`, lower-cased, which keys recipes. */
export const TaskRecipeRepositorySchema = z.string().max(141)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/u, 'repository must be a lower-case GitHub owner/name');
export const TaskRecipeDigestSchema = z.string().regex(/^[a-f0-9]{64}$/u, 'digest must be a SHA-256 hex digest');

/** The lower-case `owner/name` recipe key of a GitHub HTTPS repository URL, or null for any other URL. */
export function taskRecipeRepositoryOf(repositoryUrl: string): string | null {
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

/** The fixed argv templates a recipe may have: `npm run <script>` or `make <target>`, nothing else. */
export const TaskRecipeArgvSchema = z.union([
  z.tuple([z.literal('npm'), z.literal('run'), TaskRecipeNameSchema]),
  z.tuple([z.literal('make'), TaskRecipeNameSchema])
]);
export type TaskRecipeArgv = z.infer<typeof TaskRecipeArgvSchema>;

/**
 * Where a recipe comes from. The digest covers the whole `scripts` object of `package.json` (a script
 * can call another, and npm runs `pre`/`post` scripts) or the whole `Makefile`.
 */
export const TaskRecipeSourceSchema = z.enum(['package.json', 'Makefile']);
export type TaskRecipeSource = z.infer<typeof TaskRecipeSourceSchema>;

export const TASK_RECIPE_REVIEW_LIMITS = Object.freeze({ maxTextLength: 4_096 });

const reviewText = z.string().max(TASK_RECIPE_REVIEW_LIMITS.maxTextLength);

/**
 * What the owner reviews before approving a candidate, shown beside the digest: the named script with
 * its `pre`/`post` hooks (and whether a `.npmrc` is pinned with them), or the Makefile rules of the
 * target. Texts longer than the limit are cut and `truncated` is set; the digest still covers all of it.
 */
export const TaskRecipeReviewSchema = z.object({
  scripts: z.array(z.object({ name: z.string().min(1).max(64), command: reviewText }).strict()).max(3).optional(),
  npmrc: z.boolean().optional(),
  makeRule: reviewText.optional(),
  truncated: z.boolean()
}).strict();
export type TaskRecipeReview = z.infer<typeof TaskRecipeReviewSchema>;

/** A full Git object ID (SHA-1 or SHA-256). */
export const TaskRecipeCommitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u, 'commit must be a full Git object ID');

export const TaskRecipeCandidateSchema = z.object({
  name: TaskRecipeNameSchema,
  argv: TaskRecipeArgvSchema,
  source: TaskRecipeSourceSchema,
  manifestDigest: TaskRecipeDigestSchema,
  /** The commit the candidate was detected at; detection reads committed manifests only. */
  commit: TaskRecipeCommitSchema.optional(),
  review: TaskRecipeReviewSchema.optional()
}).strict();
export type TaskRecipeCandidate = z.infer<typeof TaskRecipeCandidateSchema>;

/**
 * - `approved`: the owner approved this argv and digest, and the manifest still matches.
 * - `changed`: approved once, but the manifest or argv changed since; it needs approval again.
 * - `suggested`: detected and never approved.
 * - `missing`: approved, but the repository no longer defines it.
 */
export const TaskRecipeStateSchema = z.enum(['approved', 'changed', 'suggested', 'missing']);
export type TaskRecipeState = z.infer<typeof TaskRecipeStateSchema>;

const instant = z.string().datetime();

export const TaskRecipeViewSchema = z.object({
  repository: TaskRecipeRepositorySchema,
  name: TaskRecipeNameSchema,
  state: TaskRecipeStateSchema,
  /** The latest detected candidate, or null when the repository no longer defines it. */
  detected: TaskRecipeCandidateSchema.omit({ name: true }).extend({ detectedAt: instant }).strict().nullable(),
  /** The owner's approval pin, or null when none exists. */
  approved: TaskRecipeCandidateSchema.omit({ name: true }).extend({ approvedAt: instant }).strict().nullable()
}).strict();
export type TaskRecipeView = z.infer<typeof TaskRecipeViewSchema>;

/** The most task recipes one Project may list; shared by the defaults document and the capability projection. */
export const MAX_PROJECT_RECIPES = 32;
