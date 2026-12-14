import { z } from 'zod';
import { ExecutorNetworkProfileSchema, IdempotencyKeySchema, WorkspaceIdSchema, AgentIdSchema } from './identifiers.js';
import { CapabilityPresetSchema, presetWithin } from './capability-presets.js';
import { CodingShipActionSchema } from './coding-actions.js';
import { MAX_WORKSPACE_REPOSITORIES_LIMIT } from './config.js';
import { ProjectIdSchema } from './knowledge-schemas.js';
import { MAX_PROJECT_RECIPES, TaskRecipeDigestSchema, TaskRecipeNameSchema, TaskRecipeRepositorySchema, taskRecipeRepositoryOf } from './task-recipes.js';
import {
  AgentProfileSelectorSchema,
  EnvironmentIdSchema,
  RepositoryAliasSchema,
  SkillSetSelectionSchema,
  ToolkitSelectionSchema,
  WorkspaceRepositoryInputSchema,
  normalizedRepositoryUrlKey,
  toolkitSelectionIdentity
} from './tool-schemas.js';

/**
 * Project defaults turn a Project into the anchor of a launch: `workspace_open({projectId})` and
 * `agent_spawn({projectId, prompt})` resolve the repositories, the owner-pinned environment, skill
 * sets, toolkits, capability preset, model profile, ship recipe and task recipes stored here. They are written
 * only from the Dashboard (an owner action); MCP callers read them through a launch and can only
 * narrow them per call.
 */
export const PROJECT_DEFAULTS_LIMITS = Object.freeze({
  knowledgeMaxBytes: { min: 512, max: 32_768, default: 8_192 },
  knowledgeItems: 20,
  /** Repository-scoped knowledge items of the guided checkout considered after the project's own. */
  repositoryKnowledgeItems: 10,
  suggestionTitleBytes: 120,
  suggestionContentBytes: 4_096,
  pendingSuggestionsPerProject: 50,
  capabilityProjects: 50,
  recipes: MAX_PROJECT_RECIPES
});

const gitRef = z.string().min(1).max(255).refine((value) => !value.startsWith('-') && !value.includes('\0'), 'Git argument cannot start with a dash');

export const ProjectKnowledgeDefaultsSchema = z.object({
  inject: z.boolean().default(true)
    .describe('Place bounded, provenance-tagged Project and Repository knowledge before each agent task.'),
  maxBytes: z.number().int()
    .min(PROJECT_DEFAULTS_LIMITS.knowledgeMaxBytes.min)
    .max(PROJECT_DEFAULTS_LIMITS.knowledgeMaxBytes.max)
    .default(PROJECT_DEFAULTS_LIMITS.knowledgeMaxBytes.default),
  suggestAfterRuns: z.boolean().default(true)
    .describe('Offer an owner-reviewable "Save as Project Knowledge" suggestion after a failed or recovered agent run.')
}).strict();
export type ProjectKnowledgeDefaults = z.infer<typeof ProjectKnowledgeDefaultsSchema>;

/**
 * A task recipe the project offers its preset agents: one the owner approved under Agent policies,
 * pinned here to the manifest digest of that approval. A launch admits it only while the owner's
 * approval still pins this digest, and an agent then runs it only while the checkout still matches.
 */
export const ProjectRecipeSchema = z.object({
  repository: TaskRecipeRepositorySchema,
  name: TaskRecipeNameSchema,
  manifestDigest: TaskRecipeDigestSchema
}).strict();
export type ProjectRecipe = z.infer<typeof ProjectRecipeSchema>;

export const ProjectDefaultsSchema = z.object({
  repositoryUrl: z.url().optional(),
  ref: gitRef.optional(),
  repositories: z.array(WorkspaceRepositoryInputSchema).min(1).max(MAX_WORKSPACE_REPOSITORIES_LIMIT).optional(),
  primaryRepositoryAlias: RepositoryAliasSchema.optional(),
  environmentId: EnvironmentIdSchema.optional(),
  networkProfile: ExecutorNetworkProfileSchema.optional(),
  skillSets: z.array(SkillSetSelectionSchema).max(16).default([]),
  toolkits: z.array(ToolkitSelectionSchema).max(8).default([]),
  allowToolkitWorkspaceChanges: z.literal(true).optional(),
  preset: CapabilityPresetSchema.optional(),
  profileId: AgentProfileSelectorSchema.optional(),
  ship: CodingShipActionSchema.optional(),
  recipes: z.array(ProjectRecipeSchema).max(PROJECT_DEFAULTS_LIMITS.recipes).default([])
    .describe('Restricts which owner-approved task recipes a preset agent launched from this project may run without asking, per repository; a repository with none listed keeps the owner approvals alone, and a launch may only narrow the list.'),
  knowledge: ProjectKnowledgeDefaultsSchema.default({ inject: true, maxBytes: PROJECT_DEFAULTS_LIMITS.knowledgeMaxBytes.default, suggestAfterRuns: true })
}).strict().superRefine((value, context) => {
  if (value.repositoryUrl !== undefined && value.repositories !== undefined) {
    context.addIssue({ code: 'custom', path: ['repositories'], message: 'set either repositoryUrl or repositories, not both' });
  }
  if (value.ref !== undefined && value.repositoryUrl === undefined) {
    context.addIssue({ code: 'custom', path: ['ref'], message: 'ref requires repositoryUrl; set ref on each repositories entry instead' });
  }
  if (value.repositories !== undefined) {
    const aliases = new Set<string>();
    const urls = new Set<string>();
    value.repositories.forEach((entry, index) => {
      if (aliases.has(entry.alias)) context.addIssue({ code: 'custom', path: ['repositories', index, 'alias'], message: `duplicate repository alias: ${entry.alias}` });
      aliases.add(entry.alias);
      const url = normalizedRepositoryUrlKey(entry.url);
      if (urls.has(url)) context.addIssue({ code: 'custom', path: ['repositories', index, 'url'], message: 'duplicate repository URL' });
      urls.add(url);
    });
    if (value.primaryRepositoryAlias !== undefined && !aliases.has(value.primaryRepositoryAlias)) {
      context.addIssue({ code: 'custom', path: ['primaryRepositoryAlias'], message: 'primaryRepositoryAlias must name one of the repositories' });
    }
  } else if (value.primaryRepositoryAlias !== undefined) {
    context.addIssue({ code: 'custom', path: ['primaryRepositoryAlias'], message: 'primaryRepositoryAlias requires repositories' });
  }
  if (value.toolkits.some((toolkit) => toolkit.scope === 'workspace') && !value.allowToolkitWorkspaceChanges) {
    context.addIssue({ code: 'custom', path: ['allowToolkitWorkspaceChanges'], message: 'workspace-scope toolkits require allowToolkitWorkspaceChanges confirmation' });
  }
  const toolkitIds = new Set<string>();
  for (const toolkit of value.toolkits) {
    const key = toolkitSelectionIdentity(toolkit);
    if (toolkitIds.has(key)) context.addIssue({ code: 'custom', path: ['toolkits'], message: `duplicate toolkit instance or id: ${key}` });
    toolkitIds.add(key);
  }
  const skillSetIds = new Set<string>();
  for (const set of value.skillSets) {
    if (skillSetIds.has(set.skillSetId)) context.addIssue({ code: 'custom', path: ['skillSets'], message: `duplicate skill set: ${set.skillSetId}` });
    skillSetIds.add(set.skillSetId);
  }
  const recipeKeys = new Set<string>();
  const projectRepositories = value.repositoryUrl !== undefined ? [value.repositoryUrl]
    : value.repositories?.map((entry) => entry.url);
  const repositoryKeys = projectRepositories === undefined ? undefined : new Set(projectRepositories.map(taskRecipeRepositoryOf));
  value.recipes.forEach((recipe, index) => {
    const key = `${recipe.repository}:${recipe.name}`;
    if (recipeKeys.has(key)) context.addIssue({ code: 'custom', path: ['recipes', index], message: `duplicate recipe: ${key}` });
    recipeKeys.add(key);
    if (repositoryKeys !== undefined && !repositoryKeys.has(recipe.repository)) {
      context.addIssue({ code: 'custom', path: ['recipes', index, 'repository'], message: `recipe repository ${recipe.repository} is not a repository of this project` });
    }
  });
  if (value.ship !== undefined && (value.preset === undefined || !presetWithin('ship-pr', value.preset))) {
    context.addIssue({ code: 'custom', path: ['ship'], message: 'a ship recipe needs preset ship-pr or full-autonomy' });
  }
});
export type ProjectDefaults = z.infer<typeof ProjectDefaultsSchema>;
export type ProjectDefaultsInput = z.input<typeof ProjectDefaultsSchema>;

/** Fields a launch reports it took from the project rather than from the call. */
export const ProjectLaunchFieldSchema = z.enum([
  'repositories', 'environment', 'networkProfile', 'skillSets', 'toolkits', 'preset', 'profileId', 'ship', 'recipes', 'knowledge'
]);
export type ProjectLaunchField = z.infer<typeof ProjectLaunchFieldSchema>;

export const ProjectLaunchSummarySchema = z.object({
  projectId: ProjectIdSchema,
  generation: z.number().int().nonnegative(),
  applied: z.array(ProjectLaunchFieldSchema),
  narrowed: z.array(ProjectLaunchFieldSchema),
  /** The task recipes an agent launch admitted from the project; absent when the project lists none for the workspace repository and the call names none. */
  recipes: z.array(TaskRecipeNameSchema).optional()
}).strict();
export type ProjectLaunchSummary = z.infer<typeof ProjectLaunchSummarySchema>;

export const ProjectKnowledgeSuggestionIdSchema = z.string().regex(/^kns_[A-Za-z0-9_-]{20,80}$/);
export const ProjectKnowledgeSuggestionTriggerSchema = z.enum(['failure', 'recovered']);
export const ProjectKnowledgeSuggestionStatusSchema = z.enum(['pending', 'accepted', 'dismissed']);

export const ProjectKnowledgeSuggestionSchema = z.object({
  suggestionId: ProjectKnowledgeSuggestionIdSchema,
  projectId: ProjectIdSchema,
  workspaceId: WorkspaceIdSchema,
  agentId: AgentIdSchema,
  generation: z.number().int().nonnegative(),
  trigger: ProjectKnowledgeSuggestionTriggerSchema,
  title: z.string(),
  content: z.string(),
  status: ProjectKnowledgeSuggestionStatusSchema,
  knowledgeItemId: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable()
}).strict();
export type ProjectKnowledgeSuggestion = z.infer<typeof ProjectKnowledgeSuggestionSchema>;


const boundedUtf8 = (maxBytes: number) => z.string().min(1).refine((value) => new TextEncoder().encode(value).byteLength <= maxBytes && !value.includes('\0'), `must be at most ${maxBytes} UTF-8 bytes`);

export const ProjectDefaultsGetInputSchema = z.object({ projectId: ProjectIdSchema }).strict();
export const ProjectDefaultsSetInputSchema = z.object({
  projectId: ProjectIdSchema,
  defaults: ProjectDefaultsSchema.nullable(),
  expectedGeneration: z.number().int().nonnegative(),
  confirmEnvironmentInjection: z.literal(true).optional()
}).strict();
export const ProjectKnowledgeSuggestionListInputSchema = z.object({
  projectId: ProjectIdSchema,
  status: ProjectKnowledgeSuggestionStatusSchema.optional()
}).strict();
export const ProjectKnowledgeSuggestionReviewInputSchema = z.object({
  suggestionId: ProjectKnowledgeSuggestionIdSchema,
  decision: z.enum(['accept', 'dismiss']),
  /** Accepted suggestions are saved as `note` unless the owner picks another kind. */
  kind: z.enum(['note', 'runbook', 'memory', 'journal']).optional(),
  title: boundedUtf8(PROJECT_DEFAULTS_LIMITS.suggestionTitleBytes).optional(),
  content: boundedUtf8(PROJECT_DEFAULTS_LIMITS.suggestionContentBytes).optional(),
  idempotencyKey: IdempotencyKeySchema.optional()
}).strict();
export type ProjectKnowledgeSuggestionReviewInput = z.infer<typeof ProjectKnowledgeSuggestionReviewInputSchema>;
export type ProjectDefaultsSetInput = z.infer<typeof ProjectDefaultsSetInputSchema>;
