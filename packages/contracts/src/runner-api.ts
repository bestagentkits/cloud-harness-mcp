import { z } from 'zod';
import { AgentIdSchema, IdempotencyKeySchema, WorkspaceIdSchema, WorkspaceNetworkExposureSchema } from './identifiers.js';
import { ErrorCodeSchema, ToolResultSchema } from './mcp-results.js';
import { GitHubRepositoryCreateCapabilitySchema } from './github-repository-schemas.js';
import { AgentCheckpointSummarySchema } from './agent-checkpoints-api.js';
import { CapabilityPresetSchema } from './capability-presets.js';
import { MAX_PROJECT_RECIPES, TaskRecipeNameSchema, TaskRecipeRepositorySchema } from './task-recipes.js';
import { AgentMissionSummarySchema, AgentSupervisionSchema, AgentVerificationSchema, AgentWorktreeSchema } from './agent-missions-api.js';
import { FailureDiagnosisSchema } from './decision-plane.js';

/**
 * The API tells the runner how long it waits for one request (its `requestTimeoutMs`), so work that answers with
 * partial results, such as repository listing, can finish inside that wait. A request without it gets the
 * operation's own default.
 */
export const RUNNER_REQUEST_BUDGET_HEADER = 'x-cloud-harness-request-budget-ms';

export const RunnerOperationSchema = z.enum([
  'workspace_open', 'workspace_list', 'workspace_status', 'workspace_capabilities', 'workspace_close',
  'workspace_lease_renew', 'workspace_recover', 'workspace_context', 'workspace_set_active',
  'workspace_finalize', 'workspace_repos_finalize', 'workspace_repos_list', 'workspace_repo_status', 'workspace_repo_add', 'workspace_repo_remove',
  'files_list', 'files_read', 'files_write', 'files_write_batch', 'files_apply_patch', 'files_delete', 'files_move', 'files_mkdir', 'grep_search',
  'symbols_search', 'symbols_references',
  'exec_run', 'bash', 'shell_open', 'shell_io', 'shell_close', 'task_recipe',
  'sessions_list', 'sessions_open', 'sessions_io', 'sessions_close',
  'tasks_list', 'tasks_run', 'tasks_status', 'tasks_cancel', 'tasks_graph',
  'operation_status', 'operation_cancel', 'operation_wait',
  'git_status', 'git_diff', 'git_log', 'git_branch', 'git_checkout', 'git_add', 'git_commit', 'git_fetch', 'git_pull', 'git_push', 'git_merge', 'git_rebase',
  'git_identity_status', 'git_identity_set',
  'worktrees_list', 'worktrees_create', 'worktrees_remove',
  'skills_list', 'skills_read', 'skills_run', 'skill_suggest',
  'hooks_list', 'hooks_run', 'hooks_activate', 'hooks_deactivate',
  'memories_list', 'memories_read', 'memories_write', 'memories_search', 'memories_delete',
  'knowledge_create', 'knowledge_read', 'knowledge_update', 'knowledge_delete', 'knowledge_list', 'knowledge_search', 'knowledge_link', 'knowledge_unlink', 'knowledge_graph',
  'deployments_list', 'deployments_run',
  'artifacts_snapshot', 'artifacts_list', 'artifacts_read', 'artifacts_restore', 'artifacts_delete',
  'github_action', 'github_read', 'github_repository_create', 'github_repositories_list',
  'secrets_list',
  'packages_plan', 'packages_apply', 'packages_list', 'packages_status', 'packages_rollback', 'packages_remove',
  'agent_spawn', 'agent_status', 'agent_result', 'agent_logs', 'agent_events', 'agent_message', 'agent_cancel', 'agent_list', 'agent_verify',
  'model_provider_list', 'model_catalog_search', 'model_connection_verify',
  'model_profile_list', 'model_profile_validate', 'model_profile_create', 'model_profile_update',
  'model_spend_summary',
  'runtime_account_list',
  'agent_traces_list', 'agent_trace_get', 'agent_trace_spans', 'agent_trace_export'
]);

export const ExternalPrincipalSchema = z.object({
  // The refine is total: a malformed value is rejected rather than thrown, so a caller sees a validation
  // error and not a TypeError.
  issuer: z.url().refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'HTTPS issuer required'),
  subject: z.string().min(1).max(512),
  email: z.email().max(320).optional(),
  name: z.string().min(1).max(200).optional()
}).strict();

export const RunnerPrincipalSelectorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('owner'), ownerId: z.string().min(1).max(100) }).strict(),
  ExternalPrincipalSchema.extend({ kind: z.literal('external') }).strict()
]);

const runnerOperationFields = {
  operation: RunnerOperationSchema,
  input: z.record(z.string(), z.unknown())
};

export const RunnerRequestSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), ownerId: z.string().min(1).max(100), ...runnerOperationFields }).strict(),
  z.object({ version: z.literal(2), principal: RunnerPrincipalSelectorSchema, ...runnerOperationFields }).strict()
]);

export const RunnerResponseSchema = ToolResultSchema;

export type RunnerOperation = z.infer<typeof RunnerOperationSchema>;
export type ExternalPrincipal = z.infer<typeof ExternalPrincipalSchema>;
export type RunnerPrincipalSelector = z.infer<typeof RunnerPrincipalSelectorSchema>;
export type RunnerRequest = z.infer<typeof RunnerRequestSchema>;
export type RunnerResponse = z.infer<typeof RunnerResponseSchema>;

/** Durable state of one finalize or pull-request step of `workspace_repos_finalize`. */
export const ReposFinalizeStepStatusSchema = z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'SKIPPED']);
const ReposFinalizeStepErrorSchema = z.object({ code: ErrorCodeSchema, message: z.string().max(2_000), retryable: z.boolean() }).strict();
/**
 * The `data` of a `workspace_repos_finalize` result. The flow is never atomic: `status` is `succeeded` only
 * when every requested step succeeded, `failed` when no repository was finalized, and `partial` otherwise,
 * and earlier pushes stay in place when a later step fails.
 */
export const ReposFinalizeDataSchema = z.object({
  workspaceId: z.string(),
  status: z.enum(['succeeded', 'partial', 'failed']),
  atomic: z.literal(false),
  replayed: z.boolean(),
  continueOnFailure: z.boolean(),
  repositories: z.array(z.object({
    repositoryId: z.string(),
    alias: z.string(),
    status: ReposFinalizeStepStatusSchema,
    finalize: z.object({
      status: ReposFinalizeStepStatusSchema,
      commitSha: z.string().optional(),
      branch: z.string().optional(),
      pushed: z.boolean().optional(),
      alreadyFinalized: z.boolean().optional(),
      reason: z.string().max(2_000).optional(),
      error: ReposFinalizeStepErrorSchema.optional()
    }).strict(),
    pullRequest: z.object({
      status: ReposFinalizeStepStatusSchema,
      number: z.number().int().positive().optional(),
      url: z.string().optional(),
      base: z.string(),
      head: z.string().optional(),
      reconciled: z.boolean().optional(),
      reason: z.string().max(2_000).optional(),
      error: ReposFinalizeStepErrorSchema.optional()
    }).strict().optional()
  }).strict())
}).strict();
export type ReposFinalizeStepStatus = z.infer<typeof ReposFinalizeStepStatusSchema>;
export type ReposFinalizeData = z.infer<typeof ReposFinalizeDataSchema>;

export const RepositoryCapabilitiesSchema = z.object({
  read: z.boolean(),
  push: z.boolean(),
  issuesRead: z.boolean(),
  issuesWrite: z.boolean(),
  pullRequestsRead: z.boolean(),
  pullRequestsWrite: z.boolean()
}).strict();

/** A launchable Project as `workspace_capabilities` lists it: names and counts only, never secrets. */
export const ProjectCapabilitySummarySchema = z.object({
  projectId: z.string().regex(/^prj_[A-Za-z0-9_-]{20,80}$/),
  name: z.string(),
  hasDefaults: z.boolean(),
  repositoryCount: z.number().int().nonnegative(),
  environmentPinned: z.boolean(),
  preset: CapabilityPresetSchema.nullable(),
  profileId: z.string().nullable(),
  /** The approved task recipes the project offers its preset agents, by repository and name. */
  recipes: z.array(z.object({ repository: TaskRecipeRepositorySchema, name: TaskRecipeNameSchema }).strict()).max(MAX_PROJECT_RECIPES).optional()
}).strict();
export type ProjectCapabilitySummary = z.infer<typeof ProjectCapabilitySummarySchema>;

export const WorkspaceCapabilitiesSchema = z.object({
  shell: z.boolean(),
  tasks: z.boolean(),
  sessions: z.boolean(),
  deployments: z.boolean(),
  privileged: z.boolean().default(false),
  networkProfile: WorkspaceNetworkExposureSchema,
  defaultNetworkProfile: WorkspaceNetworkExposureSchema.describe('Profile applied when workspace_open omits networkProfile').optional()
}).passthrough();

export const RepositoryPermissionsSchema = z.object({
  contents: z.object({ read: z.boolean(), write: z.boolean() }).strict(),
  issues: z.object({ read: z.boolean(), write: z.boolean() }).strict(),
  pullRequests: z.object({ read: z.boolean(), write: z.boolean() }).strict()
}).strict();

export const RepositoryOperationsSchema = z.object({
  gitFetch: z.boolean(),
  gitPull: z.boolean(),
  gitPush: z.boolean(),
  issueList: z.boolean(),
  issueView: z.boolean(),
  issueCreate: z.boolean(),
  issueComment: z.boolean(),
  issueUpdate: z.boolean(),
  issuePublish: z.boolean(),
  labelCreate: z.boolean(),
  pullRequestList: z.boolean(),
  pullRequestView: z.boolean(),
  pullRequestCreate: z.boolean(),
  pullRequestUpdate: z.boolean().optional(),
  pullRequestComment: z.boolean().optional(),
  pullRequestReview: z.boolean().optional(),
  pullRequestReviewComment: z.boolean().optional(),
  pullRequestReviewThread: z.boolean().optional(),
  pullRequestReviewerManage: z.boolean().optional(),
  pullRequestReady: z.boolean().optional(),
  pullRequestMerge: z.boolean().optional(),
  pullRequestAutoMerge: z.boolean().optional(),
  commitList: z.boolean().optional(),
  compare: z.boolean().optional(),
  pullRequestDiff: z.boolean().optional(),
  fileRead: z.boolean().optional(),
  treeList: z.boolean().optional(),
  repositoryInfo: z.boolean().optional(),
  codeSearch: z.boolean().optional(),
  batchRead: z.boolean().optional(),
  releaseList: z.boolean().optional(),
  tagList: z.boolean().optional(),
  pullRequestReviewList: z.boolean().optional(),
  refGet: z.boolean().optional(),
  refCreateIfAbsent: z.boolean().optional(),
  refCompareAndSwap: z.boolean().optional(),
  refDeleteIfMatch: z.boolean().optional(),
  commitStatusRead: z.boolean().optional(),
  commitStatusCreate: z.boolean().optional(),
  checkRunList: z.boolean().optional(),
  workflowRunRead: z.boolean().optional(),
  workflowDispatch: z.boolean().optional(),
  workflowRunRerun: z.boolean().optional(),
  execRun: z.boolean(),
  privilegedExec: z.boolean(),
  deploymentsRun: z.boolean()
}).passthrough();

/**
 * The lifetime a workspace_open request can receive on this instance. `maxWorkspaceLifetimeSeconds` is
 * the ceiling a requested `ttlSeconds` is clamped to; it is never below the default lifetime.
 */
export const WorkspaceLifetimeCapabilitySchema = z.object({
  defaultLifetimeSeconds: z.number().int(),
  maxWorkspaceLifetimeSeconds: z.number().int(),
  minLifetimeSeconds: z.number().int(),
  defaultIdleTtlSeconds: z.number().int()
}).strict();
export type WorkspaceLifetimeCapability = z.infer<typeof WorkspaceLifetimeCapabilitySchema>;

export const WorkspaceCapabilityResultSchema = z.object({
  workspaceId: z.string(),
  repository: z.string().nullable(),
  repositoryUrl: z.string(),
  repositoryId: z.string().optional().describe('The repository of a multi-repository workspace these capabilities describe'),
  repositoryAlias: z.string().optional(),
  repositoryAccess: z.enum(['read-write', 'read-only']).optional()
    .describe('read-only clamps every brokered write capability of this repository to false'),
  capabilities: z.object({
    repository: RepositoryCapabilitiesSchema,
    workspace: WorkspaceCapabilitiesSchema
  }).passthrough(),
  permissions: RepositoryPermissionsSchema,
  operations: RepositoryOperationsSchema,
  repositoryAccessReason: z.string().max(300).optional()
    .describe('Present when the GitHub App installation cannot read this repository (for example it lacks the Contents permission); states the cause and remedy'),
  githubActions: z.object({
    readOnlyTool: z.literal('github_read'),
    readOnly: z.array(z.string()),
    gated: z.array(z.string()),
    repositoryReference: z.boolean().optional()
      .describe('True when github_read also accepts repository ("owner/name") to read any repository the principal is authorized for without a workspace')
  }).strict().optional().describe('Which GitHub actions are read-only (served by the read-only-annotated github_read, which clients may group or pre-allow) and which stay gated on github_action'),
  githubRepositoryCreate: GitHubRepositoryCreateCapabilitySchema.optional()
    .describe('Principal-level availability of github_repository_create; independent of the workspace repository'),
  workspaceLifetime: WorkspaceLifetimeCapabilitySchema.optional()
    .describe('Lifetime limits for the next workspace_open on this instance'),
  projects: z.array(ProjectCapabilitySummarySchema).max(50).optional()
    .describe('Active Projects this principal can launch with workspace_open({projectId}) or agent_spawn({projectId})')
}).passthrough();

/**
 * workspace_capabilities called without a workspaceId while the principal has no active workspace:
 * only principal-level capabilities exist, so the workspace fields are null.
 */
export const PrincipalCapabilityResultSchema = z.object({
  workspaceId: z.null(),
  repository: z.null(),
  githubRepositoryCreate: GitHubRepositoryCreateCapabilitySchema,
  workspaceLifetime: WorkspaceLifetimeCapabilitySchema.optional(),
  projects: z.array(ProjectCapabilitySummarySchema).max(50).optional()
}).strict();

export type RepositoryCapabilities = z.infer<typeof RepositoryCapabilitiesSchema>;
export type WorkspaceCapabilities = z.infer<typeof WorkspaceCapabilitiesSchema>;
export type RepositoryPermissions = z.infer<typeof RepositoryPermissionsSchema>;
export type RepositoryOperations = z.infer<typeof RepositoryOperationsSchema>;
export type WorkspaceCapabilityResult = z.infer<typeof WorkspaceCapabilityResultSchema>;
export type PrincipalCapabilityResult = z.infer<typeof PrincipalCapabilityResultSchema>;

export const ProvenanceSourceSchema = z.enum(['built-in', 'owner', 'workspace', 'repository']);
export const TrustClassSchema = z.enum(['trusted-control-plane', 'owner-controlled', 'untrusted-executor']);
export const MutabilitySchema = z.enum(['release', 'owner', 'workspace-process', 'repository-commit']);

export const ToolkitVerificationSchema = z.enum(['built-in', 'catalog-pinned', 'custom-unverified', 'registry-signed']);
export const ToolkitOriginSchema = z.object({
  kind: z.literal('toolkit'),
  instanceId: z.string().max(80),
  toolkitId: z.string().max(120),
  resolvedRevision: z.string().max(120).optional(),
  bundleSha256: z.string().length(64),
  adapterVersion: z.number().int().min(1),
  verification: ToolkitVerificationSchema
}).strict();

export const ProvenanceSchema = z.object({
  source: ProvenanceSourceSchema,
  trust: TrustClassSchema,
  mutableBy: MutabilitySchema,
  path: z.string().optional(),
  contentSha256: z.string().length(64),
  discoveredAt: z.string().datetime(),
  origin: ToolkitOriginSchema.optional()
}).strict();

export const ContextClientSchema = z.enum(['all', 'claude', 'codex', 'cursor', 'aider']);
export const ContextKindSchema = z.enum(['instruction', 'language-manifest', 'test-command', 'skill-summary']);

export const ContextManifestItemSchema = z.object({
  id: z.string().min(1).max(120),
  kind: ContextKindSchema,
  format: z.string().max(80),
  clients: z.array(ContextClientSchema),
  path: z.string().optional(),
  appliesTo: z.string().max(256).optional(),
  activeForClient: z.boolean().default(true),
  inactiveReason: z.string().max(300).optional(),
  contentSha256: z.string().length(64),
  byteCount: z.number().int().min(0),
  excerpt: z.string().max(8192).optional(),
  references: z.array(z.string().max(256)).optional(),
  provenance: ProvenanceSchema
}).strict();

export const ContextManifestSchema = z.object({
  contractVersion: z.literal(1).default(1),
  returnedBytes: z.number().int().min(0),
  scannedFiles: z.number().int().min(0),
  scannedSourceBytes: z.number().int().min(0),
  truncated: z.boolean().default(false),
  truncationReasons: z.array(z.string().max(100)).default([]),
  cursor: z.string().max(256).optional(),
  items: z.array(ContextManifestItemSchema),
  warnings: z.array(z.object({
    code: z.string().max(80),
    path: z.string().optional(),
    message: z.string().max(512)
  })).default([])
}).strict();

export const MemoryScopeSchema = z.enum(['owner', 'repository', 'workspace']);
export const HookEventSchema = z.enum(['on_workspace_open', 'post_checkout', 'pre_commit', 'post_commit', 'manual']);


export const ToolkitScopeSchema = z.enum(['owner', 'workspace']);
export const ToolkitStatusSchema = z.enum(['ready', 'failed']);
export const ToolkitActivationSchema = z.enum(['skills-only', 'toolkit-default']);
export const ToolkitCompatibilityLevelSchema = z.enum(['provisioned', 'discoverable', 'context-ready', 'auto-activated']);

export const ToolkitLockItemSchema = z.object({
  instanceId: z.string().max(80),
  id: z.string().max(120),
  requestedVersion: z.string().nullable().optional(),
  resolvedVersion: z.string().max(120),
  resolvedRevision: z.string().max(120),
  bundleSha256: z.string().length(64),
  adapterVersion: z.number().int().min(1),
  scope: ToolkitScopeSchema,
  status: ToolkitStatusSchema,
  cache: z.enum(['hit', 'miss']),
  activation: z.string().max(80),
  skillsCount: z.number().int().min(0),
  verification: ToolkitVerificationSchema,
  compatibility: ToolkitCompatibilityLevelSchema.optional(),
  warnings: z.array(z.string().max(256)).optional()
}).strict();

export const WorkspaceToolkitsLockSchema = z.object({
  requestFingerprint: z.string().length(64),
  items: z.array(ToolkitLockItemSchema),
  repositoryChanges: z.array(z.string().max(256)),
  executorNetworkMode: z.enum(['none', 'bridge']),
  provisioningNetworkUsed: z.boolean()
}).strict();
export type ProvenanceSource = z.infer<typeof ProvenanceSourceSchema>;
export type TrustClass = z.infer<typeof TrustClassSchema>;
export type Mutability = z.infer<typeof MutabilitySchema>;
export type Provenance = z.infer<typeof ProvenanceSchema>;
export type ContextClient = z.infer<typeof ContextClientSchema>;
export type ContextKind = z.infer<typeof ContextKindSchema>;
export type ContextManifestItem = z.infer<typeof ContextManifestItemSchema>;
export type ContextManifest = z.infer<typeof ContextManifestSchema>;
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export type HookEvent = z.infer<typeof HookEventSchema>;
export type ToolkitVerification = z.infer<typeof ToolkitVerificationSchema>;
export type ToolkitOrigin = z.infer<typeof ToolkitOriginSchema>;
export type ToolkitScope = z.infer<typeof ToolkitScopeSchema>;
export type ToolkitStatus = z.infer<typeof ToolkitStatusSchema>;
export type ToolkitActivation = z.infer<typeof ToolkitActivationSchema>;
export type ToolkitCompatibilityLevel = z.infer<typeof ToolkitCompatibilityLevelSchema>;
export type ToolkitLockItem = z.infer<typeof ToolkitLockItemSchema>;
export type WorkspaceToolkitsLock = z.infer<typeof WorkspaceToolkitsLockSchema>;
export const AgentProxyOperationSchema = z.enum([
  'files_list',
  'files_read',
  'files_write',
  'files_apply_patch',
  'files_delete',
  'files_move',
  'files_mkdir',
  'grep_search',
  'symbols_search',
  'symbols_references',
  'exec_run',
  'git_status',
  'git_diff',
  'files_write_batch',
  'git_log',
  'github_read',
  'mission_spawn',
  'mission_status'
]);

/**
 * How the runner treats a repeated agent proxy request (same lineage, request ID, and operation).
 * `read-safe` operations have no workspace effect and may run again; `conditional-write`
 * operations have a provable post-image; `destructive` operations can only be proven by absence.
 * The runner never re-issues a mutation on its own.
 */
export const AgentProxyReplayClassSchema = z.enum(['read-safe', 'conditional-write', 'destructive']);
export type AgentProxyReplayClass = z.infer<typeof AgentProxyReplayClassSchema>;
export const AGENT_PROXY_REPLAY_CLASS = {
  files_list: 'read-safe',
  files_read: 'read-safe',
  grep_search: 'read-safe',
  symbols_search: 'read-safe',
  symbols_references: 'read-safe',
  git_status: 'read-safe',
  git_diff: 'read-safe',
  git_log: 'read-safe',
  github_read: 'read-safe',
  mission_status: 'read-safe',
  files_write: 'conditional-write',
  files_apply_patch: 'conditional-write',
  files_mkdir: 'conditional-write',
  files_delete: 'destructive',
  files_move: 'destructive',
  // A command's effect cannot be observed afterwards, so a lost outcome always stays unknown.
  exec_run: 'destructive',
  // Several files land together; a lost outcome is not reconciled file by file, so it stays unknown.
  files_write_batch: 'destructive',
  // A spawned child cannot be observed from the workspace, so a lost outcome stays unknown; the spawn's
  // idempotency key still lets the agent's identical retry return the same child instead of a second one.
  mission_spawn: 'destructive'
} as const satisfies Record<z.infer<typeof AgentProxyOperationSchema>, AgentProxyReplayClass>;

/**
 * Error codes an agent's model can receive for a proxy request whose outcome cannot be returned:
 * a repeated request, or a mutation whose executor request failed after it was dispatched. They
 * appear only in agent tool results, never in MCP tool results.
 * - `EFFECT_UNKNOWN`: the mutation may or may not have been applied; the owner must inspect.
 * - `EFFECT_NOT_APPLIED`: the earlier mutation provably did not happen; a new tool call may retry it.
 * - `EFFECT_RECEIPT_UNAVAILABLE`: the mutation completed but its original result is no longer retained.
 */
export const AgentEffectErrorCodeSchema = z.enum(['EFFECT_UNKNOWN', 'EFFECT_NOT_APPLIED', 'EFFECT_RECEIPT_UNAVAILABLE']);
export type AgentEffectErrorCode = z.infer<typeof AgentEffectErrorCodeSchema>;

export const AgentStatusSchema = z.enum([
  'SPAWNING',
  'RUNNING',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
  'LIMIT_EXCEEDED',
  'INTERRUPTED',
  // Parked: a tool call waits on an owner approval; the runtime and its model lease are released and the
  // agent is continued by a new agent after an approve. Not terminal.
  'WAITING_FOR_HUMAN',
  // Terminal: the owner approved and a continuation (continuedBy) carries the work on.
  'CONTINUED'
]);

export const AgentMessageModeSchema = z.enum(['steer', 'followUp']);
/**
 * A lifecycle command's receipt. `RESERVED`: durably admitted. `SENT`: written to the agent channel, not
 * that the engine saw it. `ACKNOWLEDGED`: the engine accepted it into its own queue. `APPLIED`: the
 * engine reports the message reached the model, or the cancelled agent ended. `REJECTED`: refused, so it
 * never took effect. `UNKNOWN`: a restart, a lost transport or the run's end left the outcome unproven;
 * it is never resent. `APPLIED`, `REJECTED` and `UNKNOWN` are final.
 */
export const AgentMessageDeliveryStateSchema = z.enum(['RESERVED', 'SENT', 'ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'UNKNOWN']);

export const AgentBudgetSchema = z.object({
  ttlSeconds: z.number().int().min(30).max(86_400),
  maxOutputBytes: z.number().int().min(1_024).max(10_485_760),
  maxInputTokens: z.number().int().min(1).max(2_000_000),
  maxOutputTokens: z.number().int().min(1).max(2_000_000),
  maxCostMicros: z.number().int().min(0).max(1_000_000_000)
}).strict();

export const AgentUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costMicros: z.number().int().nonnegative(),
  outputBytes: z.number().int().nonnegative(),
  eventCount: z.number().int().nonnegative(),
  toolTimeMs: z.number().int().nonnegative(),
  wallTimeMs: z.number().int().nonnegative()
}).strict();

/**
 * What ended an agent, classified from its persisted terminal reason. A client branches on this
 * instead of parsing the reason text. `UNCLASSIFIED` is honest: a reason the runner did not write
 * itself and that names no structured refusal code cannot be classified at read time.
 */
export const AgentTerminalReasonCodeSchema = z.enum([
  'TTL_EXPIRED',
  'OUTPUT_BYTES_EXHAUSTED',
  'USAGE_RECORDS_EXHAUSTED',
  'SESSION_SIZE_EXCEEDED',
  'GATEWAY_BUDGET_REFUSED',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_TRANSIENT',
  'RUNTIME_EXITED',
  'RUNNER_STOPPING',
  'RUNNER_RESTART',
  // A parked agent's approval was denied, expired, or no longer matched the action when it resumed.
  'APPROVAL_DENIED',
  'APPROVAL_EXPIRED',
  'APPROVAL_STALE',
  // The runner ended a run that kept repeating the same failing tool call (the stuck-loop guard).
  'STUCK_LOOP',
  // The shared budget pool or wall-clock deadline of the agent's mission ended it.
  'MISSION_DEADLINE',
  'UNCLASSIFIED'
]);

const instant = z.iso.datetime({ offset: true });

/**
 * The gateway lease accounting the runner enforces for one agent, as the spend ledger holds it.
 * `usage` reports what the provider billed; this reports the reservation the runner admitted and
 * what the gateway's frozen settlement charged, which is the bound a refusal actually compares
 * against. The token dimensions are null until the settlement records them.
 */
export const AgentLeaseAccountingSchema = z.object({
  state: z.enum(['reserved', 'issuing', 'settled', 'unreconciled', 'released']),
  reservedMicros: z.number().int().nonnegative(),
  chargedMicros: z.number().int().nonnegative().nullable(),
  tokens: z.object({
    prompt: z.number().int().nonnegative().nullable(),
    cacheRead: z.number().int().nonnegative().nullable(),
    cacheWrite: z.number().int().nonnegative().nullable(),
    output: z.number().int().nonnegative().nullable(),
    reasoning: z.number().int().nonnegative().nullable()
  }).strict(),
  settledAt: instant.nullable()
}).strict();

/**
 * Cumulative estimated spend across an agent lineage (the root agent, its continuations, and its
 * delegated children) from the durable spend ledger. `lineageRootId` is this budget lineage, not a
 * run or a session (ADR 0017). Null when the ledger holds no row for the
 * agent's lease or after compaction. `limitMicros` and `remainingMicros` are null unless the
 * operator configured `AGENT_MAX_COST_MICROS_PER_LINEAGE`.
 */
export const AgentLineageSpendSchema = z.object({
  lineageRootId: AgentIdSchema,
  settledMicros: z.number().int().nonnegative(),
  reservedMicros: z.number().int().nonnegative(),
  unreconciledMicros: z.number().int().nonnegative(),
  committedMicros: z.number().int().nonnegative(),
  limitMicros: z.number().int().nonnegative().nullable(),
  remainingMicros: z.number().int().nonnegative().nullable()
}).strict();

/**
 * A persisted Pi session. `continuable` means a new agent may continue the conversation through
 * `agent_spawn.continueFrom`; it never means interrupted work was restored.
 */
export const AgentSessionStatusSchema = z.object({
  persisted: z.boolean(),
  continuable: z.boolean(),
  messages: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative()
}).strict();

/**
 * The agent engine. `pi-coding` is the default; `pi-durable` is an opt-in engine whose session
 * store lives in the runner, so a continuation resumes the work its predecessor left unfinished.
 * `codex` and `claude-code` run the official CLI noninteractively in the agent container (ADR 0015);
 * each is off until the instance enables it and its pinned CLI is installed in the agent image.
 */
export const AgentRuntimeKindSchema = z.enum(['pi-coding', 'pi-durable', 'codex', 'claude-code']);
export type AgentRuntimeKind = z.infer<typeof AgentRuntimeKindSchema>;

/**
 * How `agent_spawn` prepares dependencies on a `dependency-access` workspace before the agent starts in its
 * network-disabled tool sandbox: `auto` installs the npm lockfile when the checkout has one, `lockfile`
 * requires one, and `none` installs nothing.
 */
export const AgentDependencyBootstrapSchema = z.enum(['auto', 'lockfile', 'none']);
export type AgentDependencyBootstrap = z.infer<typeof AgentDependencyBootstrapSchema>;

/**
 * Whether a continuation would resume unfinished work. Always false for the pi-coding runtime; for
 * pi-durable it is true when the agent ended, other than by cancellation, with unfinished tasks in
 * its session store. Nothing resumes on its own: the owner continues the agent explicitly.
 */
export const AgentRunStatusSchema = z.object({
  resumable: z.boolean()
}).strict();

/**
 * Canonical, principal-scoped conversation identity (ADR 0017). One session is one `continueFrom`
 * chain: every agent of the chain reports the same `sessionId`, derived from the owner and the
 * chain's root agent, and stored with the agent at spawn. It is additive to `agentId`, which stays
 * the addressing key of every tool.
 */
export const AgentSessionIdSchema = z.string().regex(/^ses_[a-f0-9]{24}$/u);
export type AgentSessionId = z.infer<typeof AgentSessionIdSchema>;

/**
 * The four continuity claims of ADR 0017, kept apart so none is advertised as another:
 * `sessionPersisted` (the conversation log is stored), `sessionContinuable` (a new agent may
 * continue it through `continueFrom`; the spawn can still be refused, for example by a byte budget), `runResumable` (that continuation would resume unfinished
 * work) and `attemptRecoverable` (the interrupted attempt itself could be restored in place, which
 * no engine supports today, so it is always false).
 */
export const AgentContinuitySchema = z.object({
  sessionPersisted: z.boolean(),
  sessionContinuable: z.boolean(),
  runResumable: z.boolean(),
  attemptRecoverable: z.boolean()
}).strict();
export type AgentContinuity = z.infer<typeof AgentContinuitySchema>;

/**
 * The policy-governed run of an agent spawned with a capability preset: its state, the runner-owned
 * publish phase when it ships, and what it published. Present only for such an agent.
 */
export const AgentGovernedRunSchema = z.object({
  runId: z.string().regex(/^wfl_[a-f0-9]{32}$/u),
  preset: CapabilityPresetSchema,
  state: z.enum(['RUNNING', 'WAITING_FOR_HUMAN', 'COMPLETED', 'FAILED', 'CANCELLED']),
  phase: z.enum(['AGENT', 'VERIFY', 'COMMIT', 'PUSH', 'PR', 'MERGE', 'DONE', 'BLOCKED']),
  ships: z.boolean(),
  branch: z.string().max(255).nullable(),
  commitSha: z.string().max(64).nullable(),
  prNumber: z.number().int().positive().nullable(),
  prUrl: z.string().max(2_048).nullable(),
  /** Set once a `full-autonomy` run merged its pull request: the merge commit GitHub reported. */
  mergeCommitSha: z.string().max(64).nullable(),
  /**
   * Why a run failed, or the outcome code of a COMPLETED `full-autonomy` run that is not merged yet:
   * MERGE_QUEUED when its pull request entered the base branch's merge queue (mergeCommitSha stays null).
   */
  errorCode: z.string().max(100).nullable(),
  /**
   * Present only for a remediation run (`agent_spawn.remediate`): the ship run whose pull request it
   * updates, this run's update-push attempt number on that pull request, and the instance bound.
   */
  remediation: z.object({
    runId: z.string().regex(/^wfl_[a-f0-9]{32}$/u),
    attempt: z.number().int().positive(),
    maxAttempts: z.number().int().positive()
  }).strict().optional()
}).strict();

/**
 * What a managed CLI run ran on (ADR 0015 decision 7): the CLI version and adapter revision recorded
 * at spawn, the credential mode, and the opaque runtime account it ran on (its native login, or the
 * account admission admitted for an API-key run; null without one). No path or credential.
 */
export const AgentRunRecordViewSchema = z.object({
  runtime: z.enum(['codex', 'claude-code']),
  cliVersion: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,64})?$/u),
  adapterRevision: z.number().int().min(1).max(1_000_000),
  credentialMode: z.enum(['api-key', 'native-subscription']),
  // The account id pattern of `AccountConnectionIdSchema`, which imports this module.
  accountConnectionId: z.string().regex(/^acct_[A-Za-z0-9_-]{20,80}$/u).nullable()
}).strict();

/** The most recent lifecycle-command receipts an gent_status read returns, newest first. */
export const AGENT_STATUS_COMMAND_RECEIPTS_MAX = 20;

/**
 * A lifecycle-command receipt as gent_status reports it: a message the caller sent the agent, or
 * the cancel of one agent generation. Read-only; following a receipt never resends its command.
 */
export const AgentCommandReceiptSchema = z.object({
  kind: z.enum(['message', 'cancel']),
  /** The message's delivery mode; absent on a cancel. */
  mode: AgentMessageModeSchema.optional(),
  /** The caller's idempotency key of a message; absent on a cancel, which is keyed by generation. */
  idempotencyKey: IdempotencyKeySchema.optional(),
  generation: z.number().int().positive(),
  state: AgentMessageDeliveryStateSchema,
  createdAt: instant,
  updatedAt: instant,
  /** Why a receipt was rejected or left unknown, bounded and redacted; null when none was recorded. */
  reason: z.string().max(1_024).nullable()
}).strict();

export const AgentLiveStatusDataSchema = z.object({
  agentId: AgentIdSchema,
  workspaceId: WorkspaceIdSchema,
  parentAgentId: AgentIdSchema.nullable(),
  profileId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  proxyOperations: z.array(AgentProxyOperationSchema)
    .min(1)
    .max(AgentProxyOperationSchema.options.length)
    .refine((operations) => new Set(operations).size === operations.length, 'proxy operations must be unique'),
  status: AgentStatusSchema,
  generation: z.number().int().positive(),
  createdAt: instant,
  startedAt: instant.nullable(),
  terminalAt: instant.nullable(),
  expiresAt: instant,
  budget: AgentBudgetSchema,
  usage: AgentUsageSchema,
  // Null when the ledger holds no row for this agent's lease, which a compacted agent's tombstone
  // never does.
  lease: AgentLeaseAccountingSchema.nullable(),
  lineageSpend: AgentLineageSpendSchema.nullable(),
  terminalReason: z.string().max(2_000).nullable(),
  terminalReasonCode: AgentTerminalReasonCodeSchema.nullable(),
  outcomeUnknown: z.boolean(),
  // Optional only so a payload from a runner before ADR 0017 still parses; a current runner always sets both.
  // Null only for an agent with no stored session: one that, when state schema v21 first arrived, sat
  // in a workspace that was no longer active and had no session row left (its root was unknown, even
  // if it was its own), or one a v20 runner spawned after a rollback that the re-upgrade could not root.
  sessionId: AgentSessionIdSchema.nullable().optional(),
  continuity: AgentContinuitySchema.optional(),
  // Present only for agents spawned with session persistence on.
  session: AgentSessionStatusSchema.optional(),
  run: AgentRunStatusSchema.optional(),
  continuedFrom: AgentIdSchema.nullable().optional(),
  // Present only for an agent on a runtime other than the default pi-coding engine.
  runtime: AgentRuntimeKindSchema.optional(),
  // Present only for a managed CLI run, which records what it ran on at spawn.
  runRecord: AgentRunRecordViewSchema.optional(),
  // Present only for an agent spawned with a capability preset.
  governedRun: AgentGovernedRunSchema.optional(),
  // Present while the agent waits for an owner approval (status WAITING_FOR_HUMAN).
  pendingApprovalId: z.string().regex(/^apv_[a-f0-9]{32}$/u).nullable().optional(),
  // Present once an approved continuation took over (status CONTINUED).
  continuedBy: AgentIdSchema.nullable().optional(),
  // Present only for an agent of a mission lineage (agent_spawn.mission on its root).
  mission: AgentMissionSummarySchema.optional(),
  // Present only for a mission child spawned with isolation "worktree".
  worktree: AgentWorktreeSchema.optional(),
  // Present only while the stuck-loop guard is on and has seen a failing tool call.
  supervision: AgentSupervisionSchema.optional(),
  // Present only on an agent_status read: the caller's own recent message and cancel receipts for this agent.
  commandReceipts: z.array(AgentCommandReceiptSchema).max(AGENT_STATUS_COMMAND_RECEIPTS_MAX).optional()
}).strict();

export const AgentCompactedStatusDataSchema = z.object({
  agentId: AgentIdSchema,
  workspaceId: WorkspaceIdSchema,
  status: AgentStatusSchema,
  generation: z.number().int().positive(),
  compactedAt: instant,
  expiresAt: instant,
  // The session the agent belonged to, kept on its tombstone. Null for a tombstone written before
  // schema v21, whose continuation root was already gone; omitted by a runner before ADR 0017.
  sessionId: AgentSessionIdSchema.nullable().optional(),
  compacted: z.literal(true)
}).strict();

export const AgentStatusDataSchema = z.union([
  AgentLiveStatusDataSchema,
  AgentCompactedStatusDataSchema
]);

export const AgentSpawnDataSchema = z.object({
  agentId: AgentIdSchema,
  status: AgentStatusSchema,
  generation: z.number().int().positive(),
  replayed: z.boolean()
}).strict();

export const AgentLogEventSchema = z.object({
  cursor: z.string().regex(/^(?:0|[1-9]\d*)$/),
  nextCursor: z.string().regex(/^(?:0|[1-9]\d*)$/),
  timestamp: instant,
  type: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
  content: z.string().max(65_536)
}).strict();

export const AgentLogsDataSchema = z.object({
  agentId: AgentIdSchema,
  cursor: z.string().regex(/^(?:0|[1-9]\d*)$/),
  nextCursor: z.string().regex(/^(?:0|[1-9]\d*)$/),
  retainedBaseCursor: z.string().regex(/^(?:0|[1-9]\d*)$/),
  events: z.array(AgentLogEventSchema).max(1_000),
  truncated: z.boolean(),
  hasMore: z.boolean()
}).strict();

export const AgentMessageDataSchema = z.object({
  agentId: AgentIdSchema,
  idempotencyKey: IdempotencyKeySchema,
  state: AgentMessageDeliveryStateSchema,
  replayed: z.boolean()
}).strict();

export const AgentCancelDataSchema = z.object({
  agentId: AgentIdSchema,
  status: AgentStatusSchema,
  affectedAgentIds: z.array(AgentIdSchema).max(1_000),
  /** The cancel receipt of each affected agent that had a live run to cancel. */
  // Optional so a consumer built before receipts existed still accepts the result; the runner always sends it.
  receipts: z.array(z.object({ agentId: AgentIdSchema, state: AgentMessageDeliveryStateSchema }).strict()).max(1_000).optional()
}).strict();

export const AgentListDataSchema = z.object({
  agents: z.array(AgentLiveStatusDataSchema).max(100),
  nextCursor: z.string().regex(/^[1-9]\d*$/).nullable()
}).strict();

/**
 * The runner's verdict on a finished agent. `VERIFIED` comes only from the runner-side verifier
 * (`agent_verify`) of a mission root whose latest, still current verification PASSED: every member
 * reconciled, every owner-pinned Definition of Done recipe exited 0, and no path check failed. A
 * successful run without that is `UNVERIFIED`; it is never `VERIFIED` on the model's word. `BLOCKED`
 * is reserved for a mission waiting on an external decision and is not produced yet.
 */
export const AgentOutcomeSchema = z.enum(['VERIFIED', 'UNVERIFIED', 'PARTIAL', 'BLOCKED', 'FAILED', 'UNKNOWN_EFFECTS']);

/**
 * What the caller should do next with a finished, or still running, agent.
 * `VERIFY`: a mission root succeeded and its Definition of Done has not been verified (call agent_verify).
 * `REMEDIATE`: the latest verification failed and the mission pool still has budget (agent_verify with
 * remediate true, or spawn a fixing child).
 */
export const AgentNextActionSchema = z.enum(['WAIT', 'NONE', 'RECONCILE_EFFECTS', 'RAISE_BUDGET', 'CONTINUE', 'INSPECT_LOGS', 'VERIFY', 'REMEDIATE']);

/**
 * How many of the agent's workspace mutations ended in each effect-ledger state. Read-safe calls
 * (`files_read`, `files_list`, searches) are counted separately in `evidence.reads`.
 */
export const AgentEffectCountsSchema = z.object({
  intent: z.number().int().nonnegative(),
  dispatched: z.number().int().nonnegative(),
  applied: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative()
}).strict();

/**
 * The owner-reviewable "Save as Project Knowledge" card `agent_result` carries when a finished run
 * of a project-bound workspace produced a suggestion. Accepting it is a Dashboard action only.
 */
export const ProjectKnowledgeSuggestionCardSchema = z.object({
  suggestionId: z.string().regex(/^kns_[A-Za-z0-9_-]{20,80}$/),
  projectId: z.string().regex(/^prj_[A-Za-z0-9_-]{20,80}$/),
  status: z.enum(['pending', 'accepted', 'dismissed']),
  trigger: z.enum(['failure', 'recovered']),
  title: z.string().max(512),
  reviewPath: z.string().max(256)
}).strict();
export type ProjectKnowledgeSuggestionCard = z.infer<typeof ProjectKnowledgeSuggestionCardSchema>;

export const AgentResultDataSchema = z.object({
  agentId: AgentIdSchema,
  workspaceId: WorkspaceIdSchema,
  generation: z.number().int().positive(),
  status: AgentStatusSchema,
  // False while the agent is still running; outcome is then null. A compacted agent is ready with
  // a null outcome: its evidence is gone and no verdict is inferred from its status.
  ready: z.boolean(),
  outcome: AgentOutcomeSchema.nullable(),
  nextAction: AgentNextActionSchema,
  terminalReason: z.string().max(2_000).nullable(),
  terminalReasonCode: AgentTerminalReasonCodeSchema.nullable(),
  outcomeUnknown: z.boolean(),
  startedAt: instant.nullable(),
  terminalAt: instant.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  // Null once the agent is compacted: its usage and effect evidence are gone.
  budget: AgentBudgetSchema.nullable(),
  usage: AgentUsageSchema.nullable(),
  lease: AgentLeaseAccountingSchema.nullable(),
  lineageSpend: AgentLineageSpendSchema.nullable(),
  evidence: z.object({ effects: AgentEffectCountsSchema, reads: z.number().int().nonnegative() }).strict().nullable(),
  session: AgentSessionStatusSchema.optional(),
  run: AgentRunStatusSchema.optional(),
  continuedFrom: AgentIdSchema.nullable().optional(),
  runtime: AgentRuntimeKindSchema.optional(),
  // Present only when AGENT_MISSIONS_ENABLED is on; null when no active checkpoint exists or after compaction.
  latestCheckpoint: AgentCheckpointSummarySchema.nullable().optional(),
  // Present only for an agent of a mission lineage.
  mission: AgentMissionSummarySchema.optional(),
  // Present only on a mission root: its latest runner-side verification, or null before the first one.
  verification: AgentVerificationSchema.nullable().optional(),
  // Present only when this generation of a project-bound workspace produced a knowledge suggestion.
  knowledgeSuggestion: ProjectKnowledgeSuggestionCardSchema.optional(),
  // Present only for a run whose terminalReasonCode is UNCLASSIFIED, when the `failure-diagnosis`
  // Decision Plane purpose diagnosed it. Advisory: it never changes the code, outcome or nextAction.
  diagnosis: FailureDiagnosisSchema.optional(),
  compacted: z.literal(true).optional()
}).strict();

export type AgentProxyOperation = z.infer<typeof AgentProxyOperationSchema>;
export type AgentStatus = z.infer<typeof AgentStatusSchema>;
export type AgentMessageMode = z.infer<typeof AgentMessageModeSchema>;
export type AgentMessageDeliveryState = z.infer<typeof AgentMessageDeliveryStateSchema>;
export type AgentBudget = z.infer<typeof AgentBudgetSchema>;
export type AgentUsage = z.infer<typeof AgentUsageSchema>;
export type AgentLeaseAccounting = z.infer<typeof AgentLeaseAccountingSchema>;
export type AgentLineageSpend = z.infer<typeof AgentLineageSpendSchema>;
export type AgentTerminalReasonCode = z.infer<typeof AgentTerminalReasonCodeSchema>;
export type AgentStatusData = z.infer<typeof AgentStatusDataSchema>;
export type AgentGovernedRun = z.infer<typeof AgentGovernedRunSchema>;
export type AgentSessionStatus = z.infer<typeof AgentSessionStatusSchema>;
export type AgentSpawnData = z.infer<typeof AgentSpawnDataSchema>;
export type AgentLogsData = z.infer<typeof AgentLogsDataSchema>;
export type AgentMessageData = z.infer<typeof AgentMessageDataSchema>;
export type AgentCancelData = z.infer<typeof AgentCancelDataSchema>;
export type AgentListData = z.infer<typeof AgentListDataSchema>;
export type AgentOutcome = z.infer<typeof AgentOutcomeSchema>;
export type AgentNextAction = z.infer<typeof AgentNextActionSchema>;
export type AgentEffectCounts = z.infer<typeof AgentEffectCountsSchema>;
export type AgentResultData = z.infer<typeof AgentResultDataSchema>;
