import { z } from 'zod';

/**
 * Project verified recipes: a named command (`test`, `lint`, `typecheck`, `build`) with a fixed argv,
 * pinned to a digest of the manifest content it runs. The runner detects candidates from a
 * repository's `package.json` scripts and `Makefile` targets; a candidate is only a suggestion until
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

export const TaskRecipeCandidateSchema = z.object({
  name: TaskRecipeNameSchema,
  argv: TaskRecipeArgvSchema,
  source: TaskRecipeSourceSchema,
  manifestDigest: TaskRecipeDigestSchema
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
