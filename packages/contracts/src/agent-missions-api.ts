import { z } from 'zod';
import { AgentIdSchema } from './identifiers.js';
import { TaskRecipeNameSchema } from './task-recipes.js';
import { SupervisionAdviceSchema } from './decision-plane.js';

/**
 * A mission is a root agent spawned with `agent_spawn.mission`, keyed by that root agent's id. Every
 * agent of its lineage reserves its whole budget out of one shared pool, and only the runner-side
 * verifier (`agent_verify`) can report it VERIFIED.
 */

/** Bounds of the runner-side verifier and of its remediation, kept here so the docs link one owner. */
export const AGENT_MISSION_LIMITS = Object.freeze({
  maxRecipes: 8,
  maxRemediationAttempts: 2,
  maxReconciledMembers: 64,
  /**
   * The deepest mission member an agent may spawn through mission_spawn, counted from the root (depth 0).
   * An owner spawn through agent_spawn is bounded by the member count instead.
   */
  maxBrokeredSpawnDepth: 3,
  maxConflictPaths: 50,
  maxPathFindings: 50,
  maxRecipeOutputTailBytes: 4_096,
  maxEvidenceBytes: 16_384,
  defaultRecipeTimeoutMs: 300_000
});

/** The shared pool a mission's agents draw on; each agent reserves its full caps at spawn. */
export const AgentMissionBudgetSchema = z.object({
  maxCostMicros: z.number().int().min(0).max(10_000_000_000),
  maxInputTokens: z.number().int().min(1).max(50_000_000),
  maxOutputTokens: z.number().int().min(1).max(10_000_000),
  maxDurationSeconds: z.number().int().min(60).max(86_400),
  /** Agents of the mission other than its root that may be active at once. */
  maxConcurrentChildren: z.number().int().min(1).max(32)
}).strict();
export type AgentMissionBudget = z.infer<typeof AgentMissionBudgetSchema>;

/**
 * The Definition of Done the runner checks. `recipes` name owner-pinned Project Verified Recipes; an
 * unpinned or changed recipe blocks verification instead of running. CI configuration changes fail the
 * path checks unless `allowCiChanges` is true.
 */
export const AgentDefinitionOfDoneSchema = z.object({
  recipes: z.array(TaskRecipeNameSchema).min(1).max(AGENT_MISSION_LIMITS.maxRecipes)
    .refine((names) => new Set(names).size === names.length, 'recipes must be unique'),
  allowCiChanges: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000).optional()
}).strict();
export type AgentDefinitionOfDone = z.infer<typeof AgentDefinitionOfDoneSchema>;

export const AgentMissionSpawnSchema = z.object({
  budget: AgentMissionBudgetSchema,
  definitionOfDone: AgentDefinitionOfDoneSchema.optional()
}).strict();
export type AgentMissionSpawn = z.infer<typeof AgentMissionSpawnSchema>;

/** `worktree` confines a mission child to its own linked worktree and branch. */
export const AgentIsolationSchema = z.enum(['shared', 'worktree']);
export type AgentIsolation = z.infer<typeof AgentIsolationSchema>;

export const AgentMissionStateSchema = z.enum(['OPEN', 'CLOSED', 'CANCELLED']);
export type AgentMissionState = z.infer<typeof AgentMissionStateSchema>;

const instant = z.iso.datetime({ offset: true });
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const amounts = z.object({
  costMicros: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative()
}).strict();

export const AgentMissionSummarySchema = z.object({
  rootAgentId: AgentIdSchema,
  state: AgentMissionStateSchema,
  budget: AgentMissionBudgetSchema,
  /** Held by members still running, at their full caps. */
  reserved: amounts,
  /** Charged by finished members. */
  settled: amounts,
  remaining: amounts,
  activeChildren: z.number().int().nonnegative(),
  members: z.number().int().nonnegative(),
  deadlineAt: instant,
  definitionOfDone: AgentDefinitionOfDoneSchema.nullable()
}).strict();
export type AgentMissionSummary = z.infer<typeof AgentMissionSummarySchema>;

export const AgentWorktreeStateSchema = z.enum(['PENDING', 'READY', 'FAILED']);
export const AgentWorktreeSchema = z.object({
  name: z.string().regex(/^mission-[a-z0-9]{8,40}-[a-z0-9]{8,40}$/u),
  path: z.string().max(200),
  branch: z.string().max(200),
  baseSha: sha.nullable(),
  state: AgentWorktreeStateSchema
}).strict();
export type AgentWorktree = z.infer<typeof AgentWorktreeSchema>;

/**
 * - `PASSED`: every member reconciled, every recipe exited 0, and no path check failed.
 * - `FAILED`: a recipe failed or a path check refused the reconciled diff.
 * - `CONFLICT`: a member branch did not merge cleanly; the runner's commits were undone (see below).
 * - `BLOCKED`: verification could not run (a member still active, unknown effects, an unapproved recipe,
 *   no Definition of Done, a member that did not succeed left changes in a reconciled tree, or more
 *   members than the verifier reconciles).
 *
 * Any outcome other than `PASSED` resets the checkout's branch to the commit it held when verification
 * started, keeping the working tree, so no runner commit survives it.
 */
export const AgentVerificationStateSchema = z.enum(['RUNNING', 'PASSED', 'FAILED', 'CONFLICT', 'BLOCKED']);
export type AgentVerificationState = z.infer<typeof AgentVerificationStateSchema>;

export const AgentVerificationCodeSchema = z.enum([
  'MEMBERS_ACTIVE',
  'ROOT_NOT_SUCCEEDED',
  'UNKNOWN_EFFECTS',
  'NO_DEFINITION_OF_DONE',
  'RECIPE_NOT_APPROVED',
  'RECIPE_FAILED',
  'PATH_CHECK_FAILED',
  'MERGE_CONFLICT',
  'WORKTREE_UNAVAILABLE',
  'GIT_FAILED',
  'RUNNER_RESTART',
  'FAILED_MEMBER_CHANGES',
  'TOO_MANY_MEMBERS'
]);
export type AgentVerificationCode = z.infer<typeof AgentVerificationCodeSchema>;

export const AgentReconciledMemberSchema = z.object({
  agentId: AgentIdSchema,
  branch: z.string().max(200).nullable(),
  commitSha: sha.nullable(),
  merged: z.boolean()
}).strict();

export const AgentRecipeEvidenceSchema = z.object({
  name: TaskRecipeNameSchema,
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  errorCode: z.string().max(64).nullable(),
  durationMs: z.number().int().nonnegative(),
  /** The redacted end of the recipe output, at most `maxRecipeOutputTailBytes`. */
  outputTail: z.string().max(AGENT_MISSION_LIMITS.maxRecipeOutputTailBytes * 2)
}).strict();
export type AgentRecipeEvidence = z.infer<typeof AgentRecipeEvidenceSchema>;

export const AgentPathFindingSchema = z.object({
  path: z.string().max(1_024),
  rule: z.enum(['credential-like', 'worktree-metadata', 'ci-config'])
}).strict();
export type AgentPathFinding = z.infer<typeof AgentPathFindingSchema>;

export const AgentVerificationSchema = z.object({
  verificationId: z.string().regex(/^ver_[a-f0-9]{32}$/u),
  rootAgentId: AgentIdSchema,
  state: AgentVerificationStateSchema,
  code: AgentVerificationCodeSchema.nullable(),
  attempt: z.number().int().positive(),
  baseSha: sha.nullable(),
  headSha: sha.nullable(),
  reconciled: z.array(AgentReconciledMemberSchema).max(AGENT_MISSION_LIMITS.maxReconciledMembers),
  conflicts: z.array(z.object({ agentId: AgentIdSchema, paths: z.array(z.string().max(1_024)).max(AGENT_MISSION_LIMITS.maxConflictPaths) }).strict()).max(1),
  recipes: z.array(AgentRecipeEvidenceSchema).max(AGENT_MISSION_LIMITS.maxRecipes),
  pathFindings: z.array(AgentPathFindingSchema).max(AGENT_MISSION_LIMITS.maxPathFindings),
  remediationAgentId: AgentIdSchema.nullable(),
  /** True once a member spawned after this verification started: the verdict no longer covers the mission. */
  stale: z.boolean(),
  startedAt: instant,
  finishedAt: instant.nullable()
}).strict();
export type AgentVerification = z.infer<typeof AgentVerificationSchema>;

export const AgentVerifyDataSchema = z.object({
  verification: AgentVerificationSchema,
  replayed: z.boolean()
}).strict();
export type AgentVerifyData = z.infer<typeof AgentVerifyDataSchema>;

/**
 * The supervision state of one agent run: the deterministic stuck-loop guard's counters and, when the
 * `supervision` Decision Plane purpose is on, the latest advisory suggestion, which nothing acts on.
 */
export const AgentSupervisionSchema = z.object({
  repeatedFailures: z.number().int().nonnegative(),
  steered: z.boolean(),
  advice: SupervisionAdviceSchema.optional()
}).strict();
export type AgentSupervision = z.infer<typeof AgentSupervisionSchema>;
