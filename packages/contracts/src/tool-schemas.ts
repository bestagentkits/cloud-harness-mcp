import { z } from 'zod';
import { AgentIdSchema, ExecutorNetworkProfileSchema, IdempotencyKeySchema, OperationIdSchema, RepositorySelectorSchema, SessionIdSchema, ShellIdSchema, SkillRevisionIdSchema, SkillSetIdSchema, TaskIdSchema, WorkspaceIdSchema } from './identifiers.js';
import { AgentDependencyBootstrapSchema, AgentProxyOperationSchema, AgentRuntimeKindSchema, AgentStatusSchema, HookEventSchema, MemoryScopeSchema, ProvenanceSourceSchema, type RunnerOperation } from './runner-api.js';
import { SkillSuggestInputSchema } from './typesafe-schemas.js';
import { ExecEnvSchema } from './exec-env.js';
import { TaskRecipeNameSchema } from './task-recipes.js';
import { MAX_WORKSPACE_REPOSITORIES_LIMIT } from './config.js';
import { KitLockSchema } from './kit-lock.js';
import { WORKSPACE_LIFECYCLE_BOUNDS } from './workspace-lifecycle.js';
import { AccountConnectionIdSchema } from './runtime-accounts.js';
import { RuntimeAccountListToolInputSchema } from './runtime-accounts-api.js';
import { GitHubRepositoriesListInputSchema, GitHubRepositoryCreateInputSchema, GitHubRepositoryReferenceSchema, WorkspacePromotionSchema } from './github-repository-schemas.js';
import { CapabilityPresetSchema } from './capability-presets.js';
import { CodingRemediateActionSchema, CodingShipActionSchema } from './coding-actions.js';
import { ApprovalItemIdSchema } from './approvals-api.js';
import { AgentIsolationSchema, AgentMissionSpawnSchema } from './agent-missions-api.js';
import {
  ModelConnectionVerifyToolInputSchema,
  ModelProfileCreateToolInputSchema,
  ModelProfileListToolInputSchema,
  ModelProfileUpdateToolInputSchema,
  ModelProfileValidateToolInputSchema,
  ModelProviderListToolInputSchema,
  ModelSpendSummaryToolInputSchema
} from './model-tool-schemas.js';
import { ModelCatalogSearchInputSchema } from './model-catalog-schemas.js';
import { AgentTraceExportInputSchema, AgentTraceGetInputSchema, AgentTraceSpansInputSchema, AgentTracesListInputSchema } from './agent-traces-api.js';
import { AgentEventTypeSchema } from './agent-events-api.js';
import { PackagesApplyInputSchema, PackagesListInputSchema, PackagesPlanInputSchema, PackagesRemoveInputSchema, PackagesRollbackInputSchema, PackagesStatusInputSchema } from './package-schemas.js';
import {
  JournalTypeSchema,
  KnowledgeItemIdSchema,
  KnowledgeKindSchema,
  KNOWLEDGE_KINDS,
  KnowledgeLinkIdSchema,
  KnowledgeRelationSchema,
  KnowledgeScopeSchema,
  KnowledgeTagSchema,
  ProjectIdSchema
} from './knowledge-schemas.js';
const relativePath = z.string().min(1).max(1_024).refine((value) => {
  const normalized = value.replaceAll('\\', '/');
  return !normalized.startsWith('/') && !/^[A-Za-z]:/.test(normalized) && !normalized.split('/').includes('..') && !normalized.includes('\0');
}, 'path must stay workspace-relative');
const entryPath = relativePath.refine((value) => value.replaceAll('\\', '/') !== '.', 'path must identify an entry below the workspace root');
const workspace = { workspaceId: WorkspaceIdSchema.optional() };
/** A repository alias names one checkout under `repos/<alias>/`; it can never contain `_`, so it cannot collide with a `repo_…` id. */
export const RepositoryAliasSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, 'repository alias must be 1-40 lowercase letters, digits, or inner hyphens');
const repository = { repositoryId: RepositorySelectorSchema.optional() };
export const WorkspaceRepositoryAccessSchema = z.enum(['read-write', 'read-only']);
export const WorkspaceRepositoryInputSchema = z.object({
  url: z.url(),
  alias: RepositoryAliasSchema,
  ref: z.string().min(1).max(255).refine((value) => !value.startsWith('-') && !value.includes('\0'), 'Git argument cannot start with a dash').optional(),
  access: WorkspaceRepositoryAccessSchema.default('read-write')
    .describe('read-only blocks brokered pushes, finalize pushes, and GitHub write actions for this repository; it is not runtime isolation.')
}).strict();
const pagination = { cursor: z.string().max(256).optional(), limit: z.number().int().min(1).max(500).default(100) };
const gitArgument = z.string().min(1).max(255).refine((value) => !value.startsWith('-') && !value.includes('\0'), 'Git argument cannot start with a dash');
const finalizePreflight = z.object({ checkDiff: z.boolean().default(true), forbiddenPatterns: z.array(z.string()).optional() });
const pullRequestTitle = z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'title cannot contain null bytes');
const pullRequestBody = z.string().max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes');
const pullRequestBranch = (name: string) => z.string().min(1).max(256).refine((val) => !val.includes('\0'), `${name} cannot contain null bytes`);
/** One repository step of `workspace_repos_finalize`: the `workspace_finalize` inputs plus an optional pull request. */
export const ReposFinalizeStepInputSchema = z.object({
  repositoryId: RepositorySelectorSchema.describe('Repository of this step, by repo_ id or alias.'),
  commitMessage: z.string().min(1).max(10_000),
  paths: z.array(relativePath).max(500).optional(),
  all: z.boolean().default(true),
  branch: gitArgument.optional().describe('Branch to push; defaults to the checkout\'s current branch.'),
  push: z.boolean().default(true),
  pullRequest: z.object({
    title: pullRequestTitle,
    body: pullRequestBody.optional(),
    base: pullRequestBranch('base').optional().describe('Base branch; defaults to main, as github_action pr_create does.'),
    draft: z.boolean().default(false)
  }).strict().optional().describe('Open a pull request from the pushed branch once this step\'s push succeeded.')
}).strict().superRefine((input, context) => {
  if (!input.all && (!input.paths || input.paths.length === 0)) {
    context.addIssue({ code: 'custom', path: ['paths'], message: 'paths are required when all is false' });
  }
  if (input.all && input.paths && input.paths.length > 0) {
    context.addIssue({ code: 'custom', path: ['paths'], message: 'paths must be empty when all is true' });
  }
  if (input.pullRequest && !input.push) {
    context.addIssue({ code: 'custom', path: ['pullRequest'], message: 'pullRequest requires push' });
  }
});
const gitFetchRef = gitArgument.refine((value) => !value.includes(':'), 'Git fetch ref cannot contain a destination');
const gitObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'expected remote object ID must be a lowercase SHA-1 or SHA-256 hash');
const gitRefspec = z.string().min(1).max(512).refine((value) => {
  if (value.startsWith('-') || value.startsWith(':') || value.includes('\0') || value.includes('\n') || value.includes('..') || value.includes('@{')) return false;
  const [source, destination, extra] = value.split(':');
  if (!source || extra !== undefined || !/^(?:HEAD|[A-Za-z0-9._/-]+)$/.test(source)) return false;
  if (destination === undefined) return true;
  if (destination.startsWith('refs/')) return /^refs\/heads\/[A-Za-z0-9._/-]+$/.test(destination);
  return /^[A-Za-z0-9._/-]+$/.test(destination);
}, 'invalid Git branch push refspec');
const sessionName = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
export const EnvironmentIdSchema = z.string().regex(/^env_[A-Za-z0-9_-]{20,80}$/);
const SkillFilterSchema = z.object({
  include: z.array(z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/)).max(128).optional(),
  exclude: z.array(z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/)).max(128).optional()
}).strict().superRefine((val, ctx) => {
  if (val.include && val.exclude) {
    ctx.addIssue({ code: 'custom', message: 'include and exclude cannot both be specified' });
  }
});

const RegistryToolkitReferenceSchema = z.string().min(1).max(300).refine((value) => !value.includes('\0'), 'reference cannot contain null bytes');

export const ToolkitRegistrySelectionSchema = z.object({
  kind: z.literal('registry'),
  provider: z.enum(['skills-sh', 'skillx']),
  instanceId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  reference: RegistryToolkitReferenceSchema,
  ref: gitObjectId.optional(),
  subdirectory: relativePath.optional(),
  scope: z.enum(['owner', 'workspace']).default('owner'),
  skills: SkillFilterSchema.optional(),
  activation: z.literal('skills-only').default('skills-only')
}).strict();

export type ToolkitRegistrySelection = z.infer<typeof ToolkitRegistrySelectionSchema>;

export const SkillSetSelectionSchema = z.object({
  skillSetId: SkillSetIdSchema,
  expectedGeneration: z.number().int().positive()
}).strict();

/**
 * The identity an override pins. A library skill (a Skill Set member) is pinned by its `skrev_`
 * revision id; a toolkit skill has no library revision, so it is pinned by its content digest, which
 * is also how a toolkit skill is identified in the launch projection.
 */
export const SkillOverrideRevisionSchema = z.union([
  SkillRevisionIdSchema,
  z.string().regex(/^[0-9a-f]{64}$/, 'expected a skrev_ revision id or a 64-character lowercase hex content digest')
]);

export const SkillOverrideMapSchema = z.record(
  z.string().regex(/^[A-Za-z0-9._-]{1,80}$/, 'invalid skill name'),
  SkillOverrideRevisionSchema
).refine((value) => Object.keys(value).length <= 128, 'at most 128 skill overrides per launch');

export type SkillSetSelection = z.infer<typeof SkillSetSelectionSchema>;
export type SkillOverrideMap = z.infer<typeof SkillOverrideMapSchema>;

export const ToolkitSelectionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('preset'),
    instanceId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/).optional(),
    id: z.enum(['mattpocock/skills', 'obra/superpowers']),
    version: z.string().max(80).optional(),
    scope: z.enum(['owner', 'workspace']).default('owner'),
    skills: SkillFilterSchema.optional(),
    activation: z.enum(['skills-only', 'toolkit-default']).default('toolkit-default')
  }).strict(),
  z.object({
    kind: z.literal('git'),
    instanceId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
    url: z.string().url().refine((val) => val.startsWith('https://'), 'Git toolkit URL must use HTTPS'),
    ref: gitObjectId.optional(),
    subdirectory: relativePath.optional(),
    scope: z.enum(['owner', 'workspace']).default('owner'),
    skills: SkillFilterSchema.optional(),
    layout: z.object({
      skillRoots: z.array(relativePath).max(16).default(['skills']),
      recursive: z.boolean().default(true)
    }).strict().default({ skillRoots: ['skills'], recursive: true }),
    activation: z.literal('skills-only').default('skills-only')
  }).strict(),
  ToolkitRegistrySelectionSchema,
  // Licensed AgentKit kits. The runner resolves the signed package through the
  // first-party registry with an operator-provisioned credential, verifies the
  // manifest signature and package digest, and mounts skills read-only.
  z.object({
    kind: z.literal('agentkit'),
    instanceId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/).optional(),
    kitId: z.enum(['engineer', 'marketing']),
    channel: z.enum(['dev', 'beta', 'stable']).default('stable'),
    version: z.string().max(80).regex(
      /^v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
      'expected a semantic version'
    ).optional(),
    // Licensed content stays owner-scoped: it is mounted read-only and never
    // materialized into a repository that may later be published.
    scope: z.literal('owner').default('owner'),
    skills: SkillFilterSchema.optional(),
    activation: z.literal('skills-only').default('skills-only')
  }).strict()
]);

export type ToolkitSelection = z.infer<typeof ToolkitSelectionSchema>;

/**
 * Canonical identity for one selection, used for request fingerprints and
 * duplicate detection. Caller-supplied instance ids win; curated presets and
 * licensed kits derive theirs from their own coordinates.
 */
export function toolkitSelectionIdentity(selection: ToolkitSelection): string {
  if (selection.kind === 'preset') return selection.instanceId ?? selection.id;
  if (selection.kind === 'git' || selection.kind === 'registry') return selection.instanceId;
  return selection.instanceId ?? `agentkit:${selection.kitId}:${selection.channel}`;
}

/**
 * One licensed AgentKit kit as advertised by `toolkits_list`. `available` is the
 * instance-level gate (pinned registry key material); `credentialReady` is the
 * per-principal gate (a stored licence token). Neither value is a credential.
 */
export const LicensedKitCatalogEntrySchema = z.object({
  kind: z.literal('agentkit'),
  kitId: z.enum(['engineer', 'marketing']),
  name: z.string().min(1).max(120),
  description: z.string().min(1).max(512),
  defaultChannel: z.enum(['dev', 'beta', 'stable']),
  available: z.boolean(),
  credentialReady: z.boolean(),
  requiresCredentialSecret: z.string().min(1).max(120),
  supportedScopes: z.array(z.literal('owner')).length(1),
  activation: z.literal('skills-only'),
  verification: z.literal('registry-signed')
}).strict();

export type LicensedKitCatalogEntry = z.infer<typeof LicensedKitCatalogEntrySchema>;

// A ref or revision GitHub resolves server-side: branch, tag, or commit SHA. It is placed in a REST path,
// so traversal, range syntax, and option-like values are refused up front.
const githubRevision = z.string().min(1).max(255).refine((value) =>
  /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('-') && !value.startsWith('/') && !value.includes('..') && !value.endsWith('/'),
'revision must be a branch, tag, or commit SHA without range syntax');
const githubHistoryPath = relativePath.refine((value) => !value.includes('?') && !value.includes('#'), 'path cannot contain query or fragment characters');
// A repository entry read by file_read. It travels as a GraphQL variable, so any character a Git path holds
// is allowed; only empty, ".", and ".." segments are refused.
const githubContentPath = relativePath.refine(
  (value) => !value.includes('\\') && value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
  'path must name a repository entry without empty, ".", or ".." segments'
);
// tree_list walks a directory recursively and returns at most this many entries, and fewer when they do
// not fit the response budget; its result says which cut applied.
export const TREE_LIST_DEFAULT_MAX_ENTRIES = 1_000;
const TREE_LIST_MAX_ENTRIES = 10_000;
const treeListMaxEntries = z.number().int().min(1).max(TREE_LIST_MAX_ENTRIES).describe(
  `tree_list only: most entries to return (default ${TREE_LIST_DEFAULT_MAX_ENTRIES}, at most ${TREE_LIST_MAX_ENTRIES}).`
);
// code_search sends this text to GitHub's code search, and the helper appends the bound repository's repo:
// qualifier. Only the qualifiers below may narrow it; any other qualifier (repo:, org:, user:, ...), a boolean
// operator, or a parenthesis could widen the search past that repository, so it is refused.
export const CODE_SEARCH_QUERY_MAX_CHARS = 200;
export const CODE_SEARCH_DEFAULT_LIMIT = 20;
export const CODE_SEARCH_MAX_LIMIT = 100;
export const CODE_SEARCH_QUALIFIERS = ['path', 'language', 'extension', 'filename'] as const;
const CODE_SEARCH_TOKEN = /"[^"]*"|[^\s"]+/g;
const CODE_SEARCH_QUALIFIER_TOKEN = new RegExp(`^-?(?:${CODE_SEARCH_QUALIFIERS.join('|')}):[^\\s:"()]+$`);
/** Why a code_search query is refused, or undefined when it is acceptable. The gh helper applies the same rules. */
export function codeSearchQueryProblem(query: string): string | undefined {
  if (query.length > CODE_SEARCH_QUERY_MAX_CHARS) return `query must be at most ${CODE_SEARCH_QUERY_MAX_CHARS} characters`;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
  if (/[\u0000-\u001f\u007f]/.test(query)) return 'query cannot contain control characters';
  // GitHub may read a backslash as an escape (for example of a quote), which would tokenise differently from here.
  if (query.includes('\\')) return 'query cannot contain a backslash';
  if (query.replace(CODE_SEARCH_TOKEN, '').trim() !== '') return 'query has an unbalanced double quote';
  let terms = 0;
  for (const token of query.match(CODE_SEARCH_TOKEN) ?? []) {
    if (token.startsWith('"')) {
      if (token.length > 2) terms += 1;
      continue;
    }
    if (token === 'AND' || token === 'OR' || token === 'NOT') return `query cannot use the ${token} operator`;
    if (/[()]/.test(token)) return 'query cannot contain parentheses outside double quotes';
    if (token.includes(':')) {
      if (!CODE_SEARCH_QUALIFIER_TOKEN.test(token)) {
        return `qualifier ${token.slice(0, 40)} is not allowed; use only ${CODE_SEARCH_QUALIFIERS.map((name) => `${name}:`).join(', ')}, or quote the text`;
      }
      continue;
    }
    terms += 1;
  }
  return terms === 0 ? 'query must contain a search term besides qualifiers' : undefined;
}
const githubCodeSearchQuery = z.string().min(1).superRefine((value, context) => {
  const problem = codeSearchQueryProblem(value);
  if (problem) context.addIssue({ code: 'custom', message: problem });
}).describe(
  `code_search only: search text (at most ${CODE_SEARCH_QUERY_MAX_CHARS} characters), optionally narrowed by ${CODE_SEARCH_QUALIFIERS.map((name) => `${name}:`).join(', ')}; the repository is always the bound one.`
);
// batch_read runs several file_read and tree_list reads of one repository at one commit in one helper container.
// Neither an item nor the batch takes a cursor: a file cut to its share of the response continues with file_read.
export const BATCH_READ_MAX_ITEMS = 20;
/** The only actions a batch_read item may name; the agent runtimes' proxied schemas mirror this list. */
export const BATCH_READ_ITEM_ACTIONS = ['file_read', 'tree_list'] as const;
const githubBatchReadItem = z.discriminatedUnion('action', [
  z.object({ action: z.literal('file_read'), path: githubContentPath }).strict(),
  z.object({
    action: z.literal('tree_list'),
    path: githubContentPath.optional(),
    maxEntries: treeListMaxEntries.default(TREE_LIST_DEFAULT_MAX_ENTRIES)
  }).strict()
]);
const githubBatchReadItems = z.array(githubBatchReadItem).min(1).max(BATCH_READ_MAX_ITEMS).describe(
  `batch_read only: 1 to ${BATCH_READ_MAX_ITEMS} reads, each { action: "file_read", path } or { action: "tree_list", path?, maxEntries? }, all at the one commit sha resolves to.`
);
// An opaque continuation token returned by pr_diff, file_read, or code_search; the runner validates its content.
const githubReadCursor = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/, 'cursor must be a value returned by a previous call');
const isoInstant = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);

/**
 * Read-only GitHub actions that github_action also still accepts for compatibility. They never mutate the
 * repository or its issues and pull requests.
 */
export const GITHUB_ACTION_READ_ACTIONS = [
  'pr_list', 'pr_view', 'pr_review_threads', 'pr_reviews', 'issue_list', 'issue_view', 'commit_list', 'compare', 'release_list', 'tag_list',
  'ref_get', 'commit_status_get', 'check_runs_list', 'workflow_runs_list', 'workflow_run_view'
] as const;
/** Every read-only GitHub action the github_read tool serves; the newer ones exist only there. */
export const GITHUB_READ_ACTIONS = [...GITHUB_ACTION_READ_ACTIONS, 'pr_diff', 'file_read', 'tree_list', 'repository_info', 'code_search', 'batch_read'] as const;
/** Mutating GitHub actions that stay on the destructive-annotated github_action tool. */
export const GITHUB_WRITE_ACTIONS = [
  'pr_create', 'pr_update', 'pr_comment', 'issue_create', 'issue_comment', 'issue_comment_update',
  'label_create', 'issue_labels_add', 'issue_labels_remove', 'issue_update', 'issue_publish',
  'pr_review', 'pr_review_comment', 'pr_review_reply', 'pr_review_thread_resolve', 'pr_review_thread_unresolve',
  'pr_reviewers_request', 'pr_reviewers_remove', 'pr_ready', 'pr_convert_to_draft',
  'pr_merge', 'pr_auto_merge_enable', 'pr_auto_merge_disable',
  'commit_status_create', 'check_run_create', 'check_run_update', 'workflow_dispatch', 'workflow_run_rerun_failed'
] as const;

const reviewBody = z.string().min(1).max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes');
const githubLogin = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, 'invalid GitHub username');
// A team is addressed by its slug inside the organization that owns the repository.
const githubTeamSlug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, 'invalid GitHub team slug');
// GraphQL node IDs of review threads (`PRRT_...`) come from pr_review_threads.
const reviewThreadId = z.string().regex(/^PRRT_[A-Za-z0-9_-]{4,200}$/, 'threadId must be a review thread node id from pr_review_threads');
const reviewSide = z.enum(['LEFT', 'RIGHT']);
const mergeMethod = z.enum(['merge', 'squash', 'rebase']);
const reviewerList = <T extends z.ZodType<string>>(item: T) => z.array(item).max(15);
// A fully qualified branch or tag ref, placed in a REST path like a revision.
const githubRef = githubRevision.refine((value) => /^refs\/(?:heads|tags)\/./.test(value), 'ref must be a fully qualified refs/heads/... or refs/tags/... name');
// A workflow is addressed by its numeric ID or its file name under .github/workflows.
const workflowRef = z.union([
  z.number().int().positive(),
  z.string().regex(/^(?:[1-9][0-9]{0,18}|[A-Za-z0-9._-]{1,200}\.ya?ml)$/, 'workflow must be a numeric ID or a workflow file name such as ci.yml')
]);
const workflowRunId = z.number().int().positive();
const commitStatusState = z.enum(['error', 'failure', 'pending', 'success']);
const commitStatusContext = z.string().min(1).max(255).refine((val) => !val.includes('\0') && !val.includes('\n'), 'context cannot contain null bytes or newlines');
const commitStatusDescription = z.string().max(140).refine((val) => !val.includes('\0'), 'description cannot contain null bytes');
const commitStatusTargetUrl = z.url({ protocol: /^https$/ }).max(2_048);
const singleLine = (max: number, field: string) => z.string().min(1).max(max)
  .refine((val) => !val.includes('\0') && !val.includes('\n') && !val.includes('\r'), `${field} cannot contain null bytes or newlines`);
const checkRunName = singleLine(255, 'name');
const checkRunStatus = z.enum(['queued', 'in_progress', 'completed']);
// `action_required` needs a details URL and `stale` is set by GitHub only, so neither is accepted.
const checkRunConclusion = z.enum(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out']);
const checkRunId = z.number().int().positive();
// GitHub caps a check run summary at 65,535 characters. Bounding the UTF-8 bytes as well keeps the
// helper argument well inside the per-argument size limit of a command line.
const checkRunSummary = z.string().min(1).max(65_535)
  .refine((val) => !val.includes('\0'), 'summary cannot contain null bytes')
  .refine((val) => new TextEncoder().encode(val).length <= 65_535, 'summary must be at most 65,535 UTF-8 bytes');
const checkRunOutput = { title: singleLine(255, 'title').optional(), summary: checkRunSummary.optional() };
const checkRunOutputComplete = (input: { title?: string | undefined; summary?: string | undefined }, context: z.RefinementCtx) => {
  if ((input.title === undefined) !== (input.summary === undefined)) {
    context.addIssue({ code: 'custom', path: [input.title === undefined ? 'title' : 'summary'], message: 'title and summary are set together' });
  }
};
const checkRunConclusionRequired = (input: { status?: string | undefined; conclusion?: string | undefined }, context: z.RefinementCtx) => {
  if (input.status === 'completed' && input.conclusion === undefined) {
    context.addIssue({ code: 'custom', path: ['conclusion'], message: 'conclusion is required when status is completed' });
  }
  if (input.conclusion !== undefined && input.status !== undefined && input.status !== 'completed') {
    context.addIssue({ code: 'custom', path: ['status'], message: 'a conclusion completes the check run, so status must be completed' });
  }
};
const workflowRunStatus = z.enum([
  'queued', 'in_progress', 'completed', 'requested', 'waiting', 'pending',
  'success', 'failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'neutral', 'stale'
]);
const workflowEvent = z.string().regex(/^[a-z_]{1,64}$/, 'event must be a GitHub event name such as push or workflow_dispatch');
const workflowInputs = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/, 'input names must be workflow_dispatch input identifiers'),
  z.string().max(65_536).refine((val) => !val.includes('\0'), 'input values cannot contain null bytes')
).refine((inputs) => Object.keys(inputs).length <= 25, 'workflow_dispatch accepts at most 25 inputs')
  // GitHub caps the dispatch inputs payload at 65,535 characters; the bound also keeps the helper argument small.
  .refine((inputs) => new TextEncoder().encode(JSON.stringify(inputs)).length <= 65_535, 'workflow_dispatch inputs must serialize to at most 65,535 bytes');
// The dispatch API runs a workflow on a branch or tag, never on a bare commit.
const workflowDispatchRef = githubRevision.refine((value) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value), 'workflow_dispatch ref must be a branch or tag, not a commit SHA');

// The flat tool input advertises the largest per-action maximum, so its description has to name the
// tighter maximum every other action enforces; otherwise a client reads 250 and is rejected at 101.
const GITHUB_COMPARE_LIMIT_MAX = 250;
const GITHUB_LIST_LIMIT_MAX = 100;
const githubFlatLimit = z.number().int().min(1).max(GITHUB_COMPARE_LIMIT_MAX).optional().describe(
  `Maximum items to return. compare accepts up to ${GITHUB_COMPARE_LIMIT_MAX} files; every other list action accepts up to ${GITHUB_LIST_LIMIT_MAX}.`
);

const githubReadActionSchemas = [
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_list'),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(20),
    state: z.enum(['open', 'closed', 'all']).default('open')
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_view'),
    prNumber: z.number().int().positive()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_review_threads'),
    prNumber: z.number().int().positive(),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(50)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_reviews'),
    prNumber: z.number().int().positive()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_list'),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(20),
    state: z.enum(['open', 'closed', 'all']).default('open')
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_view'),
    issueNumber: z.number().int().positive()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('commit_list'),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(30),
    sha: githubRevision.optional(),
    path: githubHistoryPath.optional(),
    since: isoInstant.optional(),
    until: isoInstant.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('compare'),
    base: githubRevision,
    head: githubRevision,
    limit: z.number().int().min(1).max(GITHUB_COMPARE_LIMIT_MAX).default(100)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('release_list'),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(20)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('tag_list'),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(30)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('ref_get'),
    ref: githubRef
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('commit_status_get'),
    sha: githubRevision,
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(100)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('check_runs_list'),
    sha: githubRevision,
    checkName: z.string().min(1).max(255).refine((val) => !val.includes('\0'), 'checkName cannot contain null bytes').optional(),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(100)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('workflow_runs_list'),
    workflow: workflowRef.optional(),
    headSha: gitObjectId.optional(),
    branch: githubRevision.optional(),
    event: workflowEvent.optional(),
    status: workflowRunStatus.optional(),
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(20)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('workflow_run_view'),
    runId: workflowRunId,
    limit: z.number().int().min(1).max(GITHUB_LIST_LIMIT_MAX).default(100)
  })
] as const;

// Served only by github_read, so the destructive-annotated github_action never gains another read path.
const githubReadToolOnlyActionSchemas = [
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_diff'),
    prNumber: z.number().int().positive(),
    cursor: githubReadCursor.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('file_read'),
    path: githubContentPath,
    sha: githubRevision,
    cursor: githubReadCursor.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('tree_list'),
    path: githubContentPath.optional(),
    sha: githubRevision.default('HEAD'),
    maxEntries: treeListMaxEntries.default(TREE_LIST_DEFAULT_MAX_ENTRIES)
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('repository_info'),
    sha: githubRevision.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('code_search'),
    query: githubCodeSearchQuery,
    limit: z.number().int().min(1).max(CODE_SEARCH_MAX_LIMIT).default(CODE_SEARCH_DEFAULT_LIMIT),
    cursor: githubReadCursor.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('batch_read'),
    sha: githubRevision.optional(),
    items: githubBatchReadItems
  })
] as const;

const githubActionUnion = z.discriminatedUnion('action', [
  ...githubReadActionSchemas,
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_create'),
    title: pullRequestTitle,
    body: pullRequestBody.default(''),
    head: pullRequestBranch('head'),
    base: pullRequestBranch('base').default('main'),
    draft: z.boolean().default(false),
    labels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_update'),
    prNumber: z.number().int().positive(),
    title: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'title cannot contain null bytes').optional(),
    body: z.string().max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes').optional(),
    base: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'base cannot contain null bytes').optional(),
    state: z.enum(['open', 'closed']).optional()
  }).superRefine((input, context) => {
    if (!input.title && !input.body && !input.base && !input.state) {
      context.addIssue({ code: 'custom', path: ['title'], message: 'at least one of title, body, base, or state is required' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_comment'),
    prNumber: z.number().int().positive(),
    body: z.string().min(1).max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes'),
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_review'),
    prNumber: z.number().int().positive(),
    event: z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']),
    body: z.string().max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes').optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    if (input.event !== 'APPROVE' && !input.body?.trim()) {
      context.addIssue({ code: 'custom', path: ['body'], message: 'body is required for COMMENT and REQUEST_CHANGES reviews' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_review_comment'),
    prNumber: z.number().int().positive(),
    body: reviewBody,
    path: githubHistoryPath,
    line: z.number().int().positive(),
    startLine: z.number().int().positive().optional(),
    side: reviewSide.default('RIGHT'),
    startSide: reviewSide.optional(),
    commitId: gitObjectId.optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    if (input.startLine !== undefined && (input.startSide ?? input.side) === input.side && input.startLine >= input.line) {
      context.addIssue({ code: 'custom', path: ['startLine'], message: 'startLine must be lower than line' });
    }
    if (input.startSide !== undefined && input.startLine === undefined) {
      context.addIssue({ code: 'custom', path: ['startSide'], message: 'startSide requires startLine' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_review_reply'),
    threadId: reviewThreadId,
    body: reviewBody,
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_review_thread_resolve'),
    threadId: reviewThreadId
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_review_thread_unresolve'),
    threadId: reviewThreadId
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_reviewers_request'),
    prNumber: z.number().int().positive(),
    reviewers: reviewerList(githubLogin).optional(),
    teamReviewers: reviewerList(githubTeamSlug).optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    if (!input.reviewers?.length && !input.teamReviewers?.length) {
      context.addIssue({ code: 'custom', path: ['reviewers'], message: 'at least one of reviewers or teamReviewers is required' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_reviewers_remove'),
    prNumber: z.number().int().positive(),
    reviewers: reviewerList(githubLogin).optional(),
    teamReviewers: reviewerList(githubTeamSlug).optional()
  }).superRefine((input, context) => {
    if (!input.reviewers?.length && !input.teamReviewers?.length) {
      context.addIssue({ code: 'custom', path: ['reviewers'], message: 'at least one of reviewers or teamReviewers is required' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_ready'),
    prNumber: z.number().int().positive()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_convert_to_draft'),
    prNumber: z.number().int().positive()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_merge'),
    prNumber: z.number().int().positive(),
    method: mergeMethod,
    commitTitle: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'commitTitle cannot contain null bytes').optional(),
    commitBody: z.string().max(65_536).refine((val) => !val.includes('\0'), 'commitBody cannot contain null bytes').optional(),
    matchHeadCommit: gitObjectId.optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    if (input.method === 'rebase' && (input.commitTitle || input.commitBody)) {
      context.addIssue({ code: 'custom', path: ['commitTitle'], message: 'GitHub does not accept a commit message for rebase merges' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_auto_merge_enable'),
    prNumber: z.number().int().positive(),
    method: mergeMethod,
    commitTitle: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'commitTitle cannot contain null bytes').optional(),
    commitBody: z.string().max(65_536).refine((val) => !val.includes('\0'), 'commitBody cannot contain null bytes').optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    if (input.method === 'rebase' && (input.commitTitle || input.commitBody)) {
      context.addIssue({ code: 'custom', path: ['commitTitle'], message: 'GitHub does not accept a commit message for rebase merges' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('pr_auto_merge_disable'),
    prNumber: z.number().int().positive()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('commit_status_create'),
    sha: gitObjectId,
    state: commitStatusState,
    context: commitStatusContext,
    description: commitStatusDescription.optional(),
    targetUrl: commitStatusTargetUrl.optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('check_run_create'),
    sha: gitObjectId,
    name: checkRunName,
    status: checkRunStatus.default('in_progress'),
    conclusion: checkRunConclusion.optional(),
    externalId: singleLine(100, 'externalId').optional(),
    ...checkRunOutput,
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    checkRunConclusionRequired(input, context);
    checkRunOutputComplete(input, context);
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('check_run_update'),
    checkRunId,
    status: checkRunStatus.optional(),
    conclusion: checkRunConclusion.optional(),
    ...checkRunOutput
  }).superRefine((input, context) => {
    if (input.status === undefined && input.conclusion === undefined && input.title === undefined) {
      context.addIssue({ code: 'custom', path: ['status'], message: 'at least one of status, conclusion, or title and summary is required' });
    }
    checkRunConclusionRequired(input, context);
    checkRunOutputComplete(input, context);
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('workflow_dispatch'),
    workflow: workflowRef,
    ref: workflowDispatchRef,
    inputs: workflowInputs.optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('workflow_run_rerun_failed'),
    runId: workflowRunId,
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_create'),
    title: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'title cannot contain null bytes'),
    body: z.string().max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes').default(''),
    labels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
    assignees: z.array(z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, 'invalid GitHub username')).max(10).optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_comment'),
    issueNumber: z.number().int().positive(),
    body: z.string().min(1).max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes'),
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_comment_update'),
    commentId: z.number().int().positive(),
    body: z.string().min(1).max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes')
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('label_create'),
    name: z.string().min(1).max(100).refine((val) => !val.includes('\0'), 'label name cannot contain null bytes'),
    color: z.string().regex(/^[0-9A-Fa-f]{6}$/).optional(),
    description: z.string().max(200).optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_labels_add'),
    issueNumber: z.number().int().positive(),
    labels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).min(1).max(50),
    createMissing: z.boolean().default(true),
    idempotencyKey: IdempotencyKeySchema.optional()
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_labels_remove'),
    issueNumber: z.number().int().positive(),
    label: z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_update'),
    issueNumber: z.number().int().positive(),
    title: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'title cannot contain null bytes').optional(),
    body: z.string().max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes').optional(),
    state: z.enum(['open', 'closed']).optional(),
    stateReason: z.enum(['completed', 'not_planned', 'reopened']).optional()
  }).superRefine((input, context) => {
    if (!input.title && !input.body && !input.state) {
      context.addIssue({ code: 'custom', path: ['title'], message: 'at least one of title, body, or state is required' });
    }
    if (input.stateReason && input.state !== 'closed' && input.stateReason !== 'reopened') {
      context.addIssue({ code: 'custom', path: ['stateReason'], message: 'stateReason is valid only when closing or reopening an issue' });
    }
  }),
  z.object({
    ...workspace,
    ...repository,
    action: z.literal('issue_publish'),
    issueNumber: z.number().int().positive(),
    comment: z.string().max(65_536).refine((val) => !val.includes('\0'), 'comment cannot contain null bytes').optional(),
    addLabels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
    removeLabels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
    createMissingLabels: z.boolean().default(true),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    const hasComment = Boolean(input.comment?.trim());
    const hasAdd = Boolean(input.addLabels && input.addLabels.length > 0);
    const hasRemove = Boolean(input.removeLabels && input.removeLabels.length > 0);
    if (!hasComment && !hasAdd && !hasRemove) {
      context.addIssue({
        code: 'custom',
        path: ['comment'],
        message: 'at least one of comment, addLabels, or removeLabels is required'
      });
    }
    if (input.addLabels && input.removeLabels) {
      const addMap: Record<string, true> = {};
      for (const label of input.addLabels) addMap[label] = true;
      for (const label of input.removeLabels) {
        if (addMap[label]) {
          context.addIssue({
            code: 'custom',
            path: ['removeLabels'],
            message: `label "${label}" cannot appear in both addLabels and removeLabels`
          });
        }
      }
    }
  })
]);

// Only github_read accepts a repository reference: the action schemas it shares with github_action are
// extended here, so github_action and every write keep requiring a workspace.
const repositoryReference = {
  repository: GitHubRepositoryReferenceSchema.optional().describe(
    'Read this GitHub repository ("owner/name" or its https://github.com URL) without a workspace or executor. '
    + 'The runner re-checks the principal\'s grant on every call. Mutually exclusive with workspaceId and repositoryId.'
  )
};
const withRepositoryReference = <T extends z.ZodObject>(schema: T) => schema.extend(repositoryReference);
// SAFETY: `map` widens the action tuple to an array; every member is still a ZodObject with a literal
// `action`, which is all discriminatedUnion needs, and the parsed input is typed by `githubReadInput`.
const githubReadUnion = z.discriminatedUnion('action', [
  ...githubReadActionSchemas.map(withRepositoryReference),
  ...githubReadToolOnlyActionSchemas.map(withRepositoryReference)
] as unknown as [z.ZodObject, ...z.ZodObject[]]);

const githubReadInput = z.object({
  ...workspace,
  ...repository,
  ...repositoryReference,
  action: z.enum(GITHUB_READ_ACTIONS),
  limit: githubFlatLimit,
  state: z.enum(['open', 'closed', 'all']).optional(),
  prNumber: z.number().int().positive().optional(),
  issueNumber: z.number().int().positive().optional(),
  sha: githubRevision.optional(),
  // Each action's own schema below narrows the path; commit_list keeps refusing query and fragment characters.
  path: relativePath.optional(),
  since: isoInstant.optional(),
  until: isoInstant.optional(),
  base: githubRevision.optional(),
  head: githubRevision.optional(),
  ref: githubRef.optional(),
  checkName: z.string().min(1).max(255).optional(),
  workflow: workflowRef.optional(),
  headSha: gitObjectId.optional(),
  branch: githubRevision.optional(),
  event: workflowEvent.optional(),
  status: workflowRunStatus.optional(),
  runId: workflowRunId.optional(),
  cursor: githubReadCursor.optional(),
  maxEntries: treeListMaxEntries.optional(),
  query: githubCodeSearchQuery.optional(),
  items: githubBatchReadItems.optional()
}).superRefine((input, context) => {
  if (input.repository === undefined) return;
  for (const field of ['workspaceId', 'repositoryId'] as const) {
    if (input[field] !== undefined) {
      context.addIssue({ code: 'custom', path: [field], message: `repository reads without a workspace, so ${field} cannot be combined with it` });
    }
  }
});

const githubActionInput = z.object({
  ...workspace,
  ...repository,
  action: z.enum([...GITHUB_ACTION_READ_ACTIONS, ...GITHUB_WRITE_ACTIONS]),
  limit: githubFlatLimit,
  state: z.union([z.enum(['open', 'closed', 'all']), commitStatusState]).optional(),
  prNumber: z.number().int().positive().optional(),
  issueNumber: z.number().int().positive().optional(),
  commentId: z.number().int().positive().optional(),
  title: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'title cannot contain null bytes').optional(),
  body: z.string().max(65_536).refine((val) => !val.includes('\0'), 'body cannot contain null bytes').optional(),
  head: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'head cannot contain null bytes').optional(),
  base: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'base cannot contain null bytes').optional(),
  draft: z.boolean().optional(),
  labels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
  assignees: z.array(z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/, 'invalid GitHub username')).max(10).optional(),
  // Label names are bounded to 100 by their action schema; check run names may reach 255.
  name: z.string().min(1).max(255).refine((val) => !val.includes('\0'), 'name cannot contain null bytes').optional(),
  color: z.string().regex(/^[0-9A-Fa-f]{6}$/).optional(),
  description: z.string().max(200).optional(),
  label: z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas').optional(),
  createMissing: z.boolean().optional(),
  createMissingLabels: z.boolean().optional(),
  stateReason: z.enum(['completed', 'not_planned', 'reopened']).optional(),
  comment: z.string().max(65_536).refine((val) => !val.includes('\0'), 'comment cannot contain null bytes').optional(),
  addLabels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
  removeLabels: z.array(z.string().min(1).max(100).refine((val) => !val.includes('\0') && !val.includes(','), 'label cannot contain null bytes or commas')).max(50).optional(),
  sha: githubRevision.optional(),
  path: githubHistoryPath.optional(),
  since: isoInstant.optional(),
  until: isoInstant.optional(),
  event: z.union([z.enum(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']), workflowEvent]).optional(),
  line: z.number().int().positive().optional(),
  startLine: z.number().int().positive().optional(),
  side: reviewSide.optional(),
  startSide: reviewSide.optional(),
  commitId: gitObjectId.optional(),
  threadId: reviewThreadId.optional(),
  reviewers: reviewerList(githubLogin).optional(),
  teamReviewers: reviewerList(githubTeamSlug).optional(),
  method: mergeMethod.optional(),
  commitTitle: z.string().min(1).max(256).refine((val) => !val.includes('\0'), 'commitTitle cannot contain null bytes').optional(),
  commitBody: z.string().max(65_536).refine((val) => !val.includes('\0'), 'commitBody cannot contain null bytes').optional(),
  matchHeadCommit: gitObjectId.optional(),
  ref: z.string().min(1).max(255).optional(),
  checkName: z.string().min(1).max(255).optional(),
  workflow: workflowRef.optional(),
  headSha: gitObjectId.optional(),
  branch: githubRevision.optional(),
  status: workflowRunStatus.optional(),
  runId: workflowRunId.optional(),
  checkRunId: checkRunId.optional(),
  conclusion: checkRunConclusion.optional(),
  externalId: z.string().min(1).max(100).optional(),
  summary: checkRunSummary.optional(),
  context: commitStatusContext.optional(),
  targetUrl: commitStatusTargetUrl.optional(),
  inputs: workflowInputs.optional(),
  idempotencyKey: IdempotencyKeySchema.optional()
});

export const AgentProfileSelectorSchema = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/);
const profileId = AgentProfileSelectorSchema;
const uniqueProxyOperations = z.array(AgentProxyOperationSchema)
  .min(1)
  .max(AgentProxyOperationSchema.options.length)
  .refine((operations) => new Set(operations).size === operations.length, 'proxy operations must be unique');
const decimalCursor = z.string().regex(/^(?:0|[1-9]\d*)$/);
const positiveDecimalCursor = z.string().regex(/^[1-9]\d*$/);
const boundedUtf8Text = (maxBytes: number) =>
  z.string().min(1).refine((value) => Buffer.byteLength(value, 'utf8') <= maxBytes, `text must be <= ${maxBytes} bytes`);

const agentLookup = z.object({
  ...workspace,
  agentId: AgentIdSchema.optional(),
  idempotencyKey: IdempotencyKeySchema.optional()
}).strict().superRefine((input, context) => {
  if ((input.agentId === undefined) === (input.idempotencyKey === undefined)) {
    context.addIssue({
      code: 'custom',
      path: ['agentId'],
      message: 'either agentId or idempotencyKey must be provided, but not both'
    });
  }
});

/** Upper bound for one `exec_run` or `bash` command; the runner derives its stale toolbox sweep age from it. */
export const COMMAND_MAX_TIMEOUT_MS = 300_000;
/** A NUL byte cannot cross a process argv, so a command containing one is invalid input rather than a spawn failure. */
const shellCommand = z.string().min(1).max(32_768).refine((value) => !value.includes('\0'), 'command must not contain NUL bytes');

/**
 * Bounds for a structured `exec_run` argv. They match the policy descriptor's command limits, so an argv
 * the tool accepts is always one the policy gate can analyze token by token.
 */
export const EXEC_ARGV_LIMITS = Object.freeze({ maxTokens: 64, maxTokenLength: 512 });
const ARGV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;
const argvToken = z.string().min(1).max(EXEC_ARGV_LIMITS.maxTokenLength)
  .refine((value) => !value.includes('\0'), 'argv elements must not contain NUL bytes');
/**
 * An argv runs as one process with exactly these elements and no shell, so spaces, quotes and shell
 * metacharacters inside an element are literal bytes of that one argument.
 */
export const ExecArgvSchema = z.array(argvToken).min(1).max(EXEC_ARGV_LIMITS.maxTokens)
  .refine((argv) => !ARGV_ASSIGNMENT.test(argv[0] ?? ''), 'argv[0] must be a program, not a NAME=value assignment; pass environment variables in env');

type ExecCommandShape = { command?: string | undefined; argv?: string[] | undefined; env?: Record<string, string> | undefined; privileged?: boolean | undefined };
function refineExecCommand(input: ExecCommandShape, context: z.RefinementCtx): void {
  const hasCommand = input.command !== undefined;
  const hasArgv = input.argv !== undefined;
  if (hasCommand === hasArgv) {
    context.addIssue({ code: 'custom', path: hasArgv ? ['argv'] : ['command'], message: 'provide exactly one of command or argv' });
  }
  if (hasArgv && input.privileged === true) {
    context.addIssue({ code: 'custom', path: ['privileged'], message: 'privileged commands take a shell command, not argv' });
  }
  if (input.env !== undefined && input.privileged === true) {
    context.addIssue({ code: 'custom', path: ['env'], message: 'privileged commands cannot set environment variables' });
  }
}

/** Two repositories entries naming the same remote, modulo case, a trailing slash, or `.git`, are one repository. */
export function normalizedRepositoryUrlKey(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase()}`;
  } catch {
    return value;
  }
}

/**
 * `scope: "all"` searches every checkout of the workspace and attributes each result to its repository.
 * Its continuation cursor names the next repository to search; a search without that scope ignores it,
 * as it ignored the field before the scope existed.
 */
const searchScope = {
  scope: z.enum(['all']).optional()
    .describe('all searches every repository checkout and annotates each result with repositoryId and alias; result paths are relative to that checkout. Mutually exclusive with repositoryId.'),
  cursor: z.string().max(256).optional().describe('Continuation cursor from a scope "all" search; it names the next repository to search.')
};

function refineSearchScope(input: { repositoryId?: string | undefined; scope?: 'all' | undefined }, context: z.RefinementCtx): void {
  if (input.scope === 'all' && input.repositoryId !== undefined) {
    context.addIssue({ code: 'custom', path: ['scope'], message: 'scope "all" and repositoryId are mutually exclusive' });
  }
}

/**
 * Interactive creates take an optional key. Omitted, the backend generates one, so the call is still
 * recorded once; a retry without a key is a new operation. A caller-supplied key keeps strict replay
 * semantics. Creates whose duplicate is costly or irreversible keep the key required, and so do
 * agent spawns and messages: they spend model budget, so a retry after a lost response must not
 * start a second agent or deliver a message twice.
 */
export const GENERATED_IDEMPOTENCY_KEY_OPERATIONS = [
  'workspace_open', 'shell_open', 'sessions_open', 'tasks_run'
] as const satisfies readonly RunnerOperation[];

const GENERATED_KEY_OPERATIONS: ReadonlySet<string> = new Set(GENERATED_IDEMPOTENCY_KEY_OPERATIONS);

/** A fresh key for a create the caller sent without one; it matches IdempotencyKeySchema. */
export function generateIdempotencyKey(): string {
  return `gen.${globalThis.crypto.randomUUID()}`;
}

/**
 * Gives an interactive create a generated key when the caller omitted it, so every later step
 * records the call exactly as a keyed one. Every backend that serves these tools applies it after
 * validation. A caller-supplied key is kept unchanged; other operations are returned as validated.
 */
export function withGeneratedIdempotencyKey(operation: string, validated: Record<string, unknown>): Record<string, unknown> {
  if (!GENERATED_KEY_OPERATIONS.has(operation) || typeof validated.idempotencyKey === 'string') return validated;
  return { ...validated, idempotencyKey: generateIdempotencyKey() };
}

const optionalCreateKey = IdempotencyKeySchema.optional()
  .describe('Optional. Pass the same key to make a retry return the original result; omitted, the server generates one and a retry without a key is a new operation.');

const schemas = {
  workspace_open: z.object({
    projectId: ProjectIdSchema.optional()
      .describe('Open the workspace from a Project\'s owner-set defaults: its repositories, pinned environment, network profile, skill sets and toolkits. Fields passed alongside may only narrow those defaults (a subset of the repositories, read-only access, network-none, a subset of skill sets or toolkits); a widening field returns FORBIDDEN, and another principal\'s project returns NOT_FOUND.'),
    omitProjectEnvironment: z.literal(true).optional()
      .describe('With projectId, skip the environment the project pins, so no project secrets are injected.'),
    repositoryUrl: z.url().optional(), ref: gitArgument.optional(), idempotencyKey: optionalCreateKey,
    promoteFrom: WorkspacePromotionSchema.optional()
      .describe('Open a workspace for a repository you have been reading with github_read `repository`, checked out at the exact commit you read. Pass the read\'s `repositoryContext.githubRepositoryId` and a full commit SHA (`repository_info` `headSha` or a read\'s `commitSha`); `ref` optionally names the branch to keep checked out at that commit. The runner re-checks the grant and the repository identity before any record or clone exists: a renamed or transferred name fails with CONFLICT `REPOSITORY_MOVED:`, and a name that now resolves to another repository id with CONFLICT `REPOSITORY_ID_CHANGED:`. A promoted workspace receives no secrets, global ones included, unless confirmEnvironmentInjection is true. Mutually exclusive with repositoryUrl, repositories, and projectId.'),
    repositories: z.array(WorkspaceRepositoryInputSchema).min(1).max(MAX_WORKSPACE_REPOSITORIES_LIMIT).optional()
      .describe('Open a multi-repository workspace: one independent checkout per entry under `repos/<alias>/`. Mutually exclusive with repositoryUrl and ref.'),
    primaryRepositoryAlias: RepositoryAliasSchema.optional()
      .describe('Alias of the repository workspace-level defaults (status, guidance) report first; defaults to the first entry.'),
    fetchDepth: z.number().int().min(0).max(100_000).optional()
      .describe('Commits of history to clone; 0 clones full history. Omitted keeps the default single-commit clone.'),
    shallowSince: isoInstant.optional().describe('Clone history newer than this ISO date or datetime instead of a commit count.'),
    networkProfile: ExecutorNetworkProfileSchema.optional(),
    networkMode: z.unknown().optional().meta({
      deprecated: true,
      description: 'Retired and rejected: this field was replaced by networkProfile.'
    }),
    environmentId: EnvironmentIdSchema.optional(),
    confirmEnvironmentInjection: z.literal(true).optional(),
    toolkits: z.array(ToolkitSelectionSchema).max(8).default([]),
    kitLocks: z.array(KitLockSchema).max(2).optional()
      .describe('AgentKit skill locks (agentkit.skill-lock/v1) whose kit-owned skills the workspace installs at the locked kit versions, alongside toolkits. Requires ENABLE_KIT_LOCK_INSTALL on the instance. SkillX personal kit locks (skillx.personal-kit-lock/v1) are validated but refused until agentkit.best sign-in is available.'),
    skillSets: z.array(SkillSetSelectionSchema).max(16).default([]),
    skillOverrides: SkillOverrideMapSchema.default({}),
    allowToolkitWorkspaceChanges: z.literal(true).optional(),
    ttlSeconds: z.number().int().min(WORKSPACE_LIFECYCLE_BOUNDS.maxWallTtlSeconds.min).max(WORKSPACE_LIFECYCLE_BOUNDS.maxWallTtlSeconds.max).optional()
      .describe('Requested hard lifetime in seconds, counted from creation. The runner clamps it to the instance ceiling workspace_capabilities reports as workspaceLifetime.maxWorkspaceLifetimeSeconds; the result lifetime block reports the requested and granted values. Omitted keeps the instance default lifetime.'),
    idleTtlSeconds: z.number().int().min(WORKSPACE_LIFECYCLE_BOUNDS.idleTtlSeconds.min).max(WORKSPACE_LIFECYCLE_BOUNDS.idleTtlSeconds.max).optional()
      .describe('Requested idle timeout in seconds, clamped to the granted lifetime. Omitted keeps the instance default idle timeout.')
  }).superRefine((input, context) => {
    if (input.promoteFrom !== undefined) {
      for (const field of ['repositoryUrl', 'repositories', 'projectId'] as const) {
        if (input[field] !== undefined) context.addIssue({ code: 'custom', path: [field], message: `promoteFrom names the repository; do not combine it with ${field}` });
      }
    } else if (input.projectId === undefined && (input.repositoryUrl === undefined) === (input.repositories === undefined)) {
      context.addIssue({ code: 'custom', path: ['repositoryUrl'], message: 'provide either repositoryUrl or repositories, but not both' });
    }
    if (input.projectId !== undefined && input.repositoryUrl !== undefined && input.repositories !== undefined) {
      context.addIssue({ code: 'custom', path: ['repositories'], message: 'provide either repositoryUrl or repositories, but not both' });
    }
    if (input.omitProjectEnvironment !== undefined && input.projectId === undefined) {
      context.addIssue({ code: 'custom', path: ['omitProjectEnvironment'], message: 'omitProjectEnvironment requires projectId' });
    }
    if (input.omitProjectEnvironment !== undefined && input.environmentId !== undefined) {
      context.addIssue({ code: 'custom', path: ['omitProjectEnvironment'], message: 'choose either environmentId or omitProjectEnvironment, not both' });
    }
    if (input.repositories !== undefined) {
      if (input.ref !== undefined) {
        context.addIssue({ code: 'custom', path: ['ref'], message: 'set ref on each repositories entry instead of the top level' });
      }
      const aliases = new Set<string>();
      const urls = new Set<string>();
      input.repositories.forEach((entry, index) => {
        if (aliases.has(entry.alias)) context.addIssue({ code: 'custom', path: ['repositories', index, 'alias'], message: `duplicate repository alias: ${entry.alias}` });
        aliases.add(entry.alias);
        const url = normalizedRepositoryUrlKey(entry.url);
        if (urls.has(url)) context.addIssue({ code: 'custom', path: ['repositories', index, 'url'], message: 'duplicate repository URL' });
        urls.add(url);
      });
      if (input.primaryRepositoryAlias !== undefined && !aliases.has(input.primaryRepositoryAlias)) {
        context.addIssue({ code: 'custom', path: ['primaryRepositoryAlias'], message: 'primaryRepositoryAlias must name one of the repositories' });
      }
    } else if (input.primaryRepositoryAlias !== undefined) {
      context.addIssue({ code: 'custom', path: ['primaryRepositoryAlias'], message: 'primaryRepositoryAlias requires repositories' });
    }
    if (input.networkMode !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['networkMode'],
        message: "networkMode was replaced by networkProfile; choose 'network-none' or 'dependency-access'"
      });
    }
    if (input.fetchDepth !== undefined && input.shallowSince !== undefined) {
      context.addIssue({ code: 'custom', path: ['shallowSince'], message: 'choose either fetchDepth or shallowSince, not both' });
    }
    // A promoted open may confirm injection without an environment: that opts in to the global secrets alone.
    if (input.environmentId ? !input.confirmEnvironmentInjection : (input.confirmEnvironmentInjection && input.promoteFrom === undefined)) {
      context.addIssue({ code: 'custom', path: ['confirmEnvironmentInjection'], message: 'environment injection requires an explicit environment selection and confirmation' });
    }
    const hasWorkspaceScope = input.toolkits.some((t) => t.scope === 'workspace');
    if (hasWorkspaceScope && !input.allowToolkitWorkspaceChanges) {
      context.addIssue({ code: 'custom', path: ['allowToolkitWorkspaceChanges'], message: 'workspace-scope toolkits require allowToolkitWorkspaceChanges confirmation' });
    }
    const instanceIds = new Set<string>();
    for (const t of input.toolkits) {
      const key = toolkitSelectionIdentity(t);
      if (instanceIds.has(key)) {
        context.addIssue({ code: 'custom', path: ['toolkits'], message: `duplicate toolkit instance or id: ${key}` });
      }
      instanceIds.add(key);
    }
    const skillSetIds = new Set<string>();
    for (const set of input.skillSets) {
      if (skillSetIds.has(set.skillSetId)) {
        context.addIssue({ code: 'custom', path: ['skillSets'], message: `duplicate skill set: ${set.skillSetId}` });
      }
      skillSetIds.add(set.skillSetId);
    }
    const overrideNames = Object.keys(input.skillOverrides);
    if (overrideNames.length > 0 && input.skillSets.length === 0 && input.toolkits.length === 0 && input.projectId === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['skillOverrides'],
        message: 'skill overrides require at least one skill set or toolkit selection'
      });
    }
  }),
  workspace_list: z.object(pagination),
  workspace_status: z.object(workspace),
  workspace_capabilities: z.object({ ...workspace, ...repository }),
  workspace_close: z.object(workspace),
  workspace_lease_renew: z.object({ ...workspace, extensionSeconds: z.number().int().min(60).max(86_400).optional() }),
  workspace_recover: z.object({ ...workspace, ...repository, mode: z.enum(['resume', 'status', 'patch', 'export']).default('resume'), targetBranch: gitArgument.optional() }),
  workspace_context: z.object({
    ...workspace,
    ...repository,
    clientProfile: z.enum(['all', 'claude', 'codex', 'cursor', 'aider']).default('all'),
    include: z.array(z.enum(['instructions', 'languages', 'test_commands', 'skills'])).max(4).default(['instructions', 'languages', 'test_commands', 'skills']),
    contentMode: z.enum(['none', 'excerpt']).default('none'),
    cursor: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    maxBytes: z.number().int().min(4_096).max(131_072).default(32_768)
  }),
  workspace_set_active: z.object({ workspaceId: WorkspaceIdSchema }),
  workspace_repos_list: z.object(workspace),
  workspace_repo_status: z.object({ ...workspace, ...repository }),
  workspace_repo_add: z.object({ ...workspace, ...WorkspaceRepositoryInputSchema.shape, idempotencyKey: IdempotencyKeySchema }).strict(),
  workspace_repo_remove: z.object({
    ...workspace,
    repositoryId: RepositorySelectorSchema.describe('Repository to remove, by repo_ id or alias.'),
    idempotencyKey: IdempotencyKeySchema
  }).strict(),
  workspace_finalize: z.object({
    ...workspace,
    ...repository,
    paths: z.array(relativePath).max(500).optional(),
    all: z.boolean().default(true),
    commitMessage: z.string().min(1).max(10_000),
    branch: gitArgument.optional(),
    push: z.boolean().default(true),
    authorName: z.string().min(1).max(200).optional(),
    authorEmail: z.email().optional(),
    preflight: finalizePreflight.optional(),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    if (!input.all && (!input.paths || input.paths.length === 0)) {
      context.addIssue({ code: 'custom', path: ['paths'], message: 'paths are required when all is false' });
    }
    if (input.all && input.paths && input.paths.length > 0) {
      context.addIssue({ code: 'custom', path: ['paths'], message: 'paths must be empty when all is true' });
    }
  }),
  workspace_repos_finalize: z.object({
    ...workspace,
    idempotencyKey: IdempotencyKeySchema.describe('Required. A replay returns recorded steps and retries only the ones that did not succeed.'),
    repositories: z.array(ReposFinalizeStepInputSchema).min(1).max(MAX_WORKSPACE_REPOSITORIES_LIMIT)
      .describe('One step per repository, executed strictly in array order.'),
    authorName: z.string().min(1).max(200).optional(),
    authorEmail: z.email().optional(),
    preflight: finalizePreflight.optional(),
    continueOnFailure: z.boolean().default(false)
      .describe('Keep running later steps after a step fails. Without it the remaining steps are skipped.')
  }).strict().superRefine((input, context) => {
    const seen = new Set<string>();
    input.repositories.forEach((step, index) => {
      if (seen.has(step.repositoryId)) {
        context.addIssue({ code: 'custom', path: ['repositories', index, 'repositoryId'], message: `duplicate repository: ${step.repositoryId}` });
      }
      seen.add(step.repositoryId);
    });
  }),
  files_list: z.object({ ...workspace, ...repository, path: relativePath.default('.'), ...pagination }),
  files_read: z.object({ ...workspace, ...repository, path: relativePath, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(1_048_576).default(65_536), cursor: z.string().max(256).optional(), readAll: z.boolean().optional() }),
  files_write: z.object({ ...workspace, ...repository, path: relativePath, content: z.string().max(1_048_576), expectedSha256: z.string().length(64).optional() }),
  files_write_batch: z.object({
    ...workspace,
    ...repository,
    files: z.array(z.object({
      path: relativePath,
      content: z.string().max(1_048_576),
      expectedSha256: z.string().length(64).optional(),
      createOnly: z.boolean().optional()
        .describe('Refuse the whole batch with CONFLICT, writing nothing, when this path already exists, including when it appears while the batch is being written. Requires atomic and cannot be combined with expectedSha256.')
    })).min(1).max(100),
    createParents: z.boolean().default(true),
    atomic: z.boolean().default(true),
    idempotencyKey: IdempotencyKeySchema.optional()
  }).superRefine((input, context) => {
    input.files.forEach((file, index) => {
      if (file.createOnly !== true) return;
      if (file.expectedSha256 !== undefined) {
        context.addIssue({ code: 'custom', path: ['files', index, 'createOnly'], message: 'createOnly cannot be combined with expectedSha256' });
      }
      if (!input.atomic) {
        context.addIssue({ code: 'custom', path: ['files', index, 'createOnly'], message: 'createOnly requires atomic' });
      }
    });
  }),
  files_apply_patch: z.object({ ...workspace, ...repository, path: relativePath, oldText: z.string().max(262_144), newText: z.string().max(262_144), expectedSha256: z.string().length(64).optional() }),
  files_delete: z.object({ ...workspace, ...repository, path: entryPath, recursive: z.boolean().default(false), expectedSha256: z.string().length(64).optional() }),
  files_move: z.object({ ...workspace, ...repository, source: entryPath, destination: entryPath, overwrite: z.boolean().default(false) }),
  files_mkdir: z.object({ ...workspace, ...repository, path: entryPath, recursive: z.boolean().default(true) }),
  grep_search: z.object({ ...workspace, ...repository, ...searchScope, pattern: z.string().min(1).max(4_096), path: relativePath.default('.'), glob: z.string().max(512).optional(), maxResults: z.number().int().min(1).max(500).default(100) }).superRefine(refineSearchScope),
  symbols_search: z.object({ ...workspace, ...repository, ...searchScope, query: z.string().min(1).max(256), path: relativePath.default('.'), language: z.string().regex(/^[A-Za-z0-9_+#.-]{1,40}$/).optional(), maxResults: z.number().int().min(1).max(500).default(100) }).superRefine(refineSearchScope),
  symbols_references: z.object({ ...workspace, ...repository, ...searchScope, symbol: z.string().min(1).max(256).refine((value) => !value.includes('\0') && !value.includes('\n')), path: relativePath.default('.'), glob: z.string().max(512).optional(), maxResults: z.number().int().min(1).max(500).default(100) }).superRefine(refineSearchScope),
  exec_run: z.object({
    ...workspace,
    ...repository,
    command: shellCommand.optional().describe('Shell command run by bash -lc. Provide exactly one of command or argv.'),
    argv: ExecArgvSchema.optional().describe('Program and arguments run directly with no shell; each element is one literal argument. Provide exactly one of command or argv.'),
    env: ExecEnvSchema.optional().describe('Extra environment variables from a closed allowlist (NODE_ENV, CI, FORCE_COLOR, GOFLAGS, PYTEST_ADDOPTS, VITEST_*); at most 16, values up to 1,024 characters. Loader, interpreter, shell, Git and credential-like keys are always refused.'),
    cwd: relativePath.default('.'),
    timeoutMs: z.number().int().min(100).max(COMMAND_MAX_TIMEOUT_MS).default(60_000),
    maxOutputBytes: z.number().int().min(1_024).max(1_048_576).default(262_144),
    privileged: z.boolean().default(false),
    approvalGrantToken: z.string().min(1).max(128).optional(),
    async: z.boolean().default(false)
  }).superRefine(refineExecCommand),
  task_recipe: z.object({
    ...workspace,
    ...repository,
    action: z.enum(['list', 'run']),
    name: TaskRecipeNameSchema.optional().describe('The recipe to run: test, lint, typecheck or build. Required for run, refused for list.'),
    timeoutMs: z.number().int().min(100).max(COMMAND_MAX_TIMEOUT_MS).default(COMMAND_MAX_TIMEOUT_MS),
    maxOutputBytes: z.number().int().min(1_024).max(1_048_576).default(262_144)
  }).superRefine((value, context) => {
    if (value.action === 'run' && value.name === undefined) context.addIssue({ code: 'custom', path: ['name'], message: 'run needs the recipe name' });
    if (value.action === 'list' && value.name !== undefined) context.addIssue({ code: 'custom', path: ['name'], message: 'list takes no recipe name' });
  }),
  // `bash` deliberately has no `privileged` or `approvalGrantToken`: a strict object refuses them, so
  // privileged commands can only take the `exec_run` approval path.
  bash: z.object({
    ...workspace,
    ...repository,
    command: shellCommand,
    target: z.enum(['workspace', 'toolbox']).default('workspace')
      .describe('workspace runs in the workspace executor like exec_run; toolbox runs in a disposable no-network container with no checkout.'),
    cwd: relativePath.default('.').describe('Workspace-relative directory; workspace target only.'),
    timeoutMs: z.number().int().min(100).max(COMMAND_MAX_TIMEOUT_MS).default(60_000),
    maxOutputBytes: z.number().int().min(1_024).max(1_048_576).default(262_144),
    async: z.boolean().default(false).describe('Return an operation handle for operation_status, operation_wait, and operation_cancel instead of waiting.')
  }).strict().superRefine((input, context) => {
    if (input.target !== 'toolbox') return;
    if (input.workspaceId !== undefined) context.addIssue({ code: 'custom', path: ['workspaceId'], message: 'workspaceId is not allowed for the toolbox target' });
    if (input.repositoryId !== undefined) context.addIssue({ code: 'custom', path: ['repositoryId'], message: 'repositoryId is not allowed for the toolbox target' });
    if (input.cwd !== '.') context.addIssue({ code: 'custom', path: ['cwd'], message: 'cwd is only valid for the workspace target' });
  }),
  packages_plan: PackagesPlanInputSchema,
  packages_apply: PackagesApplyInputSchema,
  packages_list: PackagesListInputSchema,
  packages_status: PackagesStatusInputSchema,
  packages_rollback: PackagesRollbackInputSchema,
  packages_remove: PackagesRemoveInputSchema,
  model_provider_list: ModelProviderListToolInputSchema,
  model_catalog_search: ModelCatalogSearchInputSchema,
  model_connection_verify: ModelConnectionVerifyToolInputSchema,
  model_profile_list: ModelProfileListToolInputSchema,
  model_profile_validate: ModelProfileValidateToolInputSchema,
  model_profile_create: ModelProfileCreateToolInputSchema,
  model_profile_update: ModelProfileUpdateToolInputSchema,
  model_spend_summary: ModelSpendSummaryToolInputSchema,
  runtime_account_list: RuntimeAccountListToolInputSchema,
  agent_traces_list: AgentTracesListInputSchema,
  agent_trace_get: AgentTraceGetInputSchema,
  agent_trace_spans: AgentTraceSpansInputSchema,
  agent_trace_export: AgentTraceExportInputSchema,
  shell_open: z.object({ ...workspace, ...repository, cwd: relativePath.default('.'), idempotencyKey: optionalCreateKey }),
  shell_io: z.object({ ...workspace, shellId: ShellIdSchema, input: z.string().max(65_536).optional(), cursor: z.string().max(256).optional(), waitMs: z.number().int().min(0).max(5_000).default(100) }),
  shell_close: z.object({ ...workspace, shellId: ShellIdSchema }),
  sessions_list: z.object({ ...workspace, ...pagination }),
  sessions_open: z.object({ ...workspace, ...repository, name: sessionName, cwd: relativePath.default('.'), idempotencyKey: optionalCreateKey }),
  sessions_io: z.object({ ...workspace, sessionId: SessionIdSchema, input: z.string().max(65_536).optional(), cursor: z.string().max(256).optional(), waitMs: z.number().int().min(0).max(5_000).default(100) }),
  sessions_close: z.object({ ...workspace, sessionId: SessionIdSchema }),
  tasks_list: z.object({ ...workspace, ...pagination }),
  tasks_run: z.object({ ...workspace, ...repository, command: z.string().min(1).max(32_768), cwd: relativePath.default('.'), idempotencyKey: optionalCreateKey, timeoutMs: z.number().int().min(100).max(86_400_000).default(900_000), dependsOn: z.array(TaskIdSchema).max(32).default([]) }),
  tasks_status: z.object({ ...workspace, taskId: TaskIdSchema, cursor: z.string().max(256).optional() }),
  tasks_cancel: z.object({ ...workspace, taskId: TaskIdSchema }),
  tasks_graph: z.object(workspace),
  operation_status: z.object({ operationId: OperationIdSchema, cursor: z.string().max(256).optional() }),
  operation_cancel: z.object({ operationId: OperationIdSchema }),
  operation_wait: z.object({
    operationId: OperationIdSchema.optional(),
    approvalId: ApprovalItemIdSchema.optional(),
    agentId: AgentIdSchema.optional(),
    missionId: z.string().regex(/^msn_[A-Za-z0-9_-]{20,80}$/u).optional(),
    timeoutMs: z.number().int().min(100).max(300_000).default(60_000)
  }).superRefine((input, context) => {
    const targets = [input.operationId, input.approvalId, input.agentId, input.missionId].filter((value) => value !== undefined);
    if (targets.length !== 1) context.addIssue({ code: 'custom', path: ['operationId'], message: 'name exactly one of operationId, approvalId, agentId or missionId' });
  }),
  git_status: z.object({ ...workspace, ...repository }),
  git_diff: z.object({ ...workspace, ...repository, staged: z.boolean().default(false), path: relativePath.optional(), cursor: z.string().max(256).optional(), limit: z.number().int().min(1).max(500_000).default(65_536), readAll: z.boolean().optional() }),
  git_log: z.object({ ...workspace, ...repository, limit: z.number().int().min(1).max(500).default(20), cursor: z.string().max(256).optional(), readAll: z.boolean().optional() }),
  git_branch: z.object({ ...workspace, ...repository, action: z.enum(['list', 'create', 'delete']), name: gitArgument.optional(), startPoint: gitArgument.optional(), force: z.boolean().default(false) }).superRefine((input, context) => {
    if (input.action !== 'list' && !input.name) context.addIssue({ code: 'custom', path: ['name'], message: 'name is required for create and delete' });
  }),
  git_checkout: z.object({ ...workspace, ...repository, ref: gitArgument, create: z.boolean().default(false) }),
  git_add: z.object({ ...workspace, ...repository, all: z.boolean().default(false), paths: z.array(relativePath).max(200).default([]) }).superRefine((input, context) => {
    if (!input.all && input.paths.length === 0) context.addIssue({ code: 'custom', path: ['paths'], message: 'paths are required unless all is true' });
    if (input.all && input.paths.length > 0) context.addIssue({ code: 'custom', path: ['paths'], message: 'paths must be empty when all is true' });
  }),
  git_commit: z.object({ ...workspace, ...repository, message: z.string().min(1).max(10_000), authorName: z.string().min(1).max(200).optional(), authorEmail: z.email().optional(), all: z.boolean().default(false), expectedHeadOid: gitObjectId.optional(), idempotencyKey: z.string().min(1).max(256).optional() }),
  git_identity_status: z.object(workspace),
  git_identity_set: z.object({ ...workspace, name: z.string().min(1).max(200), email: z.email() }),
  git_fetch: z.object({
    ...workspace,
    ...repository,
    remote: z.literal('origin').default('origin'),
    refspec: gitFetchRef.optional(),
    depth: z.number().int().min(1).max(100_000).optional().describe('Deepen history to this many commits from each fetched tip.'),
    unshallow: z.boolean().optional().describe('Fetch the complete history of a shallow workspace.'),
    shallowSince: isoInstant.optional().describe('Deepen history back to this ISO date or datetime.')
  }).superRefine((input, context) => {
    const selected = [input.depth !== undefined, input.unshallow === true, input.shallowSince !== undefined].filter(Boolean).length;
    if (selected > 1) {
      context.addIssue({ code: 'custom', path: ['depth'], message: 'choose at most one of depth, unshallow, or shallowSince' });
    }
  }),
  git_pull: z.object({ ...workspace, ...repository, remote: z.literal('origin').default('origin'), branch: gitArgument.optional(), strategy: z.enum(['ff-only', 'merge', 'rebase']).default('ff-only') }),
  git_push: z.object({
    ...workspace,
    ...repository,
    remote: z.literal('origin').default('origin'),
    refspec: gitRefspec.optional(),
    forceWithLease: z.boolean().default(false),
    expectedRemoteOid: gitObjectId.optional(),
    expectedAbsent: z.boolean().default(false).describe('With forceWithLease, create the destination branch only if it does not exist yet.'),
    delete: z.boolean().default(false).describe('With forceWithLease and expectedRemoteOid, delete the refspec branch only if it still points at expectedRemoteOid.'),
    idempotencyKey: z.string().min(1).max(256).optional()
  }).superRefine((input, context) => {
    if (input.expectedRemoteOid && input.expectedAbsent) context.addIssue({ code: 'custom', path: ['expectedAbsent'], message: 'choose either expectedRemoteOid or expectedAbsent, not both' });
    if (input.forceWithLease && !input.expectedRemoteOid && !input.expectedAbsent) context.addIssue({ code: 'custom', path: ['expectedRemoteOid'], message: 'expectedRemoteOid or expectedAbsent is required with forceWithLease' });
    if (!input.forceWithLease && input.expectedRemoteOid) context.addIssue({ code: 'custom', path: ['expectedRemoteOid'], message: 'expectedRemoteOid is only valid with forceWithLease' });
    if (!input.forceWithLease && input.expectedAbsent) context.addIssue({ code: 'custom', path: ['expectedAbsent'], message: 'expectedAbsent is only valid with forceWithLease' });
    if (input.delete) {
      if (!input.forceWithLease || !input.expectedRemoteOid) context.addIssue({ code: 'custom', path: ['delete'], message: 'delete requires forceWithLease and expectedRemoteOid' });
      if (!input.refspec || input.refspec.includes(':') || input.refspec === 'HEAD') context.addIssue({ code: 'custom', path: ['refspec'], message: 'delete requires refspec to name only the branch to delete' });
    } else if (input.forceWithLease && input.refspec && !input.refspec.includes(':')) {
      context.addIssue({ code: 'custom', path: ['refspec'], message: 'an explicit destination branch is required with forceWithLease' });
    }
  }),
  git_merge: z.object({ ...workspace, ...repository, ref: gitArgument, fastForward: z.enum(['allow', 'only', 'never']).default('allow'), message: z.string().min(1).max(10_000).optional() }),
  git_rebase: z.object({ ...workspace, ...repository, action: z.enum(['start', 'continue', 'abort']), upstream: gitArgument.optional() }).superRefine((input, context) => {
    if (input.action === 'start' && !input.upstream) context.addIssue({ code: 'custom', path: ['upstream'], message: 'upstream is required when starting a rebase' });
    if (input.action !== 'start' && input.upstream) context.addIssue({ code: 'custom', path: ['upstream'], message: 'upstream is only valid when starting a rebase' });
  }),
  worktrees_list: z.object({ ...workspace, ...repository }),
  worktrees_create: z.object({ ...workspace, ...repository, name: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/), ref: gitArgument, createBranch: z.boolean().default(false) }),
  worktrees_remove: z.object({ ...workspace, ...repository, name: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/), force: z.boolean().default(false) }),
  skills_list: z.object({ ...workspace, ...repository, limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(256).optional(), includeShadowed: z.boolean().default(true) }),
  skills_read: z.object({ ...workspace, ...repository, name: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/), source: ProvenanceSourceSchema.optional(), expectedSha256: z.string().length(64).optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(262_144).default(65_536) }),
  skills_run: z.object({
    ...workspace,
    ...repository,
    name: z.string().regex(/^[A-Za-z0-9._:-]{1,120}$/),
    source: ProvenanceSourceSchema.optional(),
    script: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
    args: z.array(z.string().max(2_048)).max(50).default([]),
    timeoutMs: z.number().int().min(100).max(300_000).default(60_000),
    expectedSha256: z.string().length(64).optional(),
    expectedContentSha256: z.string().length(64).optional(),
    // Skill execution runs in a disposable helper container, and that path is gated on an owner
    // privilege grant. The field stays optional so a caller without one receives an approval request
    // that names the grant, instead of a validation error that hides the grant it needs.
    approvalGrantToken: z.string().min(1).max(128).optional()
  }).superRefine((input, context) => {
    if (!input.expectedSha256 && !input.expectedContentSha256) {
      context.addIssue({ code: 'custom', path: ['expectedSha256'], message: 'expectedSha256 or expectedContentSha256 is required to prevent TOCTOU execution of modified scripts' });
    }
  }),
  // The prompt bound is measured in bytes, because the bound exists to limit what leaves the process.
  skill_suggest: SkillSuggestInputSchema,
  hooks_list: z.object({ ...workspace, ...repository, event: HookEventSchema.optional(), includeInactive: z.boolean().default(false).describe('Accepted for compatibility and currently ignored: every hook is always listed, each with an `active` flag that reports whether lifecycle events would run it.'), limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(256).optional() }),
  hooks_run: z.object({
    ...workspace,
    ...repository,
    name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
    event: HookEventSchema.optional(),
    expectedSha256: z.string().length(64).optional(),
    expectedManifestSha256: z.string().length(64).optional(),
    // No default: an omitted value lets the worker apply the manifest hook's own timeoutMs.
    timeoutMs: z.number().int().min(100).max(COMMAND_MAX_TIMEOUT_MS).optional()
  }).superRefine((input, context) => {
    if (!input.expectedSha256 && !input.expectedManifestSha256) {
      context.addIssue({ code: 'custom', path: ['expectedManifestSha256'], message: 'expectedManifestSha256 or expectedSha256 is required to prevent TOCTOU execution of modified hooks' });
    }
  }),
  hooks_activate: z.object({ ...workspace, ...repository, manifestSha256: z.string().length(64), events: z.array(HookEventSchema).min(1).max(10), retentionSeconds: z.number().int().min(60).max(2_592_000).optional() }),
  hooks_deactivate: z.object({ ...workspace, ...repository, events: z.array(HookEventSchema).max(10).optional() }),
  memories_list: z.object({ ...workspace, ...repository, scope: MemoryScopeSchema.optional(), tags: z.array(z.string().min(1).max(50)).max(16).optional(), limit: z.number().int().min(1).max(100).default(50), cursor: z.string().max(256).optional() }),
  memories_read: z.object({
    ...workspace,
    ...repository,
    scope: MemoryScopeSchema.optional(),
    name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/).optional(),
    memoryId: z.string().regex(/^mem_[A-Za-z0-9_-]{10,80}$/).optional()
  }).superRefine((input, context) => {
    if (!input.name && !input.memoryId) context.addIssue({ code: 'custom', message: 'name or memoryId is required' });
  }),
  memories_write: z.object({
    ...workspace,
    ...repository,
    scope: MemoryScopeSchema.default('workspace'),
    name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
    content: z.string().max(262_144),
    tags: z.array(z.string().min(1).max(50)).max(16).default([]),
    retentionSeconds: z.number().int().min(60).max(31_536_000).optional(),
    expectedGeneration: z.number().int().min(0).default(0),
    idempotencyKey: z.string().min(1).max(256).optional()
  }),
  memories_search: z.object({
    ...workspace,
    ...repository,
    query: z.string().min(1).max(512),
    scope: MemoryScopeSchema.optional(),
    tags: z.array(z.string().min(1).max(50)).max(16).optional(),
    tagMatch: z.enum(['all', 'any']).default('all'),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.string().max(256).optional()
  }),
  memories_delete: z.object({
    ...workspace,
    ...repository,
    memoryId: z.string().regex(/^mem_[A-Za-z0-9_-]{10,80}$/).optional(),
    name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/).optional(),
    scope: MemoryScopeSchema.optional(),
    expectedGeneration: z.number().int().positive().default(1)
  }).superRefine((input, context) => {
    if (!input.memoryId && !input.name) context.addIssue({ code: 'custom', message: 'memoryId or name is required' });
  }),
  knowledge_create: z.object({
    ...workspace,
    ...repository,
    kind: KnowledgeKindSchema.default('memory'),
    scope: KnowledgeScopeSchema.default('workspace'),
    projectId: ProjectIdSchema.optional(),
    title: z.string().min(1).max(120),
    content: z.string().max(262_144),
    journalType: JournalTypeSchema.optional(),
    occurredAt: z.number().int().positive().optional(),
    tags: z.array(KnowledgeTagSchema).max(16).default([]),
    retentionSeconds: z.number().int().min(60).max(31_536_000).optional(),
    expectedGeneration: z.number().int().min(0).default(0),
    idempotencyKey: z.string().min(1).max(256).optional()
  }).superRefine((input, ctx) => {
    if (input.scope === 'project' && !input.projectId) {
      ctx.addIssue({ code: 'custom', message: 'projectId is required for project-scoped knowledge' });
    }
    if (input.kind === 'journal' && !input.journalType) {
      ctx.addIssue({ code: 'custom', message: 'journalType is required for journal items' });
    }
  }),
  knowledge_read: z.object({
    ...workspace,
    id: KnowledgeItemIdSchema
  }),
  knowledge_update: z.object({
    ...workspace,
    id: KnowledgeItemIdSchema,
    title: z.string().min(1).max(120).optional(),
    content: z.string().max(262_144).optional(),
    journalType: JournalTypeSchema.optional(),
    occurredAt: z.number().int().positive().optional(),
    tags: z.array(KnowledgeTagSchema).max(16).optional(),
    retentionSeconds: z.number().int().min(60).max(31_536_000).optional(),
    expectedGeneration: z.number().int().positive()
  }),
  knowledge_delete: z.object({
    ...workspace,
    id: KnowledgeItemIdSchema,
    expectedGeneration: z.number().int().positive()
  }),
  knowledge_list: z.object({
    ...workspace,
    ...repository,
    kind: KnowledgeKindSchema.optional(),
    scope: KnowledgeScopeSchema.optional(),
    projectId: ProjectIdSchema.optional(),
    journalType: JournalTypeSchema.optional(),
    tags: z.array(KnowledgeTagSchema).max(16).optional(),
    tagMatch: z.enum(['all', 'any']).default('all'),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().max(256).optional()
  }),
  knowledge_search: z.object({
    ...workspace,
    ...repository,
    query: z.string().min(1).max(512),
    kinds: z.array(KnowledgeKindSchema).max(KNOWLEDGE_KINDS.length).optional(),
    scope: KnowledgeScopeSchema.optional(),
    projectId: ProjectIdSchema.optional(),
    journalType: JournalTypeSchema.optional(),
    tags: z.array(KnowledgeTagSchema).max(16).optional(),
    tagMatch: z.enum(['all', 'any']).default('all'),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.string().max(256).optional()
  }),
  knowledge_link: z.object({
    ...workspace,
    sourceId: KnowledgeItemIdSchema,
    targetId: KnowledgeItemIdSchema,
    relation: KnowledgeRelationSchema.default('relates-to'),
    expectedGeneration: z.number().int().min(0).default(0)
  }),
  knowledge_unlink: z.object({
    ...workspace,
    linkId: KnowledgeLinkIdSchema.optional(),
    sourceId: KnowledgeItemIdSchema.optional(),
    targetId: KnowledgeItemIdSchema.optional(),
    relation: KnowledgeRelationSchema.optional(),
    expectedGeneration: z.number().int().positive().optional()
  }).superRefine((input, ctx) => {
    if (!input.linkId && (!input.sourceId || !input.targetId)) {
      ctx.addIssue({ code: 'custom', message: 'linkId or (sourceId and targetId) is required' });
    }
  }),
  knowledge_graph: z.object({
    ...workspace,
    rootId: KnowledgeItemIdSchema.optional(),
    depth: z.number().int().min(1).max(3).default(1),
    maxNodes: z.number().int().min(1).max(200).default(50),
    kinds: z.array(KnowledgeKindSchema).max(KNOWLEDGE_KINDS.length).optional(),
    projectId: ProjectIdSchema.optional()
  }),
  deployments_list: z.object(workspace),
  deployments_run: z.object({ ...workspace, name: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/), timeoutMs: z.number().int().min(100).max(300_000).default(60_000) }),
  artifacts_snapshot: z.object({
    ...workspace,
    ...repository,
    path: relativePath,
    logicalName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'invalid artifact logical name'),
    retentionSeconds: z.number().int().min(60).max(2_592_000).optional()
  }),
  artifacts_list: z.object({
    cursor: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(100).default(50)
  }),
  artifacts_read: z.object({
    artifactId: z.string().regex(/^art_[A-Za-z0-9_-]{20,80}$/, 'invalid artifact identifier'),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(1_048_576).default(65_536)
  }),
  artifacts_restore: z.object({
    ...workspace,
    ...repository,
    artifactId: z.string().regex(/^art_[A-Za-z0-9_-]{20,80}$/, 'invalid artifact identifier'),
    path: relativePath,
    overwrite: z.boolean().default(false),
    expectedSha256: z.string().length(64).optional()
  }),
  artifacts_delete: z.object({
    artifactId: z.string().regex(/^art_[A-Za-z0-9_-]{20,80}$/, 'invalid artifact identifier'),
    expectedGeneration: z.number().int().positive().default(1)
  }),
  // SAFETY: `pipe` takes the output of the left schema as the input of the right one, and the union's
  // own input type is already narrowed by `githubActionInput`, which TypeScript cannot express here.
  github_action: githubActionInput.pipe(githubActionUnion as unknown as z.ZodType<unknown, z.output<typeof githubActionInput>>),
  github_read: githubReadInput.pipe(githubReadUnion as unknown as z.ZodType<unknown, z.output<typeof githubReadInput>>),
  github_repository_create: GitHubRepositoryCreateInputSchema,
  github_repositories_list: GitHubRepositoriesListInputSchema,
  secrets_list: z.object({
    ...workspace,
    environmentId: EnvironmentIdSchema.optional(),
    query: z.string().max(200).optional(),
    ...pagination
  }),
  agent_spawn: z.object({
    ...workspace,
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    projectId: ProjectIdSchema.optional()
      .describe('Launch from a Project in one call: without workspaceId, a network-none workspace is opened from the project defaults first; with workspaceId, the workspace must belong to this project. The project preset, model profile, ship recipe and task recipes apply when the call omits them; a call may only narrow the preset and task recipes. Another principal\'s project returns NOT_FOUND.'),
    prompt: boundedUtf8Text(131_072),
    idempotencyKey: IdempotencyKeySchema,
    // Omitted means the owner's default model profile; a continuation runs on its predecessor's profile.
    profileId: profileId.optional()
      .describe('Model profile to run on. Omitted uses the default model profile the owner set on the Dashboard Models page, and fails with a configure remediation when none is set; a continuation inherits the profile of the agent it continues and refuses a different one.'),
    parentAgentId: AgentIdSchema.optional(),
    proxyOperations: uniqueProxyOperations,
    ttlSeconds: z.number().int().min(30).max(86_400).default(900),
    maxOutputBytes: z.number().int().min(1_024).max(10_485_760).default(262_144),
    maxInputTokens: z.number().int().min(1).max(2_000_000).default(200_000),
    maxOutputTokens: z.number().int().min(1).max(2_000_000).default(32_000),
    maxCostMicros: z.number().int().min(0).max(1_000_000_000).default(10_000_000),
    // Which repository guidance is placed before the task; omitted means `codex` (the AGENTS.md
    // family plus shared REVIEW.md/DESIGN.md). Left without a schema default so omitting it keeps
    // the idempotency payload of existing callers unchanged.
    repositoryContext: z.enum(['codex', 'claude', 'cursor', 'aider', 'all', 'none']).optional()
      .describe('Repository guidance profile placed before the task; omitted uses codex, none sends the task alone.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    repositoryId: RepositorySelectorSchema.optional()
      .describe('Repository of a multi-repository workspace whose guidance is placed before the task; omitted uses the primary repository. Guidance is never merged across repositories.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    continueFrom: AgentIdSchema.optional()
      .describe('A terminal agent of this workspace whose session the new agent continues; a pi-coding agent needs session persistence on the instance, a pi-durable agent needs the durable runtime enabled. The new agent gets a new id, container, lease, and budget.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    runtime: AgentRuntimeKindSchema.optional()
      .describe('Agent engine. Omitted means pi-coding, or the engine of the agent named by continueFrom; a continuation refuses a different engine. pi-durable, codex and claude-code are refused with NOT_SUPPORTED unless the instance enables them; codex and claude-code also need their pinned CLI in the agent image and a model profile on their API (codex the Responses API, claude-code the Anthropic Messages API, which the pi engines refuse), and are never continuable.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    accountConnectionId: AccountConnectionIdSchema.optional()
      .describe('Run a codex or claude-code agent on one of your own native subscription logins instead of an API key through the Model Gateway. Refused with FEATURE_DISABLED unless the instance owner enabled native login for that runtime; another principal\'s connection returns NOT_FOUND; a connection that is not signed in returns AUTHORIZATION_REQUIRED. The login is mounted only into this agent\'s own container, which reaches only that provider\'s hosts through an attested allowlist proxy (DEPENDENCY_EGRESS_UNAVAILABLE when it cannot be attested). The Model Gateway does not meter such a run. Where the owner enabled runtime account admission it may also name an API-key account whose stored credential is the one the selected model profile pays with, and every named account is admitted in order (owner or project grant, auth mode enabled, runtime and credential match, status and known quota); a refusal message starts with the account reason (AUTH_REQUIRED, REVOKED, QUOTA_EXHAUSTED, RATE_LIMITED, PROVIDER_UNAVAILABLE, REQUEST_INVALID), and revoking the account or its grant ends the agents admitted on it. Omitted keeps API-key mode.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    dependencyBootstrap: AgentDependencyBootstrapSchema.optional()
      .describe('Dependency preparation on a dependency-access workspace, whose agents run their tools in a separate network-disabled container: auto (default) installs package-lock.json with npm ci --ignore-scripts in a credential-free helper when the checkout has one, lockfile requires it, none installs nothing. A network-none workspace has no egress, so lockfile is refused there.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    preset: CapabilityPresetSchema.optional()
      .describe('Capability preset to run under, bound to the owner policy. It must be at or below the preset the Global or Project policy binds; it unlocks the policy-gated brokered tools, and every action is decided by the policy gate and recorded. Omitted runs an ordinary agent without brokered tools.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    ship: CodingShipActionSchema.optional()
      .describe('Publish the agent change once it finishes: the runner verifies it with verifyCommand, commits it, pushes a new agent/ branch and opens a pull request against baseBranch. Needs preset ship-pr or full-autonomy; every step is decided by the policy gate and recorded.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    mission: AgentMissionSpawnSchema.optional()
      .describe('Make this root agent a mission: one shared budget pool (cost, input and output tokens, wall time, concurrent children) every agent of its lineage reserves from, and an optional Definition of Done of owner-pinned project recipes that agent_verify checks. Root agents only; needs AGENT_AUTONOMY_ENABLED.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    isolation: AgentIsolationSchema.optional()
      .describe('worktree confines a mission child to its own linked worktree and branch, which agent_verify later merges in a fixed order; shared (the default) works in the parent checkout. A worktree child\'s own children share its worktree.'),
    // Optional, and without a default, so omitting it keeps the idempotency payload unchanged.
    recipes: z.array(TaskRecipeNameSchema).max(TaskRecipeNameSchema.options.length)
      .refine((values) => new Set(values).size === values.length, 'recipes must be unique')
      .optional()
      .describe('Project launches only: restricts which owner-approved task recipes of the workspace repository this preset agent may run without asking, to a subset of the recipes the project lists (an empty list admits none). It never approves a recipe: each one still needs the owner approval at the digest the project pinned. Omitted keeps every recipe the project lists for that repository; a repository the project lists none for keeps the owner approvals alone. A recipe the project does not list is FORBIDDEN; one whose owner approval no longer pins the project digest refuses the spawn.'),
    remediate: CodingRemediateActionSchema.optional()
      .describe('Update the pull request an earlier ship run (runId) of this workspace opened, to address its failed checks or requested changes: once the agent finishes, the runner re-runs that run\'s verify command, commits on top of the branch head it recorded and moves the run\'s own agent/ branch from that commit with a compare-and-swap push, never a force push. The branch, commit, verify command and pull request come from the runner\'s record, not from this call. Needs preset ship-pr or full-autonomy and the update_branch class; excludes ship; attempts per pull request are bounded.')
  }).strict(),
  agent_status: agentLookup,
  agent_result: agentLookup,
  agent_logs: z.object({
    ...workspace,
    agentId: AgentIdSchema,
    cursor: decimalCursor.default('0'),
    limitBytes: z.number().int().min(1_024).max(262_144).default(65_536)
  }).strict(),
  agent_events: z.object({
    ...workspace,
    agentId: AgentIdSchema,
    cursor: decimalCursor.default('0'),
    limit: z.number().int().min(1).max(200).default(50),
    limitBytes: z.number().int().min(1_024).max(262_144).default(65_536),
    types: z.array(AgentEventTypeSchema).min(1).max(AgentEventTypeSchema.options.length)
      .refine((values) => new Set(values).size === values.length, 'event types must be unique')
      .optional()
  }).strict(),
  agent_message: z.object({
    ...workspace,
    agentId: AgentIdSchema,
    idempotencyKey: IdempotencyKeySchema,
    mode: z.enum(['steer', 'followUp']),
    message: boundedUtf8Text(65_536)
  }).strict(),
  agent_cancel: z.object({ ...workspace, agentId: AgentIdSchema, reason: z.string().max(2_000).optional() }).strict(),
  agent_verify: z.object({
    ...workspace,
    agentId: AgentIdSchema.describe('The mission root agent to verify.'),
    idempotencyKey: IdempotencyKeySchema,
    remediate: z.boolean().default(false)
      .describe('On a recipe or path-check failure with budget left in the mission pool, spawn one remediation child (at most two per mission) fed the bounded failure evidence.')
  }).strict(),
  agent_list: z.object({
    ...workspace,
    parentAgentId: AgentIdSchema.optional(),
    status: AgentStatusSchema.optional(),
    cursor: positiveDecimalCursor.optional(),
    limit: z.number().int().min(1).max(100).default(50)
  }).strict()
};

export type ToolSpec = {
  name: RunnerOperation;
  title: string;
  description: string;
  inputSchema: z.ZodType;
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
};

const titles: Record<RunnerOperation, string> = {
  workspace_open: 'Open workspace', workspace_list: 'List workspaces', workspace_status: 'Workspace status', workspace_capabilities: 'Workspace capabilities', workspace_close: 'Close workspace',
  workspace_lease_renew: 'Renew workspace lease', workspace_recover: 'Recover workspace state', workspace_context: 'Workspace context', workspace_set_active: 'Set active workspace', workspace_repos_list: 'List workspace repositories', workspace_repo_status: 'Workspace repository status', workspace_repo_add: 'Add workspace repository', workspace_repo_remove: 'Remove workspace repository',
  workspace_finalize: 'Finalize workspace commit and push',
  workspace_repos_finalize: 'Finalize several workspace repositories in order',
  files_list: 'List files', files_read: 'Read file', files_write: 'Write file', files_write_batch: 'Write batch files', files_apply_patch: 'Apply text patch', files_delete: 'Delete file or directory', files_move: 'Move file or directory', files_mkdir: 'Create directory', grep_search: 'Search workspace',
  symbols_search: 'Find symbol definitions', symbols_references: 'Find lexical symbol references',
  exec_run: 'Run command', bash: 'Run bash command', task_recipe: 'Project recipe',
  packages_plan: 'Plan managed package change', packages_apply: 'Apply managed package plan', packages_list: 'List managed packages', packages_status: 'Managed package status', packages_rollback: 'Roll back managed package', packages_remove: 'Uninstall managed package',
  model_provider_list: 'List model providers', model_catalog_search: 'Search model catalog', model_connection_verify: 'Check model connection',
  model_profile_list: 'List agent model profiles', model_profile_validate: 'Dry-run agent model profile change', model_profile_create: 'Create agent model profile',
  model_profile_update: 'Update agent model profile', model_spend_summary: 'Read estimated model spend',
  runtime_account_list: 'List runtime accounts',
  agent_traces_list: 'List agent traces', agent_trace_get: 'Read agent trace', agent_trace_spans: 'List agent trace spans', agent_trace_export: 'Export agent trace',
  shell_open: 'Open shell', shell_io: 'Use shell', shell_close: 'Close shell', tasks_list: 'List tasks', tasks_run: 'Run task', tasks_status: 'Task status', tasks_cancel: 'Cancel task',
  sessions_list: 'List coding sessions', sessions_open: 'Open coding session', sessions_io: 'Use coding session', sessions_close: 'Close coding session',
  tasks_graph: 'Read task dependency graph',
  operation_status: 'Read operation status', operation_cancel: 'Cancel operation', operation_wait: 'Wait for operation',
  git_status: 'Git status', git_diff: 'Git diff', git_log: 'Git log', git_branch: 'Manage Git branches', git_checkout: 'Checkout Git ref', git_add: 'Stage Git changes', git_commit: 'Create Git commit', git_fetch: 'Fetch Git refs', git_pull: 'Pull Git changes', git_push: 'Push Git changes', git_merge: 'Merge Git ref', git_rebase: 'Manage Git rebase',
  git_identity_status: 'Read Git author identity', git_identity_set: 'Set Git author identity',
  worktrees_list: 'List worktrees', worktrees_create: 'Create worktree', worktrees_remove: 'Remove worktree',
  skills_list: 'List skills', skills_read: 'Read skill', skills_run: 'Run skill script', skill_suggest: 'Suggest a skill',
  hooks_list: 'List hooks', hooks_run: 'Run hook', hooks_activate: 'Activate lifecycle hooks', hooks_deactivate: 'Deactivate lifecycle hooks',
  memories_list: 'List memories', memories_read: 'Read memory', memories_write: 'Write memory', memories_search: 'Search memories', memories_delete: 'Delete memory note',
  knowledge_create: 'Create knowledge note or journal', knowledge_read: 'Read knowledge item', knowledge_update: 'Update knowledge item', knowledge_delete: 'Delete knowledge item', knowledge_list: 'List knowledge items', knowledge_search: 'Hybrid search knowledge items', knowledge_link: 'Link knowledge items', knowledge_unlink: 'Unlink knowledge items', knowledge_graph: 'Query knowledge neighborhood graph',
  deployments_list: 'List deployment targets', deployments_run: 'Run deployment target',
  artifacts_snapshot: 'Preserve workspace file snapshot', artifacts_list: 'List retained artifacts', artifacts_read: 'Read retained artifact chunk', artifacts_restore: 'Restore artifact to workspace', artifacts_delete: 'Delete retained artifact',
  github_action: 'Create and manage GitHub issues, pull requests, native PR reviews, review threads, reviewers, merges, commit statuses, and Actions workflow runs',
  github_read: 'Read GitHub pull requests and their diffs, reviews, review threads, issues, commits, comparisons, files and recursive trees at a revision, code search, repository metadata, releases, tags, refs, commit statuses, check runs, and Actions workflow runs',
  github_repository_create: 'Create a GitHub organization repository',
  github_repositories_list: 'List GitHub repositories you can open',
  secrets_list: 'List available secrets',
  agent_spawn: 'Spawn coding agent',
  agent_status: 'Read coding agent status',
  agent_result: 'Read coding agent result',
  agent_logs: 'Read coding agent logs',
  agent_events: 'Read coding agent events',
  agent_message: 'Message coding agent',
  agent_cancel: 'Cancel coding agent',
  agent_verify: 'Verify coding agent mission',
  agent_list: 'List coding agents'
};

const descriptions: Record<RunnerOperation, string> = {
  workspace_open: 'Clone an approved HTTPS repository and start an owner-bound, TTL-limited coding workspace. The result hardExpiresAt is a fixed deadline that no renewal or activity extends: the instance default lifetime, or the optional ttlSeconds clamped to the instance ceiling (workspace_capabilities.workspaceLifetime.maxWorkspaceLifetimeSeconds). The result lifetime block reports requestedSeconds, grantedSeconds, and capped, so a caller can stop before starting work the deadline cannot fit. With projectId the Project defaults supply the repositories, pinned environment, skill sets and toolkits, and the result project block lists what was applied and narrowed.',
  workspace_list: 'List owner-visible workspace records with bounded cursor pagination.',
  workspace_status: 'Read the lifecycle state and metadata for one workspace.',
  workspace_capabilities: 'Inspect workspace and repository authorization capabilities (including issue and pull request operations mapped to github_action) without modifying state or minting tokens. githubRepositoryCreate reports whether github_repository_create is available and for which organizations; called without a workspaceId when no workspace is active, it returns only the principal-level blocks (workspaceId: null). workspaceLifetime (defaultLifetimeSeconds, maxWorkspaceLifetimeSeconds, minLifetimeSeconds, defaultIdleTtlSeconds) reports the lifetime the next workspace_open can be granted, with or without a workspace.',
  workspace_close: 'Stop a workspace executor and permanently remove all workspace files, including unpushed commits.',
  workspace_lease_renew: 'Explicitly renew the workspace idle lease duration or reactivate a recoverable expired workspace. Renewal never passes hardExpiresAt; when the requested extension would pass it, the result sets leaseCapped: true with requestedExpiresAt and a leaseWarnings entry.',
  workspace_recover: 'Recover a recoverable expired workspace to active state, or inspect, patch, or export unpushed work. mode: resume reactivates it before its hard lease ends; status and patch only read and change nothing (patch returns the uncommitted and the committed-but-unpushed diffs); export is a publish: it commits every uncommitted change and pushes HEAD to targetBranch (default: the current branch) on the remote, then reports commitSha and pushResult. Use patch when you must not commit or push.',
  workspace_context: 'Read the active workspace ID, branch, lease time, Git identity, and repository overview.',
  workspace_set_active: 'Set the caller preferred active workspace when multiple workspaces exist.',
  workspace_repos_list: 'List the repositories of a workspace with their stable repo_ ids, aliases, checkout paths below the workspace root, requested refs, and access modes. A single-repository workspace reports its one checkout at the workspace root.',
  workspace_repo_status: 'Summarize each repository checkout of a workspace (its branch tracking line, whether it has uncommitted changes, and the short Git status) without modifying state; pass repositoryId to inspect one repository. A checkout whose status cannot be read reports an error instead.',
  workspace_repo_add: 'Clone one more repository into a multi-repository workspace at `repos/<alias>/`, with the same URL policy, brokered clone credentials, and per-workspace limit as workspace_open. The repository joins the registry only after its clone succeeds; a failed add removes only the new checkout. A single-repository workspace refuses. Replaying the idempotencyKey returns the first result.',
  workspace_repo_remove: 'Remove one repository from a multi-repository workspace: delete its registry entry, then its checkout directory. Refused while the checkout has uncommitted or untracked paths, stashes, linked worktrees, or commits on no remote, while a task, shell, session, terminal, or operation runs inside it, or while an agent runs in the workspace. The last repository cannot be removed; removing the primary makes the next repository primary. Replaying the idempotencyKey returns the first result.',
  workspace_finalize: 'Transactionally stage changes, run preflights, commit with default or explicit identity, and push to remote in one call.',
  workspace_repos_finalize: 'Commit, push, and optionally open a pull request in several repositories of one workspace, one step per repository in the declared order, each step running the same path as workspace_finalize and github_action pr_create. Not atomic: a failed step never rolls back earlier pushes; without continueOnFailure the remaining steps are skipped. The result status is succeeded, partial, or failed (ok is false unless every step succeeded) with atomic: false and a per-repository outcome. Replaying the idempotencyKey with the same input returns recorded successes and retries only failed, skipped, or unfinished steps without committing or pushing twice; a different input under the same key is a CONFLICT.',
  files_list: 'List one workspace directory with bounded cursor pagination.',
  files_read: 'Read a bounded byte range from a workspace file with its size, SHA-256, and continuation cursor.',
  files_write: 'Atomically create or replace a workspace file, optionally guarded by its current SHA-256.',
  files_write_batch: 'Atomically write multiple workspace files in one call, automatically creating missing parent directories. An entry marked createOnly refuses the whole batch when its path already exists.',
  files_apply_patch: 'Replace one unique exact text occurrence, optionally guarded by the file SHA-256.',
  files_delete: 'Delete one workspace file or directory, with explicit recursion and optional file hash guard.',
  files_move: 'Move or rename one workspace entry, optionally overwriting an existing file.',
  files_mkdir: 'Create one workspace directory, including missing parents by default.',
  grep_search: 'Search workspace text with a bounded regular expression and optional path and glob filter. scope "all" searches every repository checkout with attributed results and a cross-repository continuation cursor.',
  symbols_search: 'Find bounded indexed symbol definitions by case-insensitive substring. scope "all" searches every repository checkout with attributed results and a cross-repository continuation cursor.',
  symbols_references: 'Find bounded lexical whole-word occurrences of a symbol in workspace text. scope "all" searches every repository checkout with attributed results and a cross-repository continuation cursor.',
  exec_run: 'Run one bounded command in the workspace and return captured output. Pass command for a bash -lc shell string, or argv for a program and literal arguments run with no shell.',
  packages_plan: 'Resolve one managed toolbox package change into an immutable plan without installing anything and without running package code (uv accepts wheels only; npm lifecycle scripts stay off unless allowed). ecosystem "npm" or "uv" (uv tools get their own managed Python); "apt" is not supported and returns NOT_SUPPORTED because system packages need a reviewed executor image variant. scope "owner" (default) makes the tool available to all your new workspaces and the bash toolbox target; scope "workspace" needs workspaceId and overrides the owner binding there. "instance" scope does not exist. If resolution is still running after about 20 seconds, the result is { resolutionId, state: "RESOLVING" } instead: poll packages_status with that resolutionId (and waitMs) until it is READY with the plan or FAILED. The plan lists the exact version, source, integrity, dependency count, size, binaries, conflicts, affected workspaces, and planDigest. approval "required" means an operator approves the plan in the Dashboard first; "unavailable" means this instance cannot approve plans. Use for durable CLI tools; use npm install or uv in a workspace for project dependencies. Off unless the operator sets PACKAGES_ENABLED=true.',
  packages_apply: 'Build an approved plan (planId with the exact planDigest from packages_plan) into an immutable release in an isolated builder, verify its file tree, and launch-check every binary without network. Returns an applyId immediately; poll packages_status with applyId. Replaying the same plan returns the same apply. A release is installed only when the apply reaches SUCCEEDED. Existing workspaces keep their mounted releases until they are recreated; new workspaces and the bash toolbox target use the new release.',
  packages_list: 'List managed package bindings (what each scope uses now) and verified releases, with versions, digests, sizes, binaries, and whether a release was built for an older executor image (stale). Set includeHistory to see earlier releases you can roll back to.',
  packages_status: 'Read a managed package apply by applyId (state, error code, bounded output tail, release id) or a plan resolution by resolutionId (RESOLVING, READY with the plan, or FAILED with its error), optionally waiting up to waitMs for it to change. Without either, summarize in-flight applies, plans waiting for approval, missing releases, and workspaces that need recreation to pick up a change.',
  packages_rollback: 'Point a managed package binding back to an earlier verified release from its history. Needs bindingId, releaseId, and the binding generation you last read (expectedGeneration); a moved generation returns STALE_GENERATION. Needs no new approval. Workspaces pick up the change when recreated.',
  packages_remove: 'Uninstall a managed package from one scope: deletes the binding (bindingId from packages_list, with its current generation as expectedGeneration) and its rollback history, and collects releases no retained workspace still mounts. A moved generation returns STALE_GENERATION; a running apply returns CONFLICT. Needs no approval. New workspaces and the bash toolbox stop seeing the tool at once; existing workspaces keep it until recreated. Reinstalling needs a new plan.',
  task_recipe: 'List or run the project recipes (test, lint, typecheck, build) detected from the repository root: `npm run <name>` from package.json scripts, or `make <name>` from the Makefile. list returns each recipe with its state (approved, changed, suggested, missing), the detected argv and manifest digest, and the approval pin. run executes the detected argv with no shell, only when the owner approved that argv for the current manifest digest on the Dashboard (Settings, Agent policies); otherwise it returns OWNER_APPROVAL_REQUIRED with the recipe and runs nothing. A changed script needs approval again. This tool cannot approve.',
  bash: 'Run one bounded bash command. target "workspace" (default) uses the exec_run path in the workspace executor. target "toolbox" runs in a disposable no-network container with no workspace checkout, no secrets, and no workspaceId; it is available only when the operator enables packages. Both targets accept async: true for an operation handle. bash has no privileged mode: use exec_run with its approval flow for privileged commands.',
  model_provider_list: 'List the supported model providers (auth header modes, API modes and endpoints, catalog source) and your connected provider credentials as metadata (id, provider, status, key version, last check). Keys are never returned, and no tool creates, rotates, or reads one: the owner adds keys on the Dashboard. Optional provider narrows both lists.',
  model_catalog_search: 'Search the cached model catalog for one provider, optionally through your credential\'s models listing (credentialId). Prices are integer micro-USD per million tokens and are estimates; null means unknown, not free. A cold or stale cache may be filled from the provider, so the call can be slow. When saving a profile, use an entry\'s providerModelId as model and its pricing.provenance.sourceModelId as catalogPriceRef.sourceModelId to pin catalog-verified prices.',
  model_connection_verify: 'Check a saved profile (profileId) or a draft route on a stored credential (credentialId with model, apiMode, and customUpstreamUrl for a Custom credential) with bounded probes: authentication, model access, streaming inference, and an opt-in tool call. It spends a few tokens, shares the per-principal rate limit with the Dashboard, and is audited. A draft that names a model returns verificationRef; pass it to model_profile_validate and model_profile_create or model_profile_update with the same route to keep the result. Over MCP, a custom upstream URL must already be used by one of your profiles on that credential, else OWNER_APPROVAL_REQUIRED.',
  model_profile_list: 'List your agent model profiles with status, generation (pass it as expectedGeneration to model_profile_update), active revision, pinned prices, limits, last connection check, and a repricing review against the cached catalog. Optional profileId narrows the list to one profile.',
  model_profile_validate: 'Dry-run a profile create (action "create" with the model_profile_create fields) or update (action "update" with profileId, expectedGeneration, and the changed fields). It returns the revision a save would write, issues, a pricing review, whether verificationRef would attach, and escalations: changes that need owner approval on the Dashboard and that model_profile_create or model_profile_update would refuse with OWNER_APPROVAL_REQUIRED. It writes nothing.',
  model_profile_create: 'Create an agent model profile on one of your stored credentials. Profiles created over MCP start DISABLED: the owner activates them on the Dashboard before agent_spawn can use them. Needs an idempotencyKey; replaying the same key and input returns the first result with replayed true, and the same key with other input returns CONFLICT. A custom upstream URL that none of your profiles on that credential uses returns OWNER_APPROVAL_REQUIRED and creates nothing.',
  model_profile_update: 'Create a new revision of one of your profiles, guarded by expectedGeneration (a moved generation returns CONFLICT: re-read it with model_profile_list) and an idempotencyKey. Omitted fields keep their current values. Moving to another credentialId, raising a limit, lowering a price that is not catalog-verified, carrying override prices to another model or credential, widening proxy operations, or using an unbound custom upstream returns OWNER_APPROVAL_REQUIRED and changes nothing, whatever the profile status; the owner makes those changes on the Dashboard. Status is never changed here.',
  model_spend_summary: 'Read your estimated model spend for the current UTC day and month windows (settled, reserved by open runs, and unreconciled), and the owner-set spend policies that bound it. Read-only. Figures are gateway-side estimates from pinned profile prices, not provider invoices. Spend policies are changed only on the Dashboard. Optional period narrows windows and policies to "day" or "month".',
  runtime_account_list: 'List your runtime account connections for the managed coding CLIs: opaque connectionId (agent_spawn accepts an active native-subscription one as accountConnectionId, and, where the owner enabled runtime account admission, the API-key one whose credential the model profile pays with), provider, runtime kinds, auth mode, status (active, auth_required, revoked, disabled), grantRevision and last check, plus whether native sign-in is available per CLI on this instance, and each account\'s upstream health for you where the owner enabled runtime account admission (otherwise health.tracking is false and nothing is known, which never means healthy): standing (the account reason a new spawn would be refused with, QUOTA_UNKNOWN when admitted but no fresh quota window is known, or null), cooldownUntil, your own provider circuit (closed or open, failures, openUntil) and quota windows (scope, window, used and remaining or null when unknown, resetAt, source, freshness, exhausted). Read-only; no key or login is ever returned. Accounts are created, signed in, revoked and deleted by the owner on the Dashboard. Optional runtime narrows the list.',
  shell_open: 'Open an idempotent ephemeral interactive shell in the workspace.',
  shell_io: 'Send input to or poll bounded output from an open interactive shell.',
  shell_close: 'Terminate an interactive shell and release its in-memory state.',
  sessions_list: 'List named coding sessions in a workspace with bounded cursor pagination.',
  sessions_open: 'Open an idempotent named coding session in the workspace.',
  sessions_io: 'Send input to or poll bounded output from a named coding session.',
  sessions_close: 'Terminate a coding session and release its in-memory state.',
  tasks_list: 'List managed background task records with bounded cursor pagination.',
  tasks_run: 'Start an idempotent managed command task with optional task dependencies.',
  tasks_status: 'Read one managed task state and its next bounded output chunk.',
  tasks_cancel: 'Terminate a managed task process group without rolling back completed effects.',
  tasks_graph: 'Read the current managed-task dependency graph for a workspace.',
  operation_status: 'Query the execution state, progress, and terminal result of a long-running operation.',
  operation_cancel: 'Cancel an in-flight long-running operation.',
  operation_wait: 'Wait, up to timeoutMs, for one target to change: a long-running operation (operationId) to finish, an approval (approvalId) to be decided, or an agent (agentId) to settle or park for a human. Observes only; it never decides an approval.',
  git_status: 'Read branch, index, and working-tree status for the workspace repository.',
  git_diff: 'Read a bounded staged or unstaged Git diff with cursor pagination and readAll convenience.',
  git_log: 'Read bounded recent commit metadata from the workspace repository with cursor pagination.',
  git_branch: 'List, create, or delete a local Git branch with constrained ref arguments.',
  git_checkout: 'Check out an existing Git ref or create and check out a local branch.',
  git_add: 'Stage either explicit workspace paths or all tracked and untracked changes.',
  git_commit: 'Create an unsigned local Git commit with default or explicit author and message.',
  git_identity_status: 'Read the Git identity a workspace records on commits, merges, and rebases, and whether it comes from the workspace, the owner, or the default.',
  git_identity_set: 'Set the Git identity used by git_commit, git_merge, git_rebase, git_pull, and workspace_finalize; with workspaceId it overrides the owner default for that workspace only.',
  git_fetch: 'Fetch a constrained source ref from origin through the trusted repository broker.',
  git_pull: 'Integrate an origin branch using ff-only, merge, or rebase strategy.',
  git_push: 'Push a constrained branch refspec to origin, with an optional atomic lease: forceWithLease with expectedRemoteOid (compare-and-swap), expectedAbsent (create only if the branch does not exist), or delete with expectedRemoteOid (delete only if the branch still points at it).',
  git_merge: 'Merge a Git ref with an explicit fast-forward policy and optional message.',
  git_rebase: 'Start, continue, or abort a local Git rebase with constrained ref arguments.',
  worktrees_list: 'List managed Git worktrees and their current branch or HEAD state.',
  worktrees_create: 'Create a named managed worktree, optionally with a new local branch.',
  worktrees_remove: 'Remove one named managed worktree, optionally discarding dirty state.',
  skills_list: 'List repository-provided agent skills discovered in the workspace.',
  skills_read: 'Read bounded instructions for one repository-provided agent skill.',
  skills_run: 'Execute one reviewed script packaged by a repository-provided skill.',
  skill_suggest: 'Suggest at most one skill from the workspace roster for a prompt. When an integration key is configured, the redacted prompt is sent to the configured TypeSafe endpoint; the answer is a skill name, never model prose.',
  hooks_list: 'List repository-defined Cloud Harness automation hooks without running them.',
  hooks_run: 'Execute one named repository-defined hook as a bounded shell command.',
  hooks_activate: 'Explicitly activate reviewed lifecycle hooks for a workspace by exact manifest digest.',
  hooks_deactivate: 'Deactivate enrolled lifecycle hooks for a workspace.',
  memories_list: 'List Cloud Harness memory note names across owner, repository, and workspace scopes. Deprecated alias kept for compatibility: answers are unchanged, and each write is also copied into knowledge (kind memory), which agent launches read. Prefer knowledge_*.',
  memories_read: 'Read one bounded Cloud Harness memory note by name or ID. Deprecated alias kept for compatibility: answers are unchanged, and each write is also copied into knowledge (kind memory), which agent launches read. Prefer knowledge_*.',
  memories_write: 'Create or replace one scoped Cloud Harness memory note with optimistic concurrency. Deprecated alias kept for compatibility: answers are unchanged, and each write is also copied into knowledge (kind memory), which agent launches read. Prefer knowledge_*.',
  memories_search: 'Search scoped memory notes by literal text query and tag filters with bounded pagination. Deprecated alias kept for compatibility: answers are unchanged, and each write is also copied into knowledge (kind memory), which agent launches read. Prefer knowledge_*.',
  memories_delete: 'Delete one scoped memory note with generation guard. Deprecated alias kept for compatibility: answers are unchanged, and each write is also copied into knowledge (kind memory), which agent launches read. Prefer knowledge_*.',
  knowledge_create: 'Create one scoped knowledge item with CAS generation 0: kind memory (a fact), note, runbook (step-by-step procedure), or journal (chronological entry); scope owner, project, workspace, or repository (the workspace\'s primary or repositoryId checkout).',
  knowledge_read: 'Read one scoped knowledge item by stable ID with metadata, tags, and link relationships. A repository item of a repository this workspace has not checked out answers NOT_FOUND.',
  knowledge_update: 'Atomically update title, content, or metadata of one knowledge item with CAS expectedGeneration. A repository item of a repository this workspace has not checked out answers NOT_FOUND.',
  knowledge_delete: 'Soft-delete one knowledge item by ID with generation guard. A repository item of a repository this workspace has not checked out answers NOT_FOUND.',
  knowledge_list: 'List knowledge items across scopes with kind, project, journal-type, tag, and date filters; repository items come only from this workspace\'s repository.',
  knowledge_search: 'Perform hybrid search combining FTS5 lexical matching and semantic vector similarity with 0–100 relevance scoring; repository items come only from this workspace\'s repository.',
  knowledge_link: 'Create a typed relationship link between two knowledge items. A repository item of a repository this workspace has not checked out answers NOT_FOUND.',
  knowledge_unlink: 'Remove a relationship link between two knowledge items. A repository item of a repository this workspace has not checked out answers NOT_FOUND.',
  knowledge_graph: 'Traverse and query the bounded neighborhood knowledge graph for a root node; repository items come only from this workspace\'s checkouts.',
  deployments_list: 'List repository-defined deployment targets without running them.',
  deployments_run: 'Execute one named repository-defined deployment target with external-effect risk.',
  artifacts_snapshot: 'Preserve one workspace file as a principal-owned, TTL-retained artifact snapshot. With repositoryId the path resolves inside that checkout and the artifact records the repository as provenance.',
  artifacts_list: 'List principal-owned retained artifact snapshots with bounded pagination.',
  artifacts_read: 'Read a bounded base64 byte chunk from a principal-owned retained artifact with hash and EOF verification.',
  artifacts_restore: 'Restore an unexpired principal-owned artifact into an active workspace file with overwrite protection. With repositoryId the path resolves inside that checkout; without it the path is relative to the workspace root.',
  artifacts_delete: 'Delete a principal-owned retained artifact snapshot before its retention expiry.',
  github_action: 'Create GitHub issues (action: "issue_create"), list, view, comment on, update, and publish issues, manage labels, and list, view, create, update, comment on, review (native COMMENT/APPROVE/REQUEST_CHANGES reviews, inline file/line comments, review-thread reply/resolve/unresolve), assign reviewers, toggle draft/ready, merge, and auto-merge pull requests; create commit statuses on a SHA (commit_status_create: state, context, description, targetUrl); create and update check runs on a SHA (check_run_create: sha, name, status, conclusion, title, summary; check_run_update: checkRunId); dispatch a workflow on a ref with inputs (workflow_dispatch) and re-run only the failed jobs of a run (workflow_run_rerun_failed), in the repository bound to an owner-authorized workspace. Maps to advertised capabilities like operations.issueCreate, issueComment, pullRequestCreate, pullRequestReview, pullRequestMerge, commitStatusCreate, workflowDispatch, and workflowRunRerun; workspace_capabilities.githubActions is the authoritative action list. Supported actions: issue_create, issue_list, issue_view, issue_comment, issue_comment_update, issue_update, issue_publish, label_create, issue_labels_add, issue_labels_remove, pr_list, pr_view, pr_reviews, pr_review_threads, pr_create, pr_update, pr_comment, pr_review, pr_review_comment, pr_review_reply, pr_review_thread_resolve, pr_review_thread_unresolve, pr_reviewers_request, pr_reviewers_remove, pr_ready, pr_convert_to_draft, pr_merge, pr_auto_merge_enable, pr_auto_merge_disable, commit_status_create, check_run_create, check_run_update, workflow_dispatch, workflow_run_rerun_failed, commit_list, compare, release_list, tag_list, ref_get, commit_status_get, check_runs_list, workflow_runs_list, workflow_run_view. Writes that can duplicate a side effect accept an idempotencyKey. Prefer github_read for read-only actions: this tool is annotated destructive, so clients may ask for approval on every call. Atomic ref creation, compare-and-swap, and delete-if-match go through git_push leases, not this tool. Uses broker-managed GitHub App credentials via an ephemeral helper; GitHub tokens are never exposed to the workspace.',
  github_repository_create: 'Create a new repository owned by a GitHub organization, through the principal\'s GitHub App installation on that organization. Not bound to a workspace: it takes owner, name, visibility ("public" or "private", required), optional description, autoInit, gitignoreTemplate, licenseTemplate, and a required idempotencyKey. The installation must grant the Administration: write permission; write access to existing repositories does not count. Personal user accounts are not supported. Returns fullName, the immutable numeric repositoryId, htmlUrl, visibility, defaultBranch, created, and replayed. Replaying the same idempotencyKey with the same input returns the recorded result without calling GitHub again; the same key with different input fails with CONFLICT. An existing repository name fails with GITHUB_REPOSITORY_EXISTS, or with UNKNOWN_REMOTE_STATE when an earlier attempt with the same key did not record its outcome, and is never reported as success. Check workspace_capabilities.githubRepositoryCreate first: it lists the organizations where creation is available. Create a repository only when the user explicitly asked for one; the harness never deletes a repository it created.',
  github_read: 'Read-only GitHub access to an owner-authorized workspace\'s repository, or with repository ("owner/name") instead of a workspace to any github.com repository the principal may read, without an executor; results carry repositoryContext with the numeric githubRepositoryId, and a renamed or transferred name is refused (CONFLICT REPOSITORY_MOVED:). Supported actions: pr_list, pr_view, pr_diff (per-file patches with base and head SHAs; page with nextCursor until null; complete only when filesUnavailableUpstream is 0 on the last page; STALE_HEAD when the pull request moved), pr_reviews (reviews and the latest state per reviewer, including CHANGES_REQUESTED), pr_review_threads (threads with stable IDs), issue_list, issue_view, commit_list (filters sha, path, since, until), compare (base...head commits and changed files), file_read (one path at sha, a branch, tag, or commit, classified by Git mode at the resolved commitSha: text paged with nextCursor, directory entries, symlink target, or submodule commit; exists: false when absent; contentStatus binary or too_large), tree_list (entries under path, or the whole tree, at sha (default HEAD), recursively; capped by maxEntries and response size; truncation says which cut applied), repository_info (id, default branch, visibility, and headSha of sha or the default branch), code_search (query narrowed only by path:, language:, extension:, filename:; default branch only, so no match is no proof of absence; page with nextCursor; truncated when GitHub\'s results are incomplete or past 1,000), batch_read (items: up to 20 file_read/tree_list reads in one call and one container, all at the commit sha resolves to; each item ok or error; a cut file continues with file_read at commitSha), release_list, tag_list, ref_get (current OID of a full ref, or exists: false), commit_status_get (combined status and every context for a SHA or ref), check_runs_list (for a SHA or ref), workflow_runs_list (filtered Actions runs), and workflow_run_view (one run with jobs and conclusions). pr_diff, file_read, tree_list, repository_info, code_search, and batch_read exist only on github_read. Maps to operations.pullRequestList, pullRequestView, pullRequestDiff, pullRequestReviewList, issueList, issueView, commitList, compare, fileRead, treeList, repositoryInfo, codeSearch, batchRead, releaseList, tagList, refGet, commitStatusRead, checkRunList, and workflowRunRead. GitHub tokens never reach the workspace.',
  github_repositories_list: 'List the GitHub repositories this principal can open with workspace_open, across the personal account and organizations, read live from GitHub. Not bound to a workspace. Sources follow the runner\'s credential order: the GitHub App installations bound to this principal (via "installation"; each call re-verifies them with GitHub, which also refreshes their stored repository grants; a bound installation is verified up to 1,000 repositories, past which its stored grants are shown with a warning), then the installations of this App the connected GitHub user can reach (via "user"). In owner-bearer mode the operator-configured installation is read directly. While a GitHub user is connected, only repositories that user can access are listed and access is capped at the user\'s permission; if the user\'s access cannot be read, nothing is listed and a warning says why. A GitHub App reaches only accounts where it is installed: unreachableAccounts names the user\'s own account and public organization memberships (private memberships are invisible to the App) that no installation reachable by the user covers, with installUrl when known; their public repositories still clone. Each repository reports fullName, repositoryUrl (pass it to workspace_open), access ("write" is the permission git_push needs, not a guarantee; repositories the user listing reports archived are "read"), via, and when known private, archived, defaultBranch. Optional owner and query filter; cursor and limit page the sorted result; refresh bypasses the 60-second per-principal cache, which is also dropped whenever the GitHub connection or a binding changes. One call reads for at most about 45 seconds; failures on one account, that time budget, and the listing bound (10,000 repositories) become warnings and set incomplete: true. Returns NOT_SUPPORTED when no GitHub App is configured. No credential is issued or returned to the caller; internally the runner mints short-lived installation tokens to read GitHub and may renew the stored user token.',
  secrets_list: 'List available global and environment secret names and descriptions without revealing secret values. Reference credentials by name in commands.',
  agent_spawn: 'Spawn an owner-bound, budgeted Pi coding-agent subagent in an isolated container. With projectId (and no workspaceId) it opens a network-none workspace from the Project defaults and spawns in one call; project knowledge is placed before the task as untrusted, provenance-tagged context.',
  agent_status: 'Read the execution state, budgets, and terminal summary of one coding agent.',
  agent_result: 'Read the runner verdict on one coding agent: outcome (VERIFIED only from the runner-side agent_verify of a mission root, never on the model\'s word), effect-ledger evidence, usage, the mission pool and verification evidence, and the next action. Needs AGENT_AUTONOMY_ENABLED on the instance.',
  agent_logs: 'Read bounded streaming diagnostic and tool events from one coding agent.',
  agent_events: 'Read typed, principal-scoped canonical events from one coding agent using monotonic byte-offset cursors, optional event-type filtering, and retention-gap reporting. Needs AGENT_EVENTS_V2 on the instance.',
  agent_message: 'Send an idempotent steering or follow-up message to a running coding agent.',
  agent_cancel: 'Cancel an in-flight coding agent and cascade cancellation to all its child agents.',
  agent_verify: 'Run the runner-side verifier on a finished mission root: merge each worktree child branch into the checkout in a fixed order (a conflict is reported and reset, never overwritten), run the owner-pinned Definition of Done recipes, and check the changed paths. Only a PASSED verification makes agent_result report VERIFIED. Idempotent per idempotencyKey; needs AGENT_AUTONOMY_ENABLED.',
  agent_list: 'List coding agents in a workspace with bounded pagination.',
  agent_traces_list: 'List your durable coding-agent run traces, newest first, with KPI aggregates on the first page (state counts, tokens, cost, model-call p50/p95 latency and time to first token, per-profile cohorts). Filter by workspaceId, agentId, profileId, state, workflowId, and a since/until start-time window; page with the opaque cursor. Read-only. Traces outlive their workspace until retention removes them; a cursor whose position was removed fails with TRACE_EXPIRED. Returns FEATURE_DISABLED when the operator has not enabled agent traces.',
  agent_trace_get: 'Read one agent trace: state and finish reason, the immutable model profile revision, token and cost totals with their provenance, coverage, and the reconciliation of model-call spans against the agent usage ledger and the gateway settlement. Read-only; no prompts, model output, or tool arguments.',
  agent_trace_spans: 'Page through the spans of one agent trace in recording order (span sequence, not start time): the agent run, each model call (timings, time to first token, tokens, cost, error class), each tool call (operation, outcome, input digest, and a redacted input preview only when the operator enabled one), budget reservation, lease issue, settlement and limit spans, and the gateway settlement. Optional kind filter. Read-only.',
  agent_trace_export: 'Export one agent trace as a bounded pull-only document: json (the trace and all spans), csv (one row per span), or otlp-json (OpenTelemetry OTLP/JSON resource spans). Nothing is pushed to any collector. Read-only and redaction-safe.'
};

const readOnly = new Set<RunnerOperation>([
  'workspace_list', 'workspace_status', 'workspace_capabilities', 'workspace_context', 'workspace_repos_list', 'workspace_repo_status',
  'files_list', 'files_read', 'grep_search', 'symbols_search', 'symbols_references',
  'sessions_list', 'tasks_list', 'tasks_status', 'tasks_graph',
  'operation_status', 'operation_wait',
  'git_status', 'git_diff', 'git_log', 'git_identity_status',
  'worktrees_list', 'skills_list', 'skills_read', 'hooks_list', 'memories_list', 'memories_read', 'memories_search',
  'knowledge_read', 'knowledge_list', 'knowledge_search', 'knowledge_graph', 'deployments_list',
  'artifacts_list', 'artifacts_read', 'secrets_list', 'github_read', 'github_repositories_list',
  'packages_list', 'packages_status',
  'agent_status', 'agent_result', 'agent_logs', 'agent_events', 'agent_list',
  'model_provider_list', 'model_catalog_search', 'model_profile_list', 'model_profile_validate', 'model_spend_summary', 'runtime_account_list',
  'agent_traces_list', 'agent_trace_get', 'agent_trace_spans', 'agent_trace_export'
]);
const destructive = new Set<RunnerOperation>([
  'workspace_close', 'workspace_recover', 'workspace_finalize', 'workspace_repos_finalize', 'workspace_repo_remove',
  'files_write', 'files_write_batch', 'files_apply_patch', 'files_delete', 'files_move',
  'exec_run', 'bash', 'shell_io', 'shell_close', 'sessions_io', 'sessions_close',
  'tasks_run', 'tasks_cancel', 'operation_cancel', 'task_recipe',
  'git_branch', 'git_checkout', 'git_pull', 'git_push', 'git_merge', 'git_rebase', 'git_identity_set',
  'worktrees_remove', 'skills_run', 'hooks_run', 'hooks_activate', 'hooks_deactivate', 'memories_write', 'memories_delete',
  'knowledge_create', 'knowledge_update', 'knowledge_delete', 'knowledge_link', 'knowledge_unlink',
  'deployments_run', 'artifacts_restore', 'artifacts_delete', 'github_action', 'github_repository_create',
  'packages_rollback', 'packages_remove',
  'agent_spawn', 'agent_message', 'agent_cancel', 'agent_verify',
  'model_profile_update'
]);
const idempotent = new Set<RunnerOperation>([
  'workspace_open', 'workspace_list', 'workspace_status', 'workspace_capabilities', 'workspace_close', 'workspace_lease_renew', 'workspace_context', 'workspace_set_active', 'workspace_finalize', 'workspace_repos_finalize', 'workspace_repos_list', 'workspace_repo_status', 'workspace_repo_add', 'workspace_repo_remove',
  'files_list', 'files_read', 'files_write', 'files_write_batch', 'files_apply_patch', 'files_mkdir', 'grep_search', 'symbols_search', 'symbols_references',
  'shell_open', 'shell_close', 'sessions_list', 'sessions_open', 'sessions_close',
  'tasks_list', 'tasks_run', 'tasks_status', 'tasks_cancel', 'tasks_graph',
  'operation_status', 'operation_cancel', 'operation_wait',
  'git_status', 'git_diff', 'git_log', 'git_add', 'git_identity_status', 'git_identity_set',
  'worktrees_list', 'skills_list', 'skills_read', 'hooks_list', 'memories_list', 'memories_read', 'memories_search', 'memories_write',
  'knowledge_create', 'knowledge_read', 'knowledge_update', 'knowledge_delete', 'knowledge_list', 'knowledge_search', 'knowledge_link', 'knowledge_unlink', 'knowledge_graph',
  'deployments_list',
  'artifacts_list', 'artifacts_read', 'secrets_list', 'github_read', 'github_repositories_list',
  'packages_apply', 'packages_list', 'packages_status', 'packages_rollback',
  'agent_spawn', 'agent_status', 'agent_result', 'agent_logs', 'agent_events', 'agent_message', 'agent_cancel', 'agent_list', 'agent_verify',
  'model_provider_list', 'model_catalog_search', 'model_profile_list', 'model_profile_validate', 'model_profile_create', 'model_profile_update',
  'model_spend_summary', 'runtime_account_list',
  'agent_traces_list', 'agent_trace_get', 'agent_trace_spans', 'agent_trace_export'
]);
const openWorld = new Set<RunnerOperation>([
  'workspace_open', 'workspace_repo_add', 'workspace_finalize', 'workspace_repos_finalize', 'exec_run', 'bash', 'shell_io', 'sessions_io', 'tasks_run', 'task_recipe',
  'git_fetch', 'git_pull', 'git_push', 'skills_run', 'skill_suggest', 'hooks_run', 'deployments_run', 'github_action', 'github_read', 'github_repository_create', 'github_repositories_list',
  'packages_plan', 'packages_apply',
  'agent_spawn', 'agent_message', 'agent_verify',
  'model_catalog_search', 'model_connection_verify'
]);

export const TOOL_SPECS: ToolSpec[] = (Object.keys(schemas) as RunnerOperation[]).map((name) => ({
  name,
  title: titles[name],
  description: descriptions[name],
  inputSchema: schemas[name],
  readOnly: readOnly.has(name),
  destructive: destructive.has(name),
  idempotent: idempotent.has(name),
  openWorld: openWorld.has(name)
}));

export const TOOL_SCHEMA_BY_NAME = schemas;
