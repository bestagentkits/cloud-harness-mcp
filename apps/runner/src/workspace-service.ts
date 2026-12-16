import { createHash, randomBytes } from 'node:crypto';
import { generateIdempotencyKey, withGeneratedIdempotencyKey } from './generated-idempotency-key.js';
import {
  assertRepositoryWritable,
  checkoutContainerPath,
  checkoutHostPath,
  checkoutJobPath,
  findRepository,
  legacyRepositoryEntry,
  publicRepositoryEntry,
  REPOSITORIES_DIRECTORY,
  repositoryIdempotencyKey,
  repositorySubpath,
  scopedRecordView,
  scopedWorkdirArgs,
  scopedWorkerArgs,
  unknownRepository
} from './workspace-repositories.js';
import { reposFinalizeResponse, resolveReposFinalizePlan, runReposFinalize, type ReposFinalizeInput } from './repos-finalize.js';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { chmod, chown, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import {
  AgentProxyOperationSchema,
  BROKERED_ONLY_PROXY_OPERATIONS,
  isMissionProxyOperation,
  type AgentLaunchOptions,
  type MissionProxyOperation,
  COMMAND_MAX_TIMEOUT_MS,
  DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER,
  DEFAULT_MAX_WORKSPACE_REPOSITORIES,
  DEFAULT_RECOVERABLE_GRACE_SECONDS,
  GITHUB_READ_ACTIONS,
  TREE_LIST_DEFAULT_MAX_ENTRIES,
  CODE_SEARCH_DEFAULT_LIMIT,
  WORKSPACE_LIFECYCLE_BOUNDS,
  WORKSPACE_LIFECYCLE_SETTING_NAMES,
  GITHUB_WRITE_ACTIONS,
  HarnessError,
  InternalRunnerRequestSchema,
  RunnerOperationSchema,
  RunnerResponseSchema,
  TASK_RECIPE_LIMITS,
  TaskRecipeNameSchema,
  type TaskRecipeName,
  TOOL_SCHEMA_BY_NAME,
  applyGuidanceActivity,
  normalizedRepositoryUrlKey,
  buildRepositoryGuidanceSnapshot,
  hasOperatorDashboard,
  isMultiPrincipal,
  repositoryGuidanceSummary,
  sanitizeAndAttributeProvenance,
  toolkitSelectionIdentity,
  type GitHubCredentialSource,
  type GitHubUserAuthorizationStatus,
  type GuidanceProfile,
  type RepositoryGuidanceSnapshot,
  type AgentDependencyBootstrap,
  type AgentProxyOperation,
  type ApprovalItem,
  type RunnerConfig,
  type InternalRunnerOperation,
  type RunnerOperation,
  type RunnerResponse,
  type WorkspaceCapabilityResult,
  type GitHubRepositoryCreateInput,
  type GitHubRepositoriesListInput,
  type PrincipalCapabilityResult,
  type WorkspaceLifetimeCapability,
  type ToolkitSelection,
  type WorkspaceLifecycleSettingName,
  type WorkspaceLifecycleSettingsUpdate,
  type WorkspaceLifecycleSettingsView,
  type ProjectLaunchSummary,
  type ProjectKnowledgeSuggestionCard,
  type ProjectCapabilitySummary,
  type ProjectDefaults,
  PROJECT_DEFAULTS_LIMITS,
  type KnowledgeKind,
  type KnowledgeMemoryMigrationInput,
  KNOWLEDGE_MEMORY_MIGRATION_LIMITS,
  type KnowledgeMemoryMigrationResult,
  type KnowledgeScope,
  TERMINAL_MAX_INPUT_BYTES,
  isAgentTraceOperation,
  parseGitHubRepositoryReference
} from '@cloud-harness/contracts';
import { inspectContainer, removeContainer, runDocker, terminateContainerProcessGroup, type CommandResult } from './docker-engine.js';
import { EXECUTOR_HARDENING_ARGS, EXECUTOR_RESOURCE_CEILINGS, TOOLBOX_STALE_AFTER_MS, managedPathEnvArgs, reapStaleToolboxContainers, runToolboxCommand, toolboxContainerName, withManagedBins, type ToolboxRunResult } from './toolbox-runner.js';
import { DEFAULT_NPM_REGISTRY, PackageBuilder } from './package-builder.js';
import { PACKAGE_OPERATIONS, PackageService, databaseWorkspaceDirectory, type PackageOperation } from './package-service.js';
import { PackageStore } from './package-store.js';
import { isRunnerPermissionDenied, readVerifiedWorkspaceFile } from './bounded-workspace-file-reader.js';
import { ExecutorFileReader, executorFileReadError } from './executor-file-reader.js';
import { mintPrincipalRepositoryScopedToken, mintPrincipalRepositoryToken, mintRepositoryToken, requiredGitHubPermissions, type GitHubPermissionScope } from './github-app-broker.js';
import {
  FILE_READ_MAX_BYTES,
  GITHUB_READ_DOWNLOAD_CAP_MARKER,
  GITHUB_READ_HELPER_OUTPUT_MAX_BYTES,
  GITHUB_READ_RESPONSE_MAX_BYTES,
  PULL_REQUEST_DIFF_PAGE_SIZES,
  decodeFileReadCursor,
  decodePullRequestDiffCursor,
  githubReadCursorScope,
  parseGitHubReadHelperOutput,
  pullRequestDiffPage,
  shapeFileReadPage,
  shapePullRequestDiffPage,
  shapeTreeListPage,
  parseTreeListHelperOutput,
  parseGitHubRepositoryIdentity,
  GITHUB_REPOSITORY_MOVED_LINE,
  GITHUB_REPOSITORY_ID_CHANGED_LINE,
  type GitHubRepositoryIdentity
} from './github-pull-request-diff-and-file-pages.js';
import { codeSearchWindow, decodeCodeSearchCursor, parseCodeSearchHelperOutput, shapeCodeSearchPage } from './github-code-search-page.js';
import { parseBatchReadHelperOutput, shapeBatchReadPage, type BatchReadItem } from './github-batch-read-page.js';
import type { GitHubBindingService } from './github-binding-service.js';
import { ArtifactStoreError, type ArtifactMetadata, type ArtifactStore } from './artifact-store.js';
import {
  CHECKPOINT_MAX_FILE_BYTES, CHECKPOINT_TIME_BUDGET_MS, DRAIN_CHECKPOINT_BUDGET_MS, DRAIN_CHECKPOINT_CONCURRENCY, WorkerCheckpointSchema,
  checkpointArtifact, checkpointNamePrefix, checkpointPatchBudget, checkpointPatchDigest, emergencyCheckpointDue, patchDigest, type CheckpointTrigger
} from './workspace-checkpoint.js';
import { CONTENTS_PERMISSION_MISSING_REASON, type GitHubInstallationRecord, type GitHubInstallationStore } from './github-installation-store.js';
import type { MetadataStore } from './metadata-store.js';
import { OperationManager, type TrackedOperation } from './operation-manager.js';
import { validateRepositoryUrl } from './repository-policy.js';
import { assertPinnedCheckout, resolveWorkspacePromotion } from './workspace-promotion.js';
import { cloneHistorySpec, fetchHistorySpec } from './git-history-spec.js';
import {
  ActiveWorkspaceLimitReachedError,
  COUNTED_WORKSPACE_STATUSES,
  RepositoryRegistryConflictError,
  RepositoryRegistryFenceError,
  SettingsRevisionConflictError,
  type WorkspaceLifecycleOverrides,
  type GitOperationStatus,
  type PrincipalSelector,
  type HookActivationRecord,
  type MemoryCopyOption,
  type StateStore,
  type WorkspaceRecord,
  type WorkspaceRepositoryRecord,
  type WorkspaceRepositoryScope
} from './state-store.js';
import { withHookActivationState } from './hook-activation-state.js';
import { validatedWorkspaceEnvironment } from './workspace-environment.js';
import { RepositoryCacheManager } from './repository-cache-manager.js';
import { ToolkitCacheManager } from './toolkit-cache-manager.js';
import { ToolkitService } from './toolkit-service.js';
import { assertKitLockSatisfied, planKitLockToolkits } from './kit-lock-planner.js';
import { assertSkillSetGenerations, resolveWorkspaceSkills, SkillSetGenerationError, type SkillCandidate } from './skill-resolver.js';
import { NetworkProfileManager } from './network-profile-manager.js';
import type { FirewallAttestationResult } from './host-firewall-attestor.js';
import { SecretSnapshotRedactor } from './output-redactor.js';
import type { MemoryMirrorCleaner, MemoryMirrorSource } from './knowledge-store.js';
import type { EncryptedSecret } from './secret-keyring.js';
import { opaqueId } from './metadata-records.js';
import { ProjectLaunchInputError, ProjectWideningError, resolveProjectAgentDefaults, resolveProjectWorkspaceOpen } from './project-launch.js';
import { classifyGitHubFailure } from './github-error-classifier.js';
import { GitHubRepositoryCreator } from './github-repository-creator.js';
import { GitHubRepositoryLister } from './github-repository-lister.js';
import type { GitHubUserAuthorizationService, GitHubUserLane } from './github-user-authorization-service.js';
import { readGitHubUserAuthorization, type GitHubUserAuthorizationRecord } from './github-user-authorization-store.js';
import {
  githubSamlRefusal, githubUserAuthorizationRequired, githubUserAuthorizationUnavailable, githubUserOwnerNotReachable,
  githubUserPermissionRefusal, isGitHubCredentialRejection, isGitHubSamlRefusal, redactCredentials
} from './github-user-lane.js';
import { AgentFailureDiagnoses, EXEC_GENERIC_EXIT, FailureIntelligence, classifyExecExit } from './decision-plane/failure-intelligence.js';
import { SupervisionAdvisor } from './decision-plane/supervision-advisor.js';
import { applyContextOrdering, selectContext } from './decision-plane/context-selector.js';
import type { DecisionPlane } from './decision-plane/decision-plane.js';
import { redactSecrets } from './typesafe-skill-suggester.js';
import {
  hasGitHubFallbackCredential,
  resolveGitHubFallbackCredential,
  resolveGitHubFallbackToken
} from './github-credential-fallback.js';
import { AgentManager, type AgentDependencyBootstrapReport, type AgentManagerDependencies } from './agent-manager.js';
import type { MissionGitPort, MissionRecipeRunner, MissionTarget } from './agent-mission-verifier.js';
import { AgentCheckpointStore } from './agent-checkpoints.js';
import { AgentStateRepository, type AgentRecord } from './agent-state-repository.js';
import { ModelSpendLedger } from './model-spend-ledger.js';
import { AgentTraceStore, executeAgentTraceOperation, traceIdFor } from './agent-trace-store.js';
import { AgentTraceRecorder, redactSecretPatterns, redactTraceText, type AgentActionTraceSink, type AgentApprovalTraceSink } from './agent-trace-recorder.js';
import { composeProjectKnowledgeBlock, truncateUtf8Bytes, type ProjectKnowledgeReport, type ProjectKnowledgeSnippet } from './project-knowledge.js';
import { githubRepositoryOf, type CodingActionBroker, type CodingRecipes, type CodingWorkspaceFacts } from './agent-governance/action-broker.js';
import {
  TASK_RECIPE_MANIFEST_FILES, UNREADABLE_MANIFEST, detectTaskRecipes, parseCommittedManifests, taskRecipeRepository, uncommittedManifests,
  type TaskRecipeManifests, type TaskRecipeStore
} from './agent-governance/task-recipes.js';
import { admitNpmLockfile, LockfileInstallExecutor, NPM_LOCKFILE, NPM_SHRINKWRAP, type InstallResult } from './agent-governance/install-executor.js';
import { AgentToolSandboxes, type AgentSandboxSpec } from './agent-tool-sandbox.js';
import { CODING_GIT_ARGS, CODING_GIT_ENV, CODING_GIT_SUBCOMMANDS, isCommitSha, parseTransferInspection, type PushVerifier } from './agent-governance/coding-git.js';
import { DURABLE_STORE_DIRECTORY, DurableCleanupError, DurableSessionStore, LEGACY_DURABLE_STORE_DIRECTORY } from './durable-session-store.js';
import { computeFullTreeDigest, computeFullTreeDigestAsync } from './adapters/mattpocock-adapter.js';

/** What credential resolution decided; see `resolveRepositoryCredential`. */
interface RepositoryCredentialDecision {
  credential?: RepositoryCredential;
  /** The user token lane found nothing that applies to the owner, so no credential is used and none is tried later. */
  ownerUnreachable?: boolean;
  /** The GitHub App mint failure that no other credential covered. */
  mintError?: unknown;
}

/** Where a repository Git credential came from; reported in clone failures, never the token itself. */
type RepositoryCredentialSource = Exclude<GitHubCredentialSource, 'none'>;

/** The owner approvals a parked agent waits for, as the agent manager reads and ends them. */
export type AgentParkApprovals = {
  approval(approvalId: string): { state: string; expiresAt: number } | undefined;
  expireApproval(approvalId: string, code: 'APPROVAL_STALE' | 'AGENT_CANCELLED'): void;
};

/** The principal-scoped approval feed `operation_wait({approvalId})` observes; it never decides. */
export type ApprovalWaitFeed = {
  get(principalId: string, approvalId: string): ApprovalItem | null;
};
const OPERATION_WAIT_POLL_MS = 250;

/** A retryable wait timeout that keeps the last observed state, so the caller can wait again. */
function waitTimeout(message: string, detail: string, startTime: number, timeoutMs: number, data: Record<string, unknown>): RunnerResponse {
  return {
    ok: false,
    message,
    data,
    error: { code: 'TIMEOUT', message: detail, retryable: true, retryAfterMs: 2000, deadline: new Date(startTime + timeoutMs).toISOString() },
    truncated: false
  };
}

interface RepositoryCredential {
  token: string;
  source: RepositoryCredentialSource;
  /** Set when a GitHub App mint failed and the fallback credential was used instead. */
  appMintError?: unknown;
  /** The stored generation of a `github-user` token, which a later rejection of it is attributed to. */
  userGeneration?: number;
}
/** The executor PATH before managed package `bin` directories are inserted ahead of `/usr/local/sbin`. */
const EXECUTOR_PATH = '/workspace/node_modules/.bin:/opt/user-tools/bin:/opt/user-tools/pnpm/bin:/opt/user-tools/pnpm:/opt/user-tools/bun/bin:/tmp/cloud-harness-home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const PACKAGE_OPERATION_SET: ReadonlySet<string> = new Set(PACKAGE_OPERATIONS);

function isPackageOperation(operation: RunnerOperation): operation is PackageOperation {
  return PACKAGE_OPERATION_SET.has(operation);
}

function packageMessage(operation: PackageOperation, data: unknown): string {
  const record = data as Record<string, unknown>;
  switch (operation) {
    case 'packages_plan':
      if (record.state === 'RESOLVING') return `Package resolution ${String(record.resolutionId)} is still running; poll packages_status with its resolutionId`;
      if (record.approval === 'not_required') return 'Package plan created; call packages_apply with its planId and planDigest';
      if (record.approval === 'required') return 'Package plan created; approve it on the Dashboard, then call packages_apply with its planId and planDigest';
      return 'Package plan created, but this instance has no Dashboard approver, so packages_apply is refused';
    case 'packages_apply':
      return `Package apply ${String(record.applyId)} is ${String(record.state)}; poll packages_status with its applyId`;
    case 'packages_list':
      return `${(record.bindings as unknown[]).length} package bindings`;
    case 'packages_status':
      if ('apply' in record) return `Package apply is ${String((record.apply as { state?: string }).state)}`;
      if ('resolution' in record) return `Package resolution is ${String((record.resolution as { state?: string }).state)}`;
      return 'Package status';
    case 'packages_rollback':
      return 'Package binding rolled back; workspaces pick it up when their executor is recreated';
    case 'packages_remove':
      return `Package binding removed; ${String(record.collectedReleases)} releases collected; workspaces drop it when their executor is recreated`;
  }
}

const activeStatus = new Set<WorkspaceRecord['status']>(['CREATING', 'ACTIVE', 'REAPING', 'NETWORK_QUARANTINED']);
/**
 * Statuses that occupy a counted capacity slot. `REAPING` is excluded because it
 * marks in-flight teardown, so a record being destroyed must not consume a slot or
 * inflate the count reported in a quota error. Capacity decisions use this set;
 * `activeStatus` remains the enumeration superset for sweeps and container cleanup.
 */
const countedStatus = new Set<WorkspaceRecord['status']>(COUNTED_WORKSPACE_STATUSES);
/**
 * The shortest wait before the reaper retries an auto-close it deferred or that failed. A deferral needs
 * an operator or agent to act, and every check starts a short-lived helper container.
 */
const AUTO_CLOSE_RETRY_MS = 3_600_000;
/** Git in the executor image (Debian), named absolutely so nothing on the checkout's PATH can stand in for it. */
const CODING_GIT_BINARY = '/usr/bin/git';
/** Output cap of one coding Git inspection; a larger listing is reported truncated and refused. */
const CODING_GIT_MAX_BYTES = 1_048_576;

const SKILL_RUN_DEFAULT_TIMEOUT_MS = 60_000;
/**
 * Time left for the API's reply after an exec diagnosis's provider call: a command whose request budget
 * cannot fit one provider call plus this margin is returned undiagnosed rather than late.
 */
export const EXEC_DIAGNOSIS_HEADROOM_MS = 5_000;

/**
 * The privilege-grant descriptor for `skills_run`. The grant is bound to a descriptor the owner can
 * actually read, rather than to the shell command that carries it, and it names every input that
 * reaches the helper container: the skill, script and digest, plus the provenance source, a
 * non-default timeout and the script arguments when the caller supplies them. Approving therefore
 * means "run this skill script at this digest with exactly these inputs", and a retry that changes
 * any of them hashes to a different descriptor and cannot consume the grant. A plain call keeps the
 * original descriptor byte for byte. The arguments come last and are JSON-encoded, so no argument
 * value can imitate another field. In a multi-repository workspace the selected repository's stable
 * id is part of the descriptor, so a grant approved for one checkout cannot run a same-named,
 * same-digest script in another; a single-repository workspace passes none and keeps its descriptor.
 */
export function skillRunGrantDescriptor(input: Record<string, unknown>, repositoryId?: string): string {
  const name = input.name as string;
  const script = input.script as string;
  const expectedSha = (input.expectedContentSha256 ?? input.expectedSha256) as string;
  const timeoutMs = (input.timeoutMs as number) || SKILL_RUN_DEFAULT_TIMEOUT_MS;
  const args = Array.isArray(input.args) ? input.args as unknown[] : [];
  let descriptor = `skills_run ${name} script=${script} expected=${expectedSha}`;
  if (typeof input.source === 'string') descriptor += ` source=${input.source}`;
  if (timeoutMs !== SKILL_RUN_DEFAULT_TIMEOUT_MS) descriptor += ` timeoutMs=${timeoutMs}`;
  if (repositoryId !== undefined) descriptor += ` repository=${repositoryId}`;
  if (args.length > 0) descriptor += ` args=${JSON.stringify(args)}`;
  return descriptor;
}

/** A retained workspace that startup reconciliation could not bring back; the runner logs each one. */
export interface StartupReconcileFailure {
  workspaceId: string;
  reason: string;
}
const AUTO_CLOSE_DEFERRED_PREFIX = 'auto-close deferred: ';
/** Waits before each attempt to unpause an executor; a busy daemon usually completes the first or second. */
const EXECUTOR_RESUME_RETRY_DELAYS_MS = [0, 250, 1_000] as const;
/** Per-call staging directories a crashed runner can leave directly inside a retained workspace directory. */
const WORKSPACE_STAGING_DIRECTORY = /^(?:repository-add|git-transfer)-[0-9a-f]{24}$/;
const auditedFileMutations = new Set<RunnerOperation>([
  'files_write', 'files_write_batch', 'files_apply_patch', 'files_delete', 'files_move', 'files_mkdir'
]);
/**
 * Operator-provided skills mounted read-only at the worker's highest-precedence
 * `built-in` tier. The source is a host path (the runner mounts through the
 * Docker socket) and the target is fixed so the worker's default discovery root
 * stays authoritative. Unconfigured instances mount nothing, so the tier stays
 * empty rather than exposing an unowned path.
 */
export function builtinSkillsMountArgs(builtinSkillsRoot: string | undefined): string[] {
  if (!builtinSkillsRoot) return [];
  return ['--volume', `${builtinSkillsRoot}:/opt/cloud-harness/skills:ro`];
}

/**
 * The bind mounts of one Git transfer helper: its own transfer directory and, when the mode reads or
 * writes the checkout, the checkout tree. Never the whole workspace directory, so a repository-configured
 * command that runs during one transfer (an import's fetch, a stage's clone) cannot reach the transfer
 * repository of another; above all, nothing can write a staged push clone between its stage and its push.
 * The checkout is read-only while it is staged and writable only for an import, which updates its refs.
 * An inspection only reads the staged clone, so it mounts that alone, read-only.
 * The checkout source is always the tree root the executor mounts, never a scoped subdirectory: the
 * executor can replace `repos/<alias>` with a symlink, and Docker resolves a bind source on the host,
 * whereas the helper resolves the scoped path inside its own mount namespace.
 */
export function gitTransferVolumes(mode: 'fetch' | 'import' | 'stage-push' | 'inspect' | 'push', workspacePath: string, transferName: string): string[] {
  // Docker bind sources are Linux host paths, so they are joined with `/` whatever the platform.
  const transfer = ['--volume', `${posix.join(workspacePath, transferName)}:/job/${transferName}:${mode === 'import' || mode === 'inspect' ? 'ro' : 'rw'}`];
  if (mode === 'fetch' || mode === 'inspect' || mode === 'push') return transfer;
  return ['--volume', `${posix.join(workspacePath, 'repo')}:/job/repo:${mode === 'import' ? 'rw' : 'ro'}`, ...transfer];
}

/**
 * The transfer repository sits one level inside its mounted directory, so the helper creates it and owns
 * it: Git refuses a repository owned by another UID, and the runner's UID need not be the helper's.
 */
export function gitTransferRepositoryPath(transferName: string): string {
  return `/job/${transferName}/repository.git`;
}

/** One library skill a Skill Set launch projects, read from the revision the set pinned. */
interface SkillSetMember {
  name: string;
  skillSourceId: string;
  revisionId: string;
  sourceDir: string;
}

interface SkillSetPlan {
  members: SkillSetMember[];
  sets: Array<{ skillSetId: string; skillSetGeneration: number; snapshotSha256: string }>;
}

const holdsSkillDocument = (dir: string): boolean => {
  try {
    return lstatSync(join(dir, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
};

/**
 * A forked skill keeps its original bundle under a new slug, so the slug names no directory in it.
 * The bundle is still unambiguous when it holds exactly one `skills/<dir>` that carries a SKILL.md.
 */
function soleBundledSkillDir(bundle: string): string | undefined {
  try {
    const root = join(bundle, 'skills');
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && holdsSkillDocument(join(root, entry.name)));
    return dirs.length === 1 ? join(root, dirs[0]!.name) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The executor reads the owner mount as UID 10001, but a cached bundle is written owner-only. Directories
 * become 0755 and files 0644 (0755 when the source had an execute bit); symbolic links are never followed.
 */
async function normalizeProjectedModes(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(path, 0o755);
    for (const entry of await readdir(path)) await normalizeProjectedModes(join(path, entry));
  } else if (info.isFile()) {
    await chmod(path, (info.mode & 0o111) !== 0 ? 0o755 : 0o644);
  }
}

const OWNER_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const BUNDLE_SHA256 = /^[0-9a-f]{64}$/;
/** Maps each projected library skill to its revision; the worker reads it beside the skill directories. */
const OWNER_SKILL_PROVENANCE_FILE = '.cloud-harness-skill-revisions.json';

export function computeWorkspaceOpenFingerprint(input: {
  repositoryUrl?: string | URL | undefined;
  repositories?: Array<{ url: string; alias: string; ref?: string | undefined; access: string }> | undefined;
  primaryRepositoryAlias?: string | undefined;
  ref?: string | undefined;
  environmentId?: string | undefined;
  networkProfile?: string | undefined;
  toolkits?: ToolkitSelection[] | undefined;
  skillSets?: Array<{ skillSetId: string; expectedGeneration: number }> | undefined;
  skillOverrides?: Record<string, string> | undefined;
  allowToolkitWorkspaceChanges?: boolean | undefined;
  fetchDepth?: number | undefined;
  shallowSince?: string | undefined;
  ttlSeconds?: number | undefined;
  idleTtlSeconds?: number | undefined;
  projectId?: string | undefined;
  promoteFrom?: { repository: string; githubRepositoryId: number; commitSha: string } | undefined;
  confirmEnvironmentInjection?: boolean | undefined;
}): string {
  const canonicalToolkits = [...(input.toolkits ?? [])].sort((a, b) =>
    toolkitSelectionIdentity(a).localeCompare(toolkitSelectionIdentity(b)));
  const payload = {
    repositoryUrl: input.repositoryUrl === undefined ? null : String(input.repositoryUrl),
    ref: input.ref ?? null,
    environmentId: input.environmentId ?? null,
    // An omitted profile resolves through the instance default at open time, so it is a distinct
    // request from an explicit `network-none` and must not replay a workspace opened with one.
    networkProfile: input.networkProfile ?? null,
    toolkits: canonicalToolkits,
    allowToolkitWorkspaceChanges: input.allowToolkitWorkspaceChanges ?? false,
    // Skill selections join only when made, so replays of requests without them keep matching, while a
    // replay naming a different set, generation, or override is a different request.
    ...(input.skillSets && input.skillSets.length > 0 ? {
      skillSets: [...input.skillSets].sort((a, b) => a.skillSetId.localeCompare(b.skillSetId))
        .map((entry) => ({ skillSetId: entry.skillSetId, expectedGeneration: entry.expectedGeneration }))
    } : {}),
    ...(input.skillOverrides && Object.keys(input.skillOverrides).length > 0
      ? { skillOverrides: Object.entries(input.skillOverrides).sort(([a], [b]) => a.localeCompare(b)) }
      : {}),
    // History options join the fingerprint only when set, so replays of earlier requests keep matching.
    ...(input.fetchDepth !== undefined ? { fetchDepth: input.fetchDepth } : {}),
    ...(input.shallowSince !== undefined ? { shallowSince: input.shallowSince } : {}),
    // Lifetime requests join only when set, so replays of requests without them keep matching.
    ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
    ...(input.idleTtlSeconds !== undefined ? { idleTtlSeconds: input.idleTtlSeconds } : {}),
    // A project launch joins only when made, so a replay through another project is a different request.
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    // A promotion and its secret opt-in join only when made, so earlier replays keep matching.
    ...(input.promoteFrom !== undefined ? {
      promoteFrom: { repository: input.promoteFrom.repository, githubRepositoryId: input.promoteFrom.githubRepositoryId, commitSha: input.promoteFrom.commitSha },
      confirmEnvironmentInjection: input.confirmEnvironmentInjection === true
    } : {}),
    // A repository set joins only multi-repository requests, so single-repository replays keep matching.
    ...(input.repositories !== undefined ? {
      repositories: input.repositories.map((entry) => ({ url: entry.url, alias: entry.alias, ref: entry.ref ?? null, access: entry.access })),
      primaryRepositoryAlias: input.primaryRepositoryAlias ?? input.repositories[0]?.alias ?? null
    } : {})
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Whether a stored workspace may be replayed for this open request. An explicit profile must also
 * match the profile the stored workspace resolved: records persisted before omitted and explicit
 * `network-none` were fingerprinted apart share the explicit request's fingerprint, and must not
 * answer it with a workspace opened under another profile. An omitted profile accepts whatever the
 * instance default resolved to at open time, so it is never compared with the current default.
 */
type WorkspaceOpenRequest = ReturnType<typeof TOOL_SCHEMA_BY_NAME.workspace_open.parse>;

/** Maps a project resolution refusal to the public error envelope; other errors pass through. */
function projectLaunchHarnessError(error: unknown): unknown {
  if (error instanceof ProjectWideningError) return new HarnessError('FORBIDDEN', `${error.message}; per-call overrides may only narrow the project defaults`, 403, false);
  if (error instanceof ProjectLaunchInputError) return new HarnessError('INVALID_INPUT', error.message, 400, false);
  return error;
}

function workspaceOpenReplayMatches(
  prior: Pick<WorkspaceRecord, 'requestFingerprint' | 'networkProfile'>,
  parsed: { networkProfile?: string | undefined },
  requestFingerprint: string
): boolean {
  if (!prior.requestFingerprint) return true;
  return prior.requestFingerprint === requestFingerprint
    && (parsed.networkProfile === undefined || prior.networkProfile === parsed.networkProfile);
}


function availableLifecycleActions(status: WorkspaceRecord['status'], canRenewLease: boolean): string[] {
  switch (status) {
    case 'ACTIVE':
      return canRenewLease
        ? ['workspace_lease_renew', 'workspace_close', 'workspace_context', 'workspace_finalize']
        : ['workspace_close', 'workspace_context', 'workspace_finalize'];
    case 'EXPIRED_RECOVERABLE':
      return canRenewLease
        ? ['workspace_recover', 'workspace_lease_renew', 'workspace_close']
        : ['workspace_recover', 'workspace_close'];
    case 'NETWORK_QUARANTINED':
      return ['workspace_recover', 'workspace_close', 'workspace_context'];
    case 'CREATING':
    case 'REAPING':
      return ['workspace_status'];
    case 'CLOSED':
    case 'FAILED':
      return ['workspace_open'];
    default:
      return [];
  }
}

/** Operations bound to one Git repository: a multi-repository workspace must say which. */
const REPOSITORY_SELECTOR_REQUIRED = new Set<RunnerOperation>([
  'git_status', 'git_diff', 'git_log', 'git_branch', 'git_checkout', 'git_add', 'git_commit',
  'git_fetch', 'git_pull', 'git_push', 'git_merge', 'git_rebase',
  'worktrees_list', 'worktrees_create', 'worktrees_remove',
  'workspace_finalize', 'github_read', 'github_action',
  // Execution and activation run repository-provided code, so they never fall back to a repository
  // the caller did not name.
  'skills_run', 'hooks_run', 'hooks_activate', 'task_recipe'
]);
/**
 * Read-only discovery and memories: without a selector a multi-repository workspace answers from its
 * primary repository (the one open and agent bootstrap describe), and the result names that repository.
 * Guidance, skills, and hooks are never merged across repositories.
 */
const REPOSITORY_PRIMARY_DEFAULT = new Set<RunnerOperation>([
  'workspace_context', 'skills_list', 'skills_read', 'hooks_list',
  'memories_list', 'memories_read', 'memories_write', 'memories_search', 'memories_delete',
  'knowledge_create', 'knowledge_list', 'knowledge_search'
]);
/** Memory and knowledge calls that fall back to the primary repository only for `scope: "repository"`. */
const MEMORY_OPERATIONS = new Set<RunnerOperation>([
  'memories_list', 'memories_read', 'memories_write', 'memories_search', 'memories_delete',
  'knowledge_create', 'knowledge_list', 'knowledge_search'
]);
/** Operations whose result names the repository that answered, in a multi-repository workspace. */
const REPOSITORY_PROVENANCE_OPERATIONS = new Set<RunnerOperation>([
  ...REPOSITORY_PRIMARY_DEFAULT, 'skills_run', 'hooks_run', 'hooks_activate', 'hooks_deactivate'
]);
/** Command tools the operation manager runs with a tree-relative `cwd` rather than through the worker. */
const CWD_REBASED_OPERATIONS = new Set<RunnerOperation>(['shell_open', 'sessions_open', 'tasks_run']);
/** Search tools that accept `scope: "all"`, with the result list each one returns. */
const SEARCH_RESULT_KEYS = { grep_search: 'matches', symbols_search: 'symbols', symbols_references: 'references' } as const;
type SearchOperation = keyof typeof SEARCH_RESULT_KEYS;

function isSearchOperation(operation: string): operation is SearchOperation {
  return Object.hasOwn(SEARCH_RESULT_KEYS, operation);
}

/**
 * Whether a search spans every checkout. A search without `scope: "all"` drops the cursor, which it
 * ignored before the scope existed, so its worker input is unchanged.
 */
function prepareSearchInput(operation: RunnerOperation, validated: Record<string, unknown>): boolean {
  if (!isSearchOperation(operation)) return false;
  if (validated.scope === 'all') return true;
  delete validated.cursor;
  return false;
}

/**
 * One result of a `scope: "all"` search, attributed to its checkout. Line matches arrive as
 * `<absolute path>:<line>:<column>:<text>` and lose the checkout prefix; symbols already carry a
 * checkout-relative path.
 */
function annotateSearchResult(operation: SearchOperation, item: unknown, prefix: string, attribution: { repositoryId: string; alias: string }): Record<string, unknown> {
  if (operation === 'symbols_search') {
    return { ...(item && typeof item === 'object' ? item as Record<string, unknown> : { symbol: item }), ...attribution };
  }
  const line = typeof item === 'string' && item.startsWith(prefix) ? item.slice(prefix.length) : item;
  return { ...attribution, [operation === 'grep_search' ? 'match' : 'reference']: line };
}

/** A repository add or remove after its replay and multi-repository checks passed. */
type RepositoryChange = {
  ownerId: string;
  record: WorkspaceRecord;
  entries: WorkspaceRepositoryRecord[];
  key: string;
  fingerprint: string;
};

/** The device and inode of a checkout directory, so a removal touches only the directory it verified. */
type CheckoutIdentity = { dev: number; ino: number };

/**
 * The `repository` memory scope key: the selected checkout's URL in a multi-repository workspace (the
 * record view is scoped to it), and the workspace's own URL otherwise, so single-repository keys are
 * unchanged.
 */
function memoryRepositoryKey(record: Pick<WorkspaceRecord, 'repositoryUrl'>): string {
  return createHash('sha256').update(record.repositoryUrl.toLowerCase()).digest('hex');
}

/** Names the repository that answered a repository-targeted call of a multi-repository workspace. */
function withRepositoryProvenance(record: WorkspaceRecord, operation: RunnerOperation, response: RunnerResponse): RunnerResponse {
  if (!record.repositoryScope || !REPOSITORY_PROVENANCE_OPERATIONS.has(operation)) return response;
  const data = response.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return response;
  return { ...response, data: { ...data, repositoryId: record.repositoryScope.id, repositoryAlias: record.repositoryScope.alias } };
}

/**
 * Workspace-wide activations recorded before lifecycle hooks were bound to one repository never run in a
 * multi-repository workspace, since they do not name the repository they were approved for. A scoped
 * `hooks_list` reports them so the owner can re-activate per repository (or deactivate them) instead of a
 * blocking hook stopping silently.
 */
function withUnboundHookActivations(response: RunnerResponse, unbound: readonly HookActivationRecord[]): RunnerResponse {
  const data = response.data;
  if (unbound.length === 0 || !response.ok || !data || typeof data !== 'object' || Array.isArray(data)) return response;
  return {
    ...response,
    data: {
      ...data,
      unboundActivations: unbound.map((activation) => ({ event: activation.event, manifestSha256: activation.manifestSha256, expiresAt: new Date(activation.expiresAt).toISOString() })),
      warnings: [
        ...(Array.isArray((data as { warnings?: unknown }).warnings) ? (data as { warnings: unknown[] }).warnings : []),
        'workspace-wide hook activations do not run in a multi-repository workspace; re-activate them with hooks_activate and a repositoryId, or clear every activation of this workspace with hooks_deactivate without one'
      ]
    }
  };
}

/** A scoped mutation's audit row names the repository it targeted, beside the workspace and generation. */
function withRepositoryAudit(record: WorkspaceRecord, details: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  return record.repositoryScope ? { ...details, repositoryId: record.repositoryScope.id, repositoryAlias: record.repositoryScope.alias } : details;
}

/** Each checkout of a multi-repository workspace has its own guidance, so it has its own cache entry. */
function guidanceCacheKey(record: WorkspaceRecord): string {
  return record.repositoryScope ? `${record.id}:${record.repositoryScope.id}` : record.id;
}

/**
 * The lifetime a workspace_open request receives. A requested `ttlSeconds` is clamped to the instance
 * ceiling and never exceeds it; without one the default lifetime applies, as before the request existed.
 * The idle timeout, requested or default, is clamped to the granted lifetime, so a short requested
 * lifetime never reports an idle timeout longer than itself. Without a ttlSeconds request the
 * settings rule (idle within lifetime) already holds, so the default idle timeout is unchanged.
 */
export function grantWorkspaceLifetime(
  policy: { wallTtlSeconds: number; maxWallTtlSeconds: number; idleTtlSeconds: number },
  request: { ttlSeconds?: number | undefined; idleTtlSeconds?: number | undefined }
): { grantedSeconds: number; grantedIdleTtlSeconds: number } {
  const grantedSeconds = request.ttlSeconds === undefined ? policy.wallTtlSeconds : Math.min(request.ttlSeconds, policy.maxWallTtlSeconds);
  const grantedIdleTtlSeconds = Math.min(request.idleTtlSeconds ?? policy.idleTtlSeconds, grantedSeconds);
  return { grantedSeconds, grantedIdleTtlSeconds };
}

/**
 * The lifetime block of a workspace_open result. It is derived from the stored record and the request, so
 * an idempotent replay reports the same values the first open did.
 */
function openedLifetime(
  record: Pick<WorkspaceRecord, 'createdAt' | 'hardExpiresAt' | 'idleTtlSeconds'>,
  request: { ttlSeconds?: number | undefined; idleTtlSeconds?: number | undefined },
  defaultIdleTtlSeconds: number
) {
  const grantedSeconds = Math.round((record.hardExpiresAt - record.createdAt) / 1_000);
  const grantedIdleTtlSeconds = record.idleTtlSeconds ?? defaultIdleTtlSeconds;
  const requestedSeconds = request.ttlSeconds ?? null;
  const requestedIdleTtlSeconds = request.idleTtlSeconds ?? null;
  return {
    requestedSeconds,
    grantedSeconds,
    capped: requestedSeconds !== null && grantedSeconds < requestedSeconds,
    requestedIdleTtlSeconds,
    grantedIdleTtlSeconds,
    idleCapped: requestedIdleTtlSeconds !== null && grantedIdleTtlSeconds < requestedIdleTtlSeconds
  };
}

function publicRecord(record: WorkspaceRecord, capabilities?: WorkspaceCapabilityResult) {
  const now = Date.now();
  const remainingLeaseMs = Math.max(0, record.expiresAt - now);
  const hardRemainingMs = Math.max(0, record.hardExpiresAt - now);
  const canRenewLease = (record.status === 'ACTIVE' || record.status === 'EXPIRED_RECOVERABLE') && hardRemainingMs > 60_000;
  let leaseState: 'ACTIVE' | 'WARNING' | 'EXPIRED_RECOVERABLE' | 'EXPIRED' = 'ACTIVE';
  const leaseWarnings: string[] = [];

  if (record.status === 'EXPIRED_RECOVERABLE') {
    leaseState = 'EXPIRED_RECOVERABLE';
    leaseWarnings.push('Workspace lease has expired. Work is retained in recoverable grace state.');
  } else if (record.status === 'NETWORK_QUARANTINED') {
    leaseState = 'EXPIRED';
    leaseWarnings.push('Workspace is quarantined due to network security policy drift. Work is retained and recoverable after policy reconciliation.');
  } else if (record.status === 'CLOSED' || record.status === 'FAILED') {
    leaseState = 'EXPIRED';
  } else if (remainingLeaseMs <= 300_000 && record.status === 'ACTIVE') {
    leaseState = 'WARNING';
    leaseWarnings.push(`Workspace idle lease expiring in ${Math.round(remainingLeaseMs / 1000)}s.`);
  }

  if (hardRemainingMs <= 600_000 && hardRemainingMs > 0 && record.status === 'ACTIVE') {
    leaseWarnings.push(`Workspace approaching hard deadline in ${Math.round(hardRemainingMs / 1000)}s.`);
  }

  return {
    workspaceId: record.id,
    repositoryUrl: record.repositoryUrl,
    ref: record.repositoryRef,
    status: record.status,
    networkProfile: record.networkProfile,
    createdAt: new Date(record.createdAt).toISOString(),
    lastActivityAt: new Date(record.lastActivityAt).toISOString(),
    expiresAt: new Date(record.expiresAt).toISOString(),
    idleExpiresAt: new Date(record.expiresAt).toISOString(),
    hardExpiresAt: new Date(record.hardExpiresAt).toISOString(),
    remainingLeaseMs,
    canRenewLease,
    leaseState,
    availableActions: availableLifecycleActions(record.status, canRenewLease),
    ...(leaseWarnings.length > 0 ? { leaseWarnings } : {}),
    ...(capabilities ? {
      capabilities: capabilities.capabilities,
      permissions: capabilities.permissions,
      operations: capabilities.operations
    } : {}),
    error: record.error
  };
}

/**
 * A renewal never passes hardExpiresAt. When the requested extension reaches it, the
 * result says so (leaseCapped, the requested expiry and a lease warning) so a caller
 * that renews before a long step learns the workspace will still end at the deadline.
 */
function renewedLeaseResult(updated: WorkspaceRecord, previousExpiresAt: number, requestedExpiresAt: number) {
  const data = publicRecord(updated);
  if (requestedExpiresAt <= updated.hardExpiresAt) {
    return { ok: true, message: 'Workspace lease renewed', data: { ...data, leaseCapped: false }, truncated: false };
  }
  const deadline = new Date(updated.hardExpiresAt).toISOString();
  const extended = updated.expiresAt > previousExpiresAt;
  const message = extended
    ? `Workspace lease renewed only until the hard deadline ${deadline}; renewal cannot extend past hardExpiresAt`
    : `Workspace lease not extended: it already ends at the hard deadline ${deadline}, which renewal cannot pass`;
  const warning = `Requested lease end ${new Date(requestedExpiresAt).toISOString()} is past the hard deadline ${deadline}. `
    + 'The workspace expires then regardless of renewals: push or finalize work before it, or open a new workspace for later steps.';
  return {
    ok: true,
    message,
    data: {
      ...data,
      leaseCapped: true,
      requestedExpiresAt: new Date(requestedExpiresAt).toISOString(),
      leaseWarnings: [...(data.leaseWarnings ?? []), warning]
    },
    truncated: false
  };
}

function internalWorkspaceDetail(record: WorkspaceRecord) {
  return { ...publicRecord(record), generation: record.generation };
}

/** A recipe manifest the runner may not open on the host; it is then read as the workspace user. */
const DENIED_TO_RUNNER = Symbol('denied-to-runner');

export class WorkspaceService {
  private readonly operations: OperationManager;
  private readonly repoCacheManager: RepositoryCacheManager;
  private readonly instanceId: string;
  /** Reads checkout files the runner may not open (owner-only files the workspace tools wrote). */
  private executorFilesReader: ExecutorFileReader | undefined;
  /** The network-disabled tool sandboxes of dependency-access workspaces' agents (see agent-tool-sandbox.ts). */
  private readonly agentSandboxes: AgentToolSandboxes;
  /** The phase-one npm install running now per workspace, shared by concurrent agent spawns. */
  private readonly agentInstalls = new Map<string, Promise<AgentDependencyBootstrapReport>>();
  private readonly bootId: string = randomBytes(16).toString('hex');
  private readonly redactorCache = new Map<string, SecretSnapshotRedactor>();
  private readonly ownerMemoryRedactorCache = new Map<string, { fingerprint: string; redactor: SecretSnapshotRedactor }>();
  /** Workspaces whose emergency checkpoint ran or is running, so each gets one. */
  private readonly checkpointed = new Set<string>();
  private readonly checkpointTasks = new Set<Promise<void>>();
  /** Aborts every checkpoint capture still running when a graceful stop's checkpoint budget runs out. */
  private readonly checkpointShutdown = new AbortController();
  /**
   * Repository-guidance snapshots by workspace. A snapshot is reused only for the same workspace
   * generation and only while the worker reports an unchanged candidate fingerprint; a runner
   * restart simply rescans on first use.
   */
  private readonly guidanceCache = new Map<string, { generation: number; fingerprint: string; snapshot: RepositoryGuidanceSnapshot }>();
  /**
   * Workspaces with a repository add or remove in flight; a second change is refused with a retryable
   * `CONFLICT` rather than queued. This lock, `frozenTrees`, and `treeWriters` are in memory only: they
   * rely on one runner process per instance, which the deployment provides (one runner service owning
   * the SQLite state). The registry transaction still fences the rows if that ever changes.
   */
  private readonly repositoryChanges = new Set<string>();
  /** Workspaces with a coordinated `workspace_repos_finalize` run in flight in this process. */
  private readonly reposFinalizes = new Set<string>();
  /** Workspaces whose tree is frozen for a host-side check-and-change; no new tree writer may start. */
  private readonly frozenTrees = new Set<string>();
  /** In-flight helper containers that mount a workspace tree read-write, by workspace. */
  private readonly treeWriters = new Map<string, number>();
  /**
   * Workspaces whose executor this runner has paused for an atomic step. Only one pause may be held at a
   * time, so a failed pause can be undone without resuming someone else's, and a paused executor found
   * outside this set was left behind by a failed resume and may be resumed.
   */
  private readonly pausedExecutors = new Set<string>();
  /** Workspaces whose executor this runner is resuming, restarting, or rebuilding; no pause may start meanwhile. */
  private readonly repairingExecutors = new Set<string>();
  private reaper?: NodeJS.Timeout | undefined;
  private reaperRunning = false;
  /** While true the periodic reaper tick is skipped; an in-flight pass still finishes. Test seam only. */
  private reaperPaused = false;
  /** Toolbox containers this runner is running now; the semaphore count and the sweep's exclusion list. */
  private readonly liveToolboxContainers = new Set<string>();
  /** With DOCKER_ON_DEMAND, when a reaper pass last saw Docker activity; startup reconciliation counts as activity. */
  private lastDockerActivityAt = Date.now();
  /**
   * With DOCKER_ON_DEMAND, the idle Docker sweeps still owed since that activity: a closing sweep on the
   * first idle pass, and a final one once a toolbox container the activity left behind is old enough
   * for the stale sweep to remove it.
   */
  private idleDockerSweepsOwed = 2;
  readonly toolkitCacheManager: ToolkitCacheManager;
  readonly toolkitService: ToolkitService;
  private packageService?: PackageService | undefined;

  public readonly networkProfileManager: NetworkProfileManager;
  private readonly agentManager?: AgentManager | undefined;
  private readonly agentCheckpoints?: AgentCheckpointStore | undefined;
  /** Present only when agent traces are enabled; the trace tools report FEATURE_DISABLED otherwise. */
  private readonly traceStore: AgentTraceStore | undefined;
  private readonly tracePurger: AgentTraceStore;
  /** Where brokered coding actions write their spans; absent when agent traces are disabled. */
  readonly actionTraces: (AgentActionTraceSink & AgentApprovalTraceSink) | undefined;
  /** The coding action broker, attached only when coding automations are enabled. */
  private codingBroker: CodingActionBroker | undefined;
  /** Owner approvals parked agents wait for; wired once the approval service exists. */
  private agentApprovals: AgentParkApprovals | undefined;
  private approvalFeed: ApprovalWaitFeed | undefined;
  private taskRecipes: TaskRecipeStore | undefined;
  private readonly metadata?: MetadataStore | undefined;
  private failureIntelligence?: FailureIntelligence | undefined;
  private agentFailureDiagnoses?: AgentFailureDiagnoses | undefined;
  private decisionPlane?: DecisionPlane | undefined;
  private supervisionAdvisor?: SupervisionAdvisor | undefined;
  /** Workspace-independent organization repository creation through the principal's App installation. */
  readonly repositoryCreator: GitHubRepositoryCreator;
  /** Workspace-independent listing of the GitHub repositories the principal can open. */
  readonly repositoryLister: GitHubRepositoryLister;
  constructor(
    private readonly config: RunnerConfig,
    private readonly store: StateStore,
    metadataOrDependencies?: MetadataStore | (Omit<AgentManagerDependencies, 'toolExecutor'> & { manager?: AgentManager }),
    private readonly githubInstallations?: GitHubInstallationStore,
    private readonly githubBinding?: GitHubBindingService,
    private readonly artifacts?: ArtifactStore,
    agentDependencies?: Omit<AgentManagerDependencies, 'toolExecutor'> & { manager?: AgentManager }
  ) {
    let metadata: MetadataStore | undefined;
    let agentDeps = agentDependencies;
    if (metadataOrDependencies && ('manager' in metadataOrDependencies || 'launcher' in metadataOrDependencies || 'gateway' in metadataOrDependencies)) {
      agentDeps = metadataOrDependencies as Omit<AgentManagerDependencies, 'toolExecutor'> & { manager?: AgentManager };
    } else {
      metadata = metadataOrDependencies as MetadataStore | undefined;
    }
    this.metadata = metadata;
    this.instanceId = store.instanceId();
    this.agentSandboxes = new AgentToolSandboxes(this.instanceId);
    const { manager, ...managerDependencies } = agentDeps ?? {};
    const traceConfig = config.agentTraces;
    this.traceStore = traceConfig?.enabled === true
      ? new AgentTraceStore(store.database, { retentionDays: traceConfig.retentionDays, maxTracesPerPrincipal: traceConfig.maxTracesPerPrincipal })
      : undefined;
    // The trace tables always exist (the state store creates them), and every row carries its own
    // retention deadline, so retention is enforced even while recording and reading are off.
    this.tracePurger = this.traceStore ?? new AgentTraceStore(store.database, {
      retentionDays: traceConfig?.retentionDays ?? 14, maxTracesPerPrincipal: traceConfig?.maxTracesPerPrincipal ?? 5_000
    });
    const traceRecorder = managerDependencies.traceRecorder ?? (this.traceStore && traceConfig
      ? new AgentTraceRecorder(this.traceStore, { maxSpansPerTrace: traceConfig.maxSpansPerTrace, previewBytes: traceConfig.previewBytes })
      : undefined);
    this.actionTraces = traceRecorder instanceof AgentTraceRecorder ? traceRecorder : undefined;
    const agentRepository = managerDependencies.repository ?? (config.agents
      ? new AgentStateRepository(store.database, config.agents.limits, store.instanceId(), {
        agentNetworkProfiles: ['network-none', 'dependency-access']
      })
      : undefined);
    const agentSpendLedger = managerDependencies.spendLedger ?? (config.agents
      ? new ModelSpendLedger(store.database)
      : undefined);
    this.agentCheckpoints = managerDependencies.checkpoints ?? (config.agents && this.artifacts && agentRepository && agentSpendLedger
      ? new AgentCheckpointStore(store.database, this.artifacts, agentRepository, agentSpendLedger, {
          missionsEnabled: config.agents.missionsEnabled,
          sessionRetentionMs: config.agents.limits.sessionRetentionMs
        })
      : undefined);
    this.agentManager = manager ?? (config.agents
      ? new AgentManager(config.agents, store, {
          workflowFor: (ownerId, workspaceId, agentId) => this.codingBroker?.workflowFor(ownerId, workspaceId, agentId) ?? null,
          permitsBrokeredOperations: (ownerId, workspaceId) => this.codingBroker?.permitsBrokeredSpawn(ownerId, workspaceId) === true,
          dependencyBootstrap: {
            prepare: async (request) => await this.prepareAgentDependencies(request),
            release: async (request) => await this.releaseAgentSandbox(request)
          },
          governedRunFor: (ownerId, workspaceId, agentId, generation) => this.codingBroker?.governedRun(ownerId, workspaceId, agentId, generation),
          presetAdmissionFor: (ownerId, workspaceId, agentId, generation) => this.codingBroker?.presetAdmission(ownerId, workspaceId, agentId, generation) ?? { state: 'none' },
          missionGit: this.missionGitPort(),
          missionRecipes: async (target, name, timeoutMs, signal) => await this.runMissionRecipe(target, name, timeoutMs, signal),
          admitPresetSpawn: (request) => {
            if (!this.codingBroker) throw new HarnessError('FORBIDDEN', 'capability presets are not available on this instance', 403, false);
            this.codingBroker.admitInteractive(request);
          },
          // A preset agent whose tool call waits on the owner parks under its interactive run.
          approvalPark: {
            parkable: (ownerId, workspaceId, agentId, generation) => {
              const run = this.agentApprovals ? this.codingBroker?.governedRun(ownerId, workspaceId, agentId, generation) : undefined;
              return run?.state === 'RUNNING' && run.phase === 'AGENT';
            },
            holdRun: (ownerId, workspaceId, agentId, generation, approvalId) =>
              this.codingBroker?.holdInteractiveRun(ownerId, workspaceId, agentId, generation, approvalId) === true,
            resumeRun: (ownerId, workspaceId, agentId, generation, successorId, successorGeneration) =>
              this.codingBroker?.resumeInteractiveRun(ownerId, workspaceId, agentId, generation, successorId, successorGeneration) === true,
            failRun: (ownerId, workspaceId, agentId, generation, code) => {
              this.codingBroker?.failInteractiveRun(ownerId, workspaceId, agentId, generation, code);
            },
            approval: (approvalId) => this.agentApprovals?.approval(approvalId),
            expireApproval: (approvalId, code) => this.agentApprovals?.expireApproval(approvalId, code)
          },
          projectKnowledge: (request) => this.projectKnowledgeBlock(request),
          onAgentTerminal: (record) => this.recordKnowledgeSuggestion(record),
          // Advisory only: a suggestion is shown in agent_status and a diagnosis in agent_result; neither acts.
          supervisionAdvice: async (request) => await this.supervisionAdvisor?.advise(request),
          diagnoseAgentFailure: async (record) => await this.agentFailureDiagnoses?.diagnose({
            ownerId: record.ownerId,
            workspaceId: record.workspaceId,
            agentId: record.id,
            generation: record.generation,
            runtime: record.runtime,
            status: record.status,
            terminalReason: record.terminalReason ?? '',
            secrets: () => this.redactionSecrets(record.workspaceId)
          }),
          redactTerminalReason: (record, reason) => {
            const redacted = redactSecrets({ text: reason, secrets: () => this.redactionSecrets(record.workspaceId) });
            return redacted.ok ? redacted.text : undefined;
          },
          knowledgeSuggestionCard: (ownerId, agentId, generation) => this.knowledgeSuggestionCard(ownerId, agentId, generation),
          ...managerDependencies,
          repository: agentRepository,
          spendLedger: agentSpendLedger,
          checkpoints: this.agentCheckpoints,
          traceRecorder,
          // Durable-runtime session stores sit beside the state database. The store loads the
          // experimental storage code only while the durable runtime is enabled; with it off it
          // still deletes stores left by an earlier run when their workspace closes. Lineages the
          // previous engine wrote stay in their own directory, sealed and never opened.
          durableSessions: managerDependencies.durableSessions ?? new DurableSessionStore({
            stateDir: join(dirname(config.stateDb), DURABLE_STORE_DIRECTORY),
            legacyStateDir: join(dirname(config.stateDb), LEGACY_DURABLE_STORE_DIRECTORY),
            enabled: config.agents.durableRuntimeEnabled,
            maxLineageBytes: config.agents.limits.maxDurableLineageBytes
          }),
          // Every agent tool call passes the coding broker when one is attached; without it the
          // brokered-only operations are refused here as well as at spawn.
          toolExecutor: async (request) => {
            // A mission operation runs in the runner, never the executor, and only after the broker decided it.
            if (this.codingBroker) {
              return await this.codingBroker.executeAgentTool(request, async (brokered) => request.runInRunner && isMissionProxyOperation(brokered.operation)
                ? await request.runInRunner(brokered)
                : await this.executeAgentProxy(brokered));
            }
            if ((BROKERED_ONLY_PROXY_OPERATIONS as readonly string[]).includes(request.operation)) {
              throw new HarnessError('FORBIDDEN', `${request.operation} is available only to a coding workflow agent`, 403, false);
            }
            return await this.executeAgentProxy(request);
          },
          repositoryGuidance: async (request) => {
            const record = this.requireWorkspaceForAgent(request.ownerId, request.workspaceId);
            if (record.generation !== request.workspaceGeneration) {
              throw new HarnessError('EXPIRED', 'agent bootstrap lost its workspace fence', 410, false);
            }
            // Guidance comes from exactly one repository: the one the spawn selected, or the primary one.
            const view = request.repositoryId
              ? this.resolveRepositoryView(record, { repositoryId: request.repositoryId }, 'optional', 'agent_spawn').scoped
              : this.primaryRecordView(record);
            const guidance = await this.repositoryGuidance(view, request.signal);
            return view.repositoryScope ? { ...guidance, repositoryId: view.repositoryScope.id } : guidance;
          }
        })
      : undefined);
    this.instanceId = store.instanceId();
    this.store.reconcileRunningTasks(this.bootId, Date.now());
    this.store.reconcilePendingGitOperations(Date.now());
    this.operations = new OperationManager(this.store, this.bootId, {
      limits: {
        maxPerWorkspace: this.config.terminalMaxPerWorkspace,
        retainedBytes: this.config.terminalRetainedBytes,
        idleTimeoutMs: this.config.terminalIdleTimeoutMs,
        maxLifetimeMs: this.config.terminalMaxLifetimeMs
      }
    });
    this.operations.redactorProvider = (wsId) => this.getRedactor(wsId);
    this.repositoryCreator = new GitHubRepositoryCreator({
      config: this.config,
      installations: this.githubInstallations,
      idempotency: this.store,
      audit: (principalId, subjectId, details) => {
        try {
          this.metadata?.recordAudit(principalId, 'github.repository_create', 'github_repository', subjectId, 1, details);
        } catch { /* outcome audit persistence is best-effort */ }
      },
      refreshInstallation: this.githubBinding
        ? async (principalId, installationId) => {
            await this.githubBinding!.reconcile(principalId, this.installationReconcileAudit(principalId), installationId);
          }
        : undefined
    });
    this.repositoryLister = new GitHubRepositoryLister({
      config: this.config,
      installations: this.githubInstallations,
      reconcileInstallation: this.githubBinding
        ? async (principalId, installationId, deadline) => {
            await this.githubBinding!.reconcile(principalId, this.installationReconcileAudit(principalId), installationId, { deadline });
          }
        : undefined,
      discoverInstallation: this.githubBinding ? async (installationId, limits) => await this.githubBinding!.discoverInstallation(installationId, limits) : undefined,
      userAuthorization: (principalId) => {
        const record = readGitHubUserAuthorization(this.store.database, principalId);
        return record ? { status: record.status, generation: record.generation } : undefined;
      },
      bindingLifetime: this.githubBinding ? (installationId) => this.githubBinding!.bindingLifetime(installationId) : undefined,
      userRepositories: this.githubBinding?.userAuthorizations
        ? async (principalId, options) => await this.githubBinding!.userAuthorizations!.accessibleRepositories(principalId, options)
        : undefined
    });
    // A running terminal is active work: reads, input, and resizes refresh the lease (throttled by the
    // operation manager). `touch` keeps the existing wall-clock cap, so a terminal never outlives it.
    this.operations.onTerminalActivity = (wsId) => {
      const workspace = this.store.byId(wsId);
      if (workspace) this.touch(workspace);
    };
    this.operations.terminalWorkspaceLease = (wsId) => {
      const workspace = this.store.byId(wsId);
      return workspace ? { expiresAt: workspace.expiresAt, hardExpiresAt: workspace.hardExpiresAt } : undefined;
    };
    // Metadata only: terminal input and output bytes never reach the audit log.
    this.operations.onTerminalEnd = ({ ownerId, view }) => {
      const workspace = this.store.byId(view.workspaceId);
      if (!workspace) return;
      this.auditWorkspaceMutation(ownerId, 'terminal.closed', workspace, {
        terminalId: view.terminalId,
        workspaceId: view.workspaceId,
        status: view.status,
        reason: view.endReason ?? view.status,
        ...(view.exitCode !== undefined ? { exitCode: view.exitCode } : {})
      });
    };
    this.networkProfileManager = new NetworkProfileManager(this.config);
    this.repoCacheManager = new RepositoryCacheManager(this.config.repoCacheRoot, this.store, this.config.allowedGitHosts, this.config.executorImage, this.instanceId);
    const cacheRoot = this.config.toolkitCacheRoot || (this.config.jobsRoot && !this.config.jobsRoot.startsWith('/var/lib') ? join(this.config.jobsRoot, 'toolkit-cache') : '/var/lib/cloud-harness/cache/toolkits');
    const provNet = this.config.provisioningNetwork || 'cloud-harness-mcp_provisioning';
    this.toolkitCacheManager = new ToolkitCacheManager(cacheRoot, this.store);
    const proxyOpts = this.config.toolkitEgressProxy ? { toolkitEgressProxy: this.config.toolkitEgressProxy } : {};
    this.toolkitService = new ToolkitService({
      cacheManager: this.toolkitCacheManager,
      repoCacheManager: this.repoCacheManager,
      metadata: this.metadata,
      store: this.store,
      executorImage: this.config.executorImage,
      provisioningNetwork: provNet,
      allowedGitHosts: this.config.allowedGitHosts,
      instanceId: this.instanceId,
      enableToolkitCache: this.config.enableToolkitCache,
      toolkitNetworkPolicy: this.config.toolkitNetworkPolicy,
      agentkitRegistry: {
        registryUrl: this.config.agentkitRegistryUrl,
        credentialSecretName: this.config.agentkitRegistryCredentialSecret,
        keyId: this.config.agentkitRegistryKeyId,
        publicKey: this.config.agentkitRegistryPublicKey
      },
      ...proxyOpts
    });
    this.operations.onTaskStart = (wsId, timeoutMs) => {
      const rec = this.store.byId(wsId);
      if (rec) this.store.refreshMutationLock(rec.id, Date.now() + timeoutMs + 10_000, rec.generation);
    };
    this.operations.onTaskSettle = (wsId) => {
      const rec = this.store.byId(wsId);
      if (rec) this.store.clearMutationLock(rec.id, rec.generation);
    };
  }

  /**
   * Attaches the Decision Plane. Without it every failure keeps only its deterministic classification
   * and agent runs keep only the deterministic stuck-loop guard.
   */
  useDecisionPlane(plane: DecisionPlane): void {
    this.decisionPlane = plane;
    this.failureIntelligence = new FailureIntelligence(plane);
    this.agentFailureDiagnoses = new AgentFailureDiagnoses(this.failureIntelligence);
    this.supervisionAdvisor = new SupervisionAdvisor(plane);
  }

  /** Attaches the coding action broker; from then on every agent tool call of a coding workspace is brokered. */
  useCodingBroker(broker: CodingActionBroker): void {
    this.codingBroker = broker;
  }

  /** Attaches the owner approvals agents park on; without them a held agent tool call is only refused. */
  useAgentApprovals(approvals: AgentParkApprovals): void {
    this.agentApprovals = approvals;
  }

  /** Binds the approval feed `operation_wait({approvalId})` reads; it is built after this service. */
  useApprovalFeed(feed: ApprovalWaitFeed): void {
    this.approvalFeed = feed;
  }

  /**
   * Waits until the principal's approval leaves PENDING. Observes only: it never decides and never
   * extends the approval's deadline, and the result carries no digest, command or diff.
   */
  private async waitForApproval(ownerId: string, approvalId: string, timeoutMs: number): Promise<RunnerResponse> {
    const feed = this.approvalFeed;
    if (!feed) throw new HarnessError('UNAVAILABLE', 'approvals are not available on this instance', 503, false);
    const startTime = Date.now();
    for (;;) {
      const item = feed.get(ownerId, approvalId);
      if (!item) throw new HarnessError('NOT_FOUND', 'approval not found', 404, false);
      const data = {
        approvalId: item.approvalId,
        kind: item.kind,
        status: item.state,
        terminal: item.state !== 'PENDING',
        workspaceId: item.workspaceId,
        dashboardUrl: item.dashboardUrl,
        expiresAt: item.expiresAt,
        decidedAt: item.decidedAt
      };
      if (data.terminal) return { ok: true, message: `Approval ${item.state.toLowerCase()}`, data, truncated: false };
      if (Date.now() - startTime >= timeoutMs) return waitTimeout('Approval wait timed out', 'The approval is still waiting for an owner decision', startTime, timeoutMs, data);
      await new Promise((resolve) => setTimeout(resolve, OPERATION_WAIT_POLL_MS));
    }
  }

  /** What the Dashboard's agent launch dialog may offer on this instance; see `AgentManager.launchOptions`. */
  async agentLaunchOptions(): Promise<AgentLaunchOptions> {
    const manager = this.agentManager;
    if (!manager) throw new HarnessError('UNAVAILABLE', 'agent execution is not configured', 503, false);
    return await manager.launchOptions();
  }

  /**
   * Waits until the principal's agent is terminal or parked on an owner approval, following a
   * continuation to the agent that carries the work on.
   */
  private async waitForAgent(ownerId: string, agentId: string, timeoutMs: number): Promise<RunnerResponse> {
    const manager = this.agentManager;
    if (!manager) throw new HarnessError('UNAVAILABLE', 'agent execution is not configured', 503, false);
    const startTime = Date.now();
    for (;;) {
      const view = manager.waitView(ownerId, agentId);
      const data = {
        agentId: view.agentId,
        requestedAgentId: agentId,
        workspaceId: view.workspaceId,
        status: view.status,
        terminal: view.settled && view.status !== 'WAITING_FOR_HUMAN',
        ...(view.followed.length > 0 ? { followed: view.followed } : {}),
        ...(view.terminalReasonCode ? { terminalReasonCode: view.terminalReasonCode } : {}),
        ...(view.continuedBy ? { continuedBy: view.continuedBy } : {}),
        ...(view.pendingApprovalId ? { approvalId: view.pendingApprovalId, dashboardUrl: '/dashboard/approvals' as const } : {})
      };
      if (view.settled) {
        const message = view.status === 'WAITING_FOR_HUMAN' ? 'Agent is waiting for an owner approval' : `Agent ${view.status.toLowerCase()}`;
        return { ok: true, message, data, truncated: false };
      }
      if (Date.now() - startTime >= timeoutMs) return waitTimeout('Agent wait timed out', 'The agent is still working', startTime, timeoutMs, data);
      await new Promise((resolve) => setTimeout(resolve, OPERATION_WAIT_POLL_MS));
    }
  }

  /** Continues or fails the agent parked on an approval the owner decided or that expired. */
  async onAgentApprovalSettled(approvalId: string, state: string, expiry: string | null): Promise<void> {
    await this.agentManager?.onApprovalSettled(approvalId, state, expiry);
  }

  /** Attaches the recipe store (owned by the policy service); without it task_recipe is unavailable. */
  useTaskRecipes(store: TaskRecipeStore): void {
    this.taskRecipes = store;
  }

  /**
   * Whether the owner's approval of a task recipe pins exactly this manifest digest now; the Dashboard
   * may list a recipe in Project defaults only then. False when recipes are unavailable on this runner.
   */
  taskRecipeApproved(ownerId: string, repository: string, name: TaskRecipeName, manifestDigest: string): boolean {
    return this.taskRecipes?.pin(ownerId, repository, name)?.manifestDigest === manifestDigest;
  }

  /** Recipe pins and detection for the coding broker: detection reads the workspace's checkout root now. */
  codingRecipes(store: TaskRecipeStore): CodingRecipes {
    return {
      pins: store,
      detect: async (ownerId, workspaceId, signal) => {
        const record = this.store.byId(workspaceId);
        if (!record || record.ownerId !== ownerId || record.status !== 'ACTIVE') throw new HarnessError('NOT_FOUND', 'workspace not found', 404, false);
        return detectTaskRecipes(await this.readTaskRecipeManifests(record, signal));
      }
    };
  }

  /**
   * Reads the recipe manifests from a checkout root on the host, never following a link, and requires
   * them to match the checkout's HEAD commit. A manifest that exists but is a link, not a regular file or
   * over the size cap is unreadable and offers no recipe from its source (npm would still read such a
   * `.npmrc`). An uncommitted change to any readable manifest refuses detection with CONFLICT, so an owner
   * only ever reviews committed content.
   */
  private async readTaskRecipeManifests(record: WorkspaceRecord, signal?: AbortSignal): Promise<TaskRecipeManifests> {
    const root = await this.verifiedCheckoutPath(record);
    const read = async (name: string): Promise<Buffer | null | typeof UNREADABLE_MANIFEST | typeof DENIED_TO_RUNNER> => {
      const present = await lstat(join(root, name)).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw new HarnessError('UNAVAILABLE', `${name} could not be inspected`, 503, true);
      });
      if (!present) return null;
      try {
        return await readVerifiedWorkspaceFile(root, name, TASK_RECIPE_LIMITS.maxManifestBytes);
      } catch (error) {
        if (isRunnerPermissionDenied(error)) return DENIED_TO_RUNNER;
        if (error instanceof HarnessError) return UNREADABLE_MANIFEST;
        throw error;
      }
    };
    const names = [TASK_RECIPE_MANIFEST_FILES.packageJson, TASK_RECIPE_MANIFEST_FILES.npmrc, TASK_RECIPE_MANIFEST_FILES.makefile];
    const hostReads = await Promise.all(names.map(read));
    // A manifest the runner may not open (one the workspace tools wrote owner-only) is read as the
    // workspace user, under the same checks; anything that helper refuses stays unreadable.
    const denied = names.filter((_, index) => hostReads[index] === DENIED_TO_RUNNER);
    const helperReads = denied.length > 0
      ? await this.executorFiles().read({ workspaceId: record.id, workspacePath: record.workspacePath, checkoutPath: root, paths: denied, maxBytes: TASK_RECIPE_LIMITS.maxManifestBytes }, signal)
      : [];
    const [packageJson, npmrc, makefile] = hostReads.map((content, index) => {
      if (content !== DENIED_TO_RUNNER) return content;
      const read = helperReads.find((entry) => entry.path === names[index]);
      if (read?.status === 'ok' && read.content) return read.content;
      return read?.status === 'missing' ? null : UNREADABLE_MANIFEST;
    });
    const entries = new Set(await readdir(root));
    const working = new Map<string, Buffer | null>();
    names.forEach((name, index) => {
      const content = [packageJson, npmrc, makefile][index];
      if (content === null || Buffer.isBuffer(content)) working.set(name, content ?? null);
    });
    const head = await this.runCheckoutGit(record, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 8_192, signal);
    const commit = head.exitCode === 0 ? head.stdout.trim() : '';
    let committed = new Map<string, { mode: string; oid: string }>();
    if (commit !== '') {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new HarnessError('UNAVAILABLE', 'the checkout HEAD could not be read', 503, true);
      const tree = await this.runCheckoutGit(record, ['ls-tree', '-z', commit, '--', ...names], 65_536, signal);
      if (tree.exitCode !== 0 || tree.truncated) throw new HarnessError('UNAVAILABLE', 'the committed recipe manifests could not be read', 503, true);
      committed = parseCommittedManifests(tree.stdout);
    }
    const dirty = uncommittedManifests(working, committed);
    if (dirty.length > 0) {
      throw new HarnessError('CONFLICT', `project recipes read committed manifests only, and ${dirty.join(', ')} ${dirty.length === 1 ? 'has' : 'have'} uncommitted changes; commit or discard them first`, 409, false);
    }
    const text = (content: Buffer | null | typeof UNREADABLE_MANIFEST) => (Buffer.isBuffer(content) ? content.toString('utf8') : content);
    return {
      packageJson: text(packageJson ?? null),
      npmrc: text(npmrc ?? null),
      makefile: text(makefile ?? null),
      otherMakefile: TASK_RECIPE_MANIFEST_FILES.otherMakefiles.some((name) => entries.has(name)),
      ...(commit !== '' ? { commit } : {})
    };
  }

  /**
   * `task_recipe`: detects the checkout's recipes, records them as suggestions, and lists them or runs
   * one. A recipe runs only when the owner's approval pin matches the argv and manifest digest detected
   * now; anything else is OWNER_APPROVAL_REQUIRED and runs nothing. Approving happens on the Dashboard.
   */
  private async handleTaskRecipe(record: WorkspaceRecord, validated: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    const store = this.taskRecipes;
    if (!store) throw new HarnessError('UNAVAILABLE', 'project recipes are not available on this runner', 503, false);
    const repository = taskRecipeRepository(record.repositoryUrl);
    if (!repository) throw new HarnessError('NOT_SUPPORTED', 'project recipes are available for GitHub repositories only', 400, false);
    const candidates = detectTaskRecipes(await this.readTaskRecipeManifests(record, signal));
    store.observe(record.ownerId, repository, candidates);
    if (validated.action === 'list') {
      const { recipes, truncated } = store.list(record.ownerId, repository);
      return { ok: true, message: `Listed ${recipes.length} project recipe(s)`, data: { repository, recipes }, truncated };
    }
    const name = TaskRecipeNameSchema.parse(validated.name);
    const candidate = candidates.find((entry) => entry.name === name);
    if (!candidate) throw new HarnessError('NOT_FOUND', `the repository does not define a ${name} recipe`, 404, false);
    const pin = store.pin(record.ownerId, repository, name);
    const view = store.get(record.ownerId, repository, name);
    if (!pin || pin.manifestDigest !== candidate.manifestDigest || pin.argv.join('\0') !== candidate.argv.join('\0')) {
      const message = pin
        ? `the ${name} recipe changed since the owner approved it; the owner approves the new manifest on the Dashboard`
        : `the ${name} recipe has no owner approval; the owner approves it on the Dashboard`;
      return { ok: false, message, data: { repository, recipe: view }, error: { code: 'OWNER_APPROVAL_REQUIRED', message, retryable: false }, truncated: false };
    }
    // The recipe runs at the root of the checkout its manifests were read from (a scoped record roots the
    // executor at `repos/<alias>`), never at a directory the caller picks.
    const input = TOOL_SCHEMA_BY_NAME.exec_run.parse({
      argv: [...candidate.argv], cwd: '.', timeoutMs: validated.timeoutMs, maxOutputBytes: Math.min(validated.maxOutputBytes as number, this.config.maxOutputBytes)
    }) as Record<string, unknown>;
    const result = await this.handleExecRun(record, input, signal);
    await this.enforceActiveLimits(record);
    return { ...result, data: { ...(result.data as Record<string, unknown> | undefined), repository, recipe: { name, argv: candidate.argv, manifestDigest: candidate.manifestDigest } } };
  }

  /**
   * The active project a workspace belongs to: the project it was opened from, else the project of
   * its environment. Both come from runner state, never from a caller.
   */
  workspaceProject(ownerId: string, record: Pick<WorkspaceRecord, 'id' | 'environmentId'>): string | null {
    const bound = this.metadata?.projectDefaults.projectOfWorkspace(ownerId, record.id) ?? null;
    if (bound !== null) return bound;
    if (this.metadata?.projectDefaults.hasWorkspaceBinding(ownerId, record.id)) return null;
    return record.environmentId ? this.metadata?.activeProjectOfEnvironment(ownerId, record.environmentId) ?? null : null;
  }

  /**
   * The knowledge block for an agent of a workspace opened from a Project, read from the one
   * knowledge store: the project's own items, newest first, then the repository-scoped items of the
   * guided checkout (including copies of legacy repository memories). Each item passes the
   * workspace secret redactor before it is measured or placed.
   *
   * The block is composed in recency order first. Only when that order skipped or truncated an item,
   * so that a different order could change what fits, and with the `context-selection` Decision Plane
   * purpose and a task, are the items ranked by relevance to the task and the guided repository's
   * name and the block composed again in that order. Any Decision Plane failure, a cancelled spawn,
   * or the purpose being off keeps the recency order. Ranking only reorders: it never adds or drops
   * an item, and the bound, redaction and labels are unchanged.
   */
  async projectKnowledgeBlock(request: { ownerId: string; workspaceId: string; repositoryId?: string; maxBytes: number; task?: string; signal?: AbortSignal }): Promise<{ text: string; report: ProjectKnowledgeReport } | undefined> {
    const metadata = this.metadata;
    if (!metadata) return undefined;
    const record = this.store.byId(request.workspaceId);
    if (!record || record.ownerId !== request.ownerId) return undefined;
    const projectId = metadata.projectDefaults.projectOfWorkspace(request.ownerId, record.id);
    if (projectId === null) return undefined;
    const settings = metadata.projectDefaults.get(request.ownerId, projectId)?.defaults?.knowledge
      ?? { inject: true, maxBytes: PROJECT_DEFAULTS_LIMITS.knowledgeMaxBytes.default, suggestAfterRuns: true };
    if (!settings.inject) return undefined;
    const limit = Math.min(request.maxBytes, settings.maxBytes);
    const snippets: ProjectKnowledgeSnippet[] = this.store.knowledge.listItems({
      principalId: request.ownerId, scope: 'project', projectId, limit: PROJECT_DEFAULTS_LIMITS.knowledgeItems
    }).items.map((item) => ({ id: item.id, kind: item.kind, scope: 'project' as const, title: item.title, content: item.content }));
    const repositories = this.store.workspaceRepositories(record.id);
    const guided = request.repositoryId ? repositories.find((entry) => entry.id === request.repositoryId) : repositories.find((entry) => entry.primary);
    const repositoryKey = memoryRepositoryKey({ repositoryUrl: guided?.repositoryUrl ?? record.repositoryUrl });
    for (const item of this.store.knowledge.listItems({
      principalId: request.ownerId, scope: 'repository', repositoryKey, limit: PROJECT_DEFAULTS_LIMITS.repositoryKnowledgeItems
    }).items) {
      snippets.push({ id: item.id, kind: item.kind, scope: 'repository', title: item.title, content: item.content });
    }
    const redactor = this.getRedactor(record.id);
    const compose = (ordered: readonly ProjectKnowledgeSnippet[]) => composeProjectKnowledgeBlock(projectId, ordered, limit, (value) => redactor.sanitizeString(value));
    const recency = compose(snippets);
    // Everything fits whole (or nothing fits at all): no order can change the block, so nothing is sent.
    if (!recency || (recency.report.skipped === 0 && recency.report.injected.every((entry) => !entry.truncated))) {
      return recency ? { text: recency.text, report: { ...recency.report, order: 'recency' } } : undefined;
    }
    const ranked = await this.rankProjectKnowledge(request.ownerId, record.id, snippets, request.task, guided?.repositoryUrl ?? record.repositoryUrl, request.signal);
    if (ranked.order.order !== 'relevance') return { text: recency.text, report: { ...recency.report, ...ranked.order } };
    const block = compose(ranked.snippets);
    return block ? { text: block.text, report: { ...block.report, ...ranked.order } } : { text: recency.text, report: { ...recency.report, order: 'recency' } };
  }

  /**
   * Orders knowledge snippets by relevance to the task through the Decision Plane, or keeps them in
   * recency order. The provider sees the task, the repository's name (not its owner or host) and a
   * short text per snippet, each redacted whole with the workspace's secrets; snippet ids stay here.
   * Never throws, makes no call for a cancelled spawn, and waits at most the plane's own bounded call
   * timeout; the plane's per-owner rate limit applies, and a limited call keeps the recency order.
   */
  private async rankProjectKnowledge(
    ownerId: string,
    workspaceId: string,
    snippets: ProjectKnowledgeSnippet[],
    task: string | undefined,
    repositoryUrl: string | null | undefined,
    signal: AbortSignal | undefined
  ): Promise<{ snippets: ProjectKnowledgeSnippet[]; order: Pick<ProjectKnowledgeReport, 'order' | 'decisionId' | 'orderFallback'> }> {
    const recency = { snippets, order: { order: 'recency' as const } };
    const plane = this.decisionPlane;
    if (!plane || snippets.length < 2 || !task?.trim()) return recency;
    if (signal?.aborted) return { snippets, order: { order: 'recency', orderFallback: 'cancelled' } };
    try {
      const repositoryName = repositoryNameOf(repositoryUrl);
      const result = await selectContext(plane, {
        ownerId,
        task: `${repositoryName ? `Repository: ${repositoryName}\n` : ''}Task: ${task}`,
        candidates: snippets.map((snippet) => ({ id: snippet.id, text: `${snippet.scope} ${snippet.kind}: ${snippet.title}\n${snippet.content}` })),
        secrets: () => this.redactionSecrets(workspaceId),
        ...(signal ? { signal } : {})
      });
      if (!result.applied) return { snippets, order: { order: 'recency', ...(result.reason ? { orderFallback: result.reason } : {}) } };
      return { snippets: applyContextOrdering(snippets, (snippet) => snippet.id, result.ordering), order: { order: 'relevance', ...(result.decisionId ? { decisionId: result.decisionId } : {}) } };
    } catch {
      return { snippets, order: { order: 'recency', orderFallback: 'unexpected_response' } };
    }
  }

  /**
   * Offers an owner-reviewable "Save as Project Knowledge" suggestion after a notable run of a
   * project-bound workspace: a failed, timed-out, over-limit or interrupted run, or a run that
   * succeeded after failing tool calls. The text is built only from runner-recorded facts (the
   * terminal status and reason, failing tool names and error classes from the Agent Trace), with
   * secrets redacted; it never contains model output, and it becomes knowledge only when the owner
   * accepts it on the Dashboard.
   */
  recordKnowledgeSuggestion(record: AgentRecord): void {
    const metadata = this.metadata;
    if (!metadata) return;
    const projectId = metadata.projectDefaults.projectOfWorkspace(record.ownerId, record.workspaceId);
    if (projectId === null) return;
    if (metadata.projectDefaults.get(record.ownerId, projectId)?.defaults?.knowledge.suggestAfterRuns === false) return;
    const failedSpans = (this.traceStore?.spanRows(traceIdFor(record.id, record.generation), 2_000) ?? [])
      .filter((span) => span.kind === 'tool_call' && span.state === 'ERROR');
    const failure = ['FAILED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED'].includes(record.status);
    if (!failure && !(record.status === 'SUCCEEDED' && failedSpans.length > 0)) return;
    const redactor = this.getRedactor(record.workspaceId);
    const clean = (value: string, max: number): string => truncateUtf8Bytes(redactor.sanitizeString(redactTraceText(value)), max);
    const tools = new Map<string, { count: number; classes: Set<string> }>();
    for (const span of failedSpans) {
      const entry = tools.get(span.name) ?? { count: 0, classes: new Set<string>() };
      entry.count += 1;
      if (span.errorClass) entry.classes.add(span.errorClass);
      tools.set(span.name, entry);
    }
    const toolLines = [...tools.entries()].slice(0, 12)
      .map(([name, entry]) => `- ${name}: ${entry.count} failed call${entry.count === 1 ? '' : 's'}${entry.classes.size ? ` (${[...entry.classes].join(', ')})` : ''}`);
    const trigger = failure ? 'failure' as const : 'recovered' as const;
    const title = clean(failure
      ? `Runbook: agent run ended ${record.status}${toolLines.length ? ` after failing ${[...tools.keys()][0]}` : ''}`
      : `Runbook: recovered from failing ${[...tools.keys()].slice(0, 3).join(', ')}`, PROJECT_DEFAULTS_LIMITS.suggestionTitleBytes);
    const content = clean([
      `Agent ${record.id} generation ${record.generation} in workspace ${record.workspaceId} ended ${record.status}.`,
      record.terminalReason ? `Terminal reason: ${record.terminalReason}` : '',
      toolLines.length ? `Failing tool calls from the Agent Trace:\n${toolLines.join('\n')}` : '',
      'Edit this into the fix or the known workaround before saving it, so the next agent of this project starts with it.'
    ].filter(Boolean).join('\n\n'), PROJECT_DEFAULTS_LIMITS.suggestionContentBytes);
    metadata.projectDefaults.addSuggestion(record.ownerId, {
      projectId, workspaceId: record.workspaceId, agentId: record.id, generation: record.generation, trigger, title, content
    });
  }

  /** Launchable projects for `workspace_capabilities`: names, counts and the bound preset, never secrets. */
  private projectCapabilities(ownerId: string): ProjectCapabilitySummary[] | undefined {
    const metadata = this.metadata;
    if (!metadata) return undefined;
    return metadata.listProjects(ownerId).slice(0, PROJECT_DEFAULTS_LIMITS.capabilityProjects).map((project) => {
      let defaults: ProjectDefaults | null = null;
      try {
        defaults = metadata.projectDefaults.get(ownerId, project.id)?.defaults ?? null;
      } catch {
        defaults = null;
      }
      return {
        projectId: project.id,
        name: project.name,
        hasDefaults: defaults !== null,
        repositoryCount: defaults?.repositories?.length ?? (defaults?.repositoryUrl ? 1 : 0),
        environmentPinned: defaults?.environmentId !== undefined,
        preset: defaults?.preset ?? null,
        profileId: defaults?.profileId ?? null,
        ...(defaults?.recipes.length ? { recipes: defaults.recipes.map(({ repository, name }) => ({ repository, name })) } : {})
      };
    });
  }

  private projectCapabilityField(ownerId: string): { projects?: ProjectCapabilitySummary[] } {
    const projects = this.projectCapabilities(ownerId);
    return projects ? { projects } : {};
  }

  private knowledgeSuggestionCard(ownerId: string, agentId: string, generation: number): ProjectKnowledgeSuggestionCard | undefined {
    const suggestion = this.metadata?.projectDefaults.suggestionForAgent(ownerId, agentId, generation);
    if (!suggestion) return undefined;
    return {
      suggestionId: suggestion.suggestionId,
      projectId: suggestion.projectId,
      status: suggestion.status,
      trigger: suggestion.trigger,
      title: suggestion.title,
      reviewPath: `/dashboard/projects/${suggestion.projectId}`
    };
  }

  /**
   * `agent_spawn({projectId, ...})`: without a workspaceId it opens a workspace from the Project
   * defaults under a key derived from the spawn key (so a retried spawn reuses it); with one, the workspace must
   * belong to that project. The project preset, model profile and ship recipe
   * fill the fields the call omits, a caller field may only narrow them, and the preset is still
   * admitted against the owner policy by the coding broker. The workspace keeps the project network
   * profile only when agents can run on it: a `dependency-access` workspace hosts agents only when
   * the dependency bootstrap is wired, so otherwise it is narrowed to `network-none`.
   */
  private async spawnFromProject(ownerId: string, validated: Record<string, unknown>): Promise<RunnerResponse> {
    const projectId = validated.projectId as string;
    const record = this.metadata?.projectDefaults.get(ownerId, projectId);
    if (!record) throw new HarnessError('NOT_FOUND', 'project not found', 404, false);
    let targetWorkspace: WorkspaceRecord;
    let opened: ProjectLaunchSummary | undefined;
    if (validated.workspaceId !== undefined) {
      targetWorkspace = this.requireWorkspace(ownerId, validated.workspaceId as string, false, true);
      if (this.workspaceProject(ownerId, targetWorkspace) !== projectId) {
        throw new HarnessError('CONFLICT', 'the workspace does not belong to this project', 409, false);
      }
    } else {
      const openKey = `prj.${createHash('sha256').update(`${projectId}\0${String(validated.idempotencyKey)}`).digest('hex').slice(0, 48)}`;
      const network = this.agentManager?.hostsDependencyAccessAgents() === true ? {} : { networkProfile: 'network-none' };
      const result = await this.open(ownerId, { projectId, ...network, idempotencyKey: openKey });
      const workspace = this.store.byIdempotency(ownerId, openKey);
      if (workspace && (workspace.status === 'FAILED' || workspace.status === 'CLOSED')) {
        // The derived key replays this workspace, so retrying the same spawn key can never succeed.
        throw new HarnessError('CONFLICT', `the project workspace for this idempotency key is ${workspace.status}; retry with a new idempotencyKey`, 409, false);
      }
      if (!result.ok) {
        const error = result.error ?? { code: 'UNAVAILABLE' as const, message: 'the project workspace could not be opened', retryable: true };
        return { ...result, error };
      }
      if (!workspace || workspace.status !== 'ACTIVE') {
        throw new HarnessError('UNAVAILABLE', `the project workspace is ${workspace?.status ?? 'not ready'}`, 503, true);
      }
      targetWorkspace = workspace;
      opened = (result.data as { project?: ProjectLaunchSummary } | undefined)?.project;
    }
    let agentDefaults: ReturnType<typeof resolveProjectAgentDefaults>;
    try {
      agentDefaults = resolveProjectAgentDefaults(
        record.defaults, validated as Parameters<typeof resolveProjectAgentDefaults>[1], taskRecipeRepository(targetWorkspace.repositoryUrl)
      );
    } catch (error) {
      throw projectLaunchHarnessError(error);
    }
    const { applied, narrowed, recipes, ...fields } = agentDefaults;
    const spawnInput: Record<string, unknown> = { ...validated, ...fields, workspaceId: targetWorkspace.id };
    if (spawnInput.repositoryId !== undefined) this.resolveRepositoryView(targetWorkspace, spawnInput, 'optional', 'agent_spawn');
    // The digest-pinned recipes travel beside the caller input, never in it: a caller names recipes only.
    const response = await this.agentManager!.dispatch(ownerId, targetWorkspace, 'agent_spawn', spawnInput, recipes === undefined ? {} : { projectRecipes: recipes });
    const summary: ProjectLaunchSummary = {
      projectId,
      generation: record.generation,
      applied: [...new Set([...(opened?.applied ?? []), ...applied])],
      narrowed: [...new Set([...(opened?.narrowed ?? []), ...narrowed])],
      ...(recipes === undefined ? {} : { recipes: recipes.map((recipe) => recipe.name) })
    };
    return { ...response, data: { ...(response.data as Record<string, unknown> | undefined ?? {}), project: summary } };
  }

  /**
   * Workspace facts the coding broker reads: the live generation and the checkout count before each
   * action, and, when it admits a preset agent, the checkout's GitHub repository and the project the
   * workspace was opened from or the project of its environment. All of them come from the state and metadata stores, never from a caller.
   */
  codingWorkspaceFacts(): CodingWorkspaceFacts {
    return {
      generation: (workspaceId) => {
        const record = this.store.byId(workspaceId);
        return record && record.status === 'ACTIVE' ? record.generation : null;
      },
      repositoryCount: (workspaceId) => Math.max(1, this.store.workspaceRepositories(workspaceId).length),
      repository: (workspaceId) => {
        const record = this.store.byId(workspaceId);
        if (!record || record.status !== 'ACTIVE' || this.store.workspaceRepositories(workspaceId).length > 1) return null;
        return githubRepositoryOf(record.repositoryUrl);
      },
      project: (ownerId, workspaceId) => {
        const record = this.store.byId(workspaceId);
        if (!record || record.ownerId !== ownerId) return { state: 'unknown' };
        // A workspace opened from a Project is governed by that project's policy even without an
        // environment; a bound project that is gone is unknown, never "none".
        const bound = this.metadata?.projectDefaults.projectOfWorkspace(ownerId, record.id) ?? null;
        if (bound !== null) return { state: 'active', projectId: bound };
        if (this.metadata?.projectDefaults.hasWorkspaceBinding(ownerId, record.id)) return { state: 'unknown' };
        if (!record.environmentId) return { state: 'none' };
        const projectId = this.metadata?.activeProjectOfEnvironment(ownerId, record.environmentId) ?? null;
        return projectId === null ? { state: 'unknown' } : { state: 'active', projectId };
      }
    };
  }

  /**
   * Installs a coding workspace's admitted npm lockfile in a one-shot `dependency-access` container (see
   * `agent-governance/install-executor.ts`). Only the coding engine calls this, after the gate allowed
   * every locked package of the lockfile whose SHA-256 it passes; the install refuses any other bytes.
   * The workspace's own network profile is not touched.
   */
  async installCodingDependencies(ownerId: string, workspaceId: string, lockfileSha256: string, signal?: AbortSignal): Promise<InstallResult> {
    if (!this.config.agentCodingPackageInstallEnabled) {
      throw new HarnessError('FORBIDDEN', 'coding package installs are disabled on this instance', 403, false);
    }
    const record = this.store.byId(workspaceId);
    if (!record || record.ownerId !== ownerId || record.status !== 'ACTIVE') throw new HarnessError('NOT_FOUND', 'workspace not found', 404, false);
    if (record.repositoryScope || this.store.workspaceRepositories(workspaceId).length > 1) {
      return { ok: false, code: 'CODING_INSTALL_FAILED', exitCode: null, output: 'installs need a single, unscoped checkout' };
    }
    if (!/^[a-f0-9]{64}$/u.test(lockfileSha256)) throw new HarnessError('INVALID_INPUT', 'the admitted lockfile digest is invalid', 400, false);
    return await this.lockfileInstaller().install({
      workspaceId: record.id, workspacePath: record.workspacePath,
      admit: (lockfile) => {
        if (createHash('sha256').update(lockfile).digest('hex') !== lockfileSha256) {
          throw new HarnessError('CONFLICT', `${NPM_LOCKFILE} changed after it was admitted`, 409, false);
        }
      }
    }, signal);
  }

  private lockfileInstaller(): LockfileInstallExecutor {
    return new LockfileInstallExecutor({
      image: this.config.executorImage,
      instanceId: this.instanceId,
      network: this.networkProfileManager,
      registry: DEFAULT_NPM_REGISTRY
    });
  }

  /**
   * Both phases of an agent's dependency bootstrap on a dependency-access workspace (docs/adr/0012).
   *
   * Phase one installs the checkout's npm lockfile, admitted first (registry tarballs with sha512 integrity
   * only), with `npm ci --ignore-scripts` in a one-shot helper on the attested dependency-access path. The
   * helper gets the checkout and nothing else: no secret, token or env file. An unattested egress path
   * fails with DEPENDENCY_EGRESS_UNAVAILABLE; a refused lockfile or a failed install fails the agent, also
   * in `auto` mode, which skips only a checkout with no lockfile at all.
   *
   * Phase two hands the checkout to the network-disabled tool sandbox and starts it now, so an agent never
   * begins without one.
   */
  private async prepareAgentDependencies(request: {
    ownerId: string; workspaceId: string; workspaceGeneration: number; mode: AgentDependencyBootstrap;
    reuseInstall: boolean; signal: AbortSignal;
  }): Promise<AgentDependencyBootstrapReport> {
    const record = this.requireAgentBootstrapFence(request);
    if (record.networkProfile !== 'dependency-access') {
      throw new HarnessError('CONFLICT', 'the dependency bootstrap runs only on a dependency-access workspace', 409, false);
    }
    // Attested before anything else, so an unattested egress path always fails closed with
    // DEPENDENCY_EGRESS_UNAVAILABLE and never reaches the lockfile, a helper or the sandbox.
    await this.networkProfileManager.ensureProfileReady('dependency-access');
    const report = await this.sharedAgentInstall(record, request.mode, request.reuseInstall, request.signal);
    const current = this.requireAgentBootstrapFence(request);
    await this.ensureAgentSandbox(current);
    return report;
  }

  /**
   * Phase one, at most once at a time per workspace. A running agent's install is reused rather than
   * replaced under its tool calls, and a spawn that arrives while another spawn installs waits for it and
   * reuses its result; it installs itself only when that install failed.
   */
  private async sharedAgentInstall(
    record: WorkspaceRecord, mode: AgentDependencyBootstrap, reuseInstall: boolean, signal: AbortSignal
  ): Promise<AgentDependencyBootstrapReport> {
    if (mode === 'none') return { outcome: 'skipped', reason: 'not requested' };
    if (reuseInstall) return { outcome: 'skipped', reason: 'another agent of this workspace is running; reusing its install' };
    const inFlight = this.agentInstalls.get(record.id);
    if (inFlight) {
      const reused = await inFlight.then(() => true, () => false);
      if (reused) return { outcome: 'skipped', reason: 'reused the install of a concurrent agent spawn' };
      if (signal.aborted) throw new HarnessError('UNAVAILABLE', 'dependency install was aborted', 503, true);
      return await this.sharedAgentInstall(record, mode, false, signal);
    }
    const task = this.installAgentLockfile(record, mode, signal);
    const tracked = task.finally(() => {
      if (this.agentInstalls.get(record.id) === tracked) this.agentInstalls.delete(record.id);
    });
    this.agentInstalls.set(record.id, tracked);
    return await tracked;
  }

  /**
   * Removes an idle dependency-access workspace's tool sandbox. A spawn that is creating one keeps it, and
   * `stillIdle` is asked again right before the removal, so an agent that became active meanwhile keeps it.
   */
  private async releaseAgentSandbox(request: { ownerId: string; workspaceId: string; workspaceGeneration: number; stillIdle?: () => boolean }): Promise<void> {
    const record = this.store.byId(request.workspaceId);
    if (!record || record.ownerId !== request.ownerId || record.generation !== request.workspaceGeneration) return;
    if (record.networkProfile !== 'dependency-access' || this.agentSandboxes.creating(record.id)) return;
    await this.agentSandboxes.release(record.id, request.stillIdle ?? (() => true));
  }

  private requireAgentBootstrapFence(request: { ownerId: string; workspaceId: string; workspaceGeneration: number }): WorkspaceRecord {
    const record = this.requireWorkspaceForAgent(request.ownerId, request.workspaceId);
    if (record.generation !== request.workspaceGeneration) {
      throw new HarnessError('EXPIRED', 'agent bootstrap lost its workspace fence', 410, false);
    }
    return record;
  }

  private async installAgentLockfile(record: WorkspaceRecord, mode: AgentDependencyBootstrap, signal: AbortSignal): Promise<AgentDependencyBootstrapReport> {
    if (mode === 'none') return { outcome: 'skipped', reason: 'not requested' };
    if (record.repositoryScope || this.store.workspaceRepositories(record.id).length > 1) {
      if (mode === 'lockfile') throw new HarnessError('CONFLICT', 'the lockfile bootstrap needs a workspace with a single checkout', 409, false);
      return { outcome: 'skipped', reason: 'multi-repository workspace' };
    }
    const root = await this.verifiedCheckoutPath(record);
    // npm prefers a shrinkwrap over package-lock.json, so its entries would bypass the lockfile admission.
    const shrinkwrap = await lstat(join(root, NPM_SHRINKWRAP)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw new HarnessError('UNAVAILABLE', `${NPM_SHRINKWRAP} could not be inspected`, 503, true);
    });
    if (shrinkwrap) {
      throw new HarnessError('CONFLICT', `${NPM_SHRINKWRAP} is not supported by the dependency bootstrap; remove it or pass dependencyBootstrap "none"`, 409, false);
    }
    const present = await lstat(join(root, NPM_LOCKFILE)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw new HarnessError('UNAVAILABLE', `${NPM_LOCKFILE} could not be inspected`, 503, true);
    });
    if (!present) {
      if (mode === 'lockfile') throw new HarnessError('CONFLICT', `dependencyBootstrap "lockfile" needs ${NPM_LOCKFILE} at the checkout root`, 409, false);
      return { outcome: 'skipped', reason: `no ${NPM_LOCKFILE}` };
    }
    // The install helper copies the lockfile out of the checkout as the executor user (files the workspace
    // tools wrote are owner-only, so the runner may not read them in place) into a stage only the helpers
    // mount, and installs exactly the bytes admitted here.
    let packages = 0;
    const admit = (lockfile: Buffer) => {
      const admission = admitNpmLockfile(lockfile.toString('utf8'), [DEFAULT_NPM_REGISTRY]);
      if (!admission.ok) throw new HarnessError('CONFLICT', `${NPM_LOCKFILE} was refused: ${admission.reason}`, 409, false);
      packages = admission.packages.length;
    };
    // The helper mounts the tree read-write, so a repository change may neither run nor start meanwhile.
    const releaseTreeWriter = this.claimTreeWriter(record);
    let result: InstallResult;
    try {
      result = await this.lockfileInstaller().install({ workspaceId: record.id, workspacePath: record.workspacePath, admit }, signal);
    } catch (error) {
      if (error instanceof HarnessError && error.code !== 'CONFLICT' && error.code !== 'DEPENDENCY_EGRESS_UNAVAILABLE' && error.code !== 'UNAVAILABLE') {
        throw new HarnessError('CONFLICT', `${NPM_LOCKFILE} was refused: ${error.message}`, 409, false);
      }
      throw error;
    } finally {
      releaseTreeWriter();
    }
    if (!result.ok) {
      const output = this.getRedactor(record.id).sanitizeString(result.output).slice(-1_000);
      if (result.code === 'LOCKFILE_REFUSED') throw new HarnessError('CONFLICT', `${NPM_LOCKFILE} was refused: ${output.trim() || 'it could not be copied'}`, 409, false);
      throw new HarnessError('UNAVAILABLE', `npm ci exited with ${result.exitCode ?? 'no status'}${output ? `: ${output}` : ''}`, 502, false);
    }
    return { outcome: 'installed', packages };
  }

  /**
   * The running network-disabled tool sandbox of a dependency-access workspace, created on first use and
   * whenever the generation changed. Refused while the workspace tree is paused or frozen for a change.
   */
  private async ensureAgentSandbox(record: WorkspaceRecord): Promise<string> {
    if (this.pausedExecutors.has(record.id) || this.frozenTrees.has(record.id)) {
      throw new HarnessError('CONFLICT', 'the workspace tree is paused for a repository change or Git transfer; retry shortly', 409, true);
    }
    return await this.agentSandboxes.ensure(record.id, record.generation, async () => await this.agentSandboxSpec(record));
  }

  private async agentSandboxSpec(record: WorkspaceRecord): Promise<AgentSandboxSpec> {
    const repositoryPath = join(record.workspacePath, 'repo');
    if (!(await stat(repositoryPath).then((entry) => entry.isDirectory(), () => false))) {
      throw new HarnessError('EXPIRED', 'workspace repository data is no longer retained on disk', 410, false);
    }
    const { toolsPath, ownerSkillsPath } = await this.provisionMountDirectories(record);
    const packageProfile = this.config.packagesEnabled === true
      ? this.packages.profileFor(record.ownerId, record.id)
      : { mounts: [], binDirs: [] };
    return {
      workspaceId: record.id,
      generation: record.generation,
      image: this.config.executorImage,
      repositoryPath,
      toolsPath,
      ownerSkillsPath,
      readOnlyMounts: [
        ...(this.config.builtinSkillsRoot ? [{ source: this.config.builtinSkillsRoot, target: '/opt/cloud-harness/skills' }] : []),
        ...packageProfile.mounts
      ],
      // The executor's fixed environment, without its env file: no runtime secret reaches an agent command.
      env: [
        'HOME=/tmp/cloud-harness-home',
        'GIT_CONFIG_NOSYSTEM=1',
        'XDG_CONFIG_HOME=/tmp/cloud-harness-home/.config',
        'XDG_CACHE_HOME=/var/cache/harness',
        'XDG_DATA_HOME=/opt/user-tools/data',
        'NPM_CONFIG_PREFIX=/opt/user-tools',
        'NPM_CONFIG_CACHE=/var/cache/harness/npm',
        'UV_CACHE_DIR=/var/cache/harness/uv',
        'BUN_INSTALL=/opt/user-tools/bun',
        'PNPM_HOME=/opt/user-tools/pnpm',
        'UV_TOOL_BIN_DIR=/opt/user-tools/bin',
        `PATH=${withManagedBins(EXECUTOR_PATH, packageProfile.binDirs)}`,
        ...(packageProfile.binDirs.length > 0 ? [`CLOUD_HARNESS_MANAGED_PATH=${packageProfile.binDirs.join(':')}`] : [])
      ]
    };
  }

  /**
   * Runs one read-only Git inspection in a coding checkout for the coding engine (see
   * `agent-governance/coding-git.ts`): owner-scoped, ACTIVE only, and a fixed subcommand allow-list.
   * Every read runs in a fresh, unprivileged helper container with the checkout mounted read-only, never
   * through `docker exec` into the executor, so no process the agent left running there can observe or
   * steer it. System and global configuration, replace refs (including a repository's own
   * core.useReplaceRefs), grafts, hooks, fsmonitor, pagers, path quoting and relative diff listings are
   * off, and the Git directory and work tree are named explicitly so a checkout's core.worktree cannot
   * move them. This is a defence in depth: what is published is decided on the transfer clone (see
   * `remotePush`). Output is capped and the cap is reported.
   */
  async runCodingGit(ownerId: string, workspaceId: string, args: readonly string[], signal?: AbortSignal): Promise<{ exitCode: number; stdout: string; truncated: boolean }> {
    if (!CODING_GIT_SUBCOMMANDS.has(args[0] ?? '')) throw new HarnessError('FORBIDDEN', 'git subcommand is not inspectable', 403, false);
    const record = this.store.byId(workspaceId);
    if (!record || record.ownerId !== ownerId || record.status !== 'ACTIVE') throw new HarnessError('NOT_FOUND', 'workspace not found', 404, false);
    const helperName = `chm-cg-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
    try {
      const result = await runDocker([
        'run', '--rm', '--pull', 'never', '--name', helperName,
        '--label', 'cloud-harness.role=coding-git-inspect', '--label', 'cloud-harness.ephemeral=true',
        '--label', `cloud-harness.instance=${this.instanceId}`, '--label', `cloud-harness.workspace=${record.id}`,
        '--network', 'none', '--user', '10001:10001', '--read-only',
        '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=16m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '64', '--memory', '256m', '--memory-swap', '256m', '--cpus', '1',
        ...CODING_GIT_ENV.flatMap((entry) => ['--env', entry]),
        '--volume', `${record.workspacePath}/repo:/workspace:ro`,
        '--workdir', checkoutContainerPath(record),
        '--entrypoint', CODING_GIT_BINARY,
        this.config.executorImage,
        ...CODING_GIT_ARGS, ...args
      ], { timeoutMs: 60_000, maxBytes: CODING_GIT_MAX_BYTES, ...(signal ? { signal } : {}) });
      return { exitCode: result.exitCode, stdout: result.stdout, truncated: result.truncated };
    } finally {
      await removeContainer(helperName);
    }
  }

  /**
   * The base-branch protection an auto-merge of a policy-governed run is checked against: whether the
   * branch is protected and which status checks it requires, from classic protection and rulesets. It is
   * runner-internal (no tool serves it) and read with the same brokered GitHub App credentials as
   * github_read; nothing reaches the executor.
   */
  async readBranchProtection(ownerId: string, workspaceId: string, branch: string, signal?: AbortSignal): Promise<RunnerResponse> {
    if (!/^[A-Za-z0-9._/-]{1,255}$/u.test(branch) || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.includes('..')) {
      throw new HarnessError('INVALID_INPUT', 'branch must be a branch name', 400, false);
    }
    const record = this.store.byId(workspaceId);
    if (!record || record.ownerId !== ownerId || record.status !== 'ACTIVE') throw new HarnessError('NOT_FOUND', 'workspace not found', 404, false);
    const { result } = await this.runBrokeredGitHubAction(workspaceBrokerTarget(record), 'branch_protection_get', [branch], signal);
    return result;
  }

  /**
   * The workspace and owner secret values. It is named separately from the redactor because the
   * suggestion engine has to name both value sources explicitly: these are the workspace secrets, and a
   * provider credential does not travel through this path.
   */
  redactionSecrets(workspaceId: string): Record<string, string> {
    const record = this.store.byId(workspaceId);
    if (!record) return {};
    const values: Record<string, string> = {};
    const snapshotResult = this.store.getSecretSnapshot(workspaceId);
    if (snapshotResult.initialized) {
      for (const item of snapshotResult.secrets) {
        values[item.name] = this.metadata?.decryptEnvelope(record.ownerId, item.environmentId, item.name, item.version, item.envelope) ?? '';
      }
    } else if (record.environmentId) {
      Object.assign(values, this.metadata?.environmentValues(record.ownerId, record.environmentId) ?? {});
    }
    // The fallback credential is defense-in-depth: it is never placed in the
    // executor environment, but a helper or command that echoes it must still
    // not reach a client result.
    const fallbackToken = resolveGitHubFallbackToken({
      config: this.config,
      principalId: record.ownerId,
      metadata: this.metadata
    });
    // A reserved name, so a workspace secret called GH_TOKEN (the token the executor really holds)
    // keeps its own entry and both values stay redacted.
    if (fallbackToken) values['CLOUD_HARNESS_GITHUB_FALLBACK_TOKEN'] = fallbackToken;
    return values;
  }

  private getRedactor(workspaceId: string): SecretSnapshotRedactor {
    const cached = this.redactorCache.get(workspaceId);
    if (cached) return cached;
    const redactor = new SecretSnapshotRedactor(this.redactionSecrets(workspaceId));
    this.redactorCache.set(workspaceId, redactor);
    return redactor;
  }

  /**
   * Removes secrets from memory text before it is copied into knowledge: every secret value of the
   * owner's active environments, every active global secret value, the GitHub fallback credential,
   * the workspace's own snapshot for a workspace memory, and credential-shaped patterns. The owner
   * redactor is cached and rebuilt only when an environment, environment secret or global secret
   * reference changes (its id, version, generation or state) or the fallback credential changes, so
   * a memories_* write does not decrypt every secret again.
   */
  private memoryCopyCleaner(ownerId: string): MemoryMirrorCleaner {
    const ownerRedactor = this.ownerMemoryRedactor(ownerId);
    return (memory) => {
      const workspace = memory.scope === 'workspace' && memory.workspaceId && this.store.byId(memory.workspaceId)?.ownerId === ownerId
        ? this.getRedactor(memory.workspaceId)
        : undefined;
      return (text) => redactSecretPatterns(workspace ? workspace.sanitizeString(ownerRedactor.sanitizeString(text)) : ownerRedactor.sanitizeString(text));
    };
  }

  private ownerMemoryRedactor(ownerId: string): SecretSnapshotRedactor {
    const metadata = this.metadata;
    const environments = metadata
      ? metadata.listProjects(ownerId).flatMap((project) => metadata.listEnvironments(ownerId, project.id))
      : [];
    const globals = metadata?.listGlobalSecrets(ownerId) ?? [];
    const fallbackToken = resolveGitHubFallbackToken({ config: this.config, principalId: ownerId, metadata });
    const fingerprint = createHash('sha256').update(JSON.stringify([
      environments.map((environment) => [
        environment.id, environment.generation,
        (metadata?.listSecretReferences(ownerId, environment.id) ?? []).map((secret) => [secret.id, secret.version, secret.generation, secret.state])
      ]),
      globals.map((secret) => [secret.id, secret.version, secret.generation, secret.state]),
      fallbackToken ? createHash('sha256').update(fallbackToken).digest('hex') : null
    ])).digest('hex');
    const cached = this.ownerMemoryRedactorCache.get(ownerId);
    if (cached?.fingerprint === fingerprint) return cached.redactor;
    const values: Record<string, string> = {};
    for (const environment of environments) {
      for (const [name, value] of Object.entries(metadata?.environmentValues(ownerId, environment.id) ?? {})) {
        values[`${environment.id}:${name}`] = value;
      }
    }
    for (const secret of globals) {
      const value = metadata?.globalSecretValue(ownerId, secret.name);
      if (value) values[`global:${secret.name}`] = value;
    }
    if (fallbackToken) values['CLOUD_HARNESS_GITHUB_FALLBACK_TOKEN'] = fallbackToken;
    const redactor = new SecretSnapshotRedactor(values);
    this.ownerMemoryRedactorCache.set(ownerId, { fingerprint, redactor });
    return redactor;
  }

  /**
   * The memories_* alias's request to keep the knowledge copy current inside the memory write's
   * transaction. A cleaner that cannot be built retires the copy rather than copying unredacted text.
   */
  private memoryCopyOption(ownerId: string, memory: Pick<MemoryMirrorSource, 'scope' | 'workspaceId'>): MemoryCopyOption {
    try {
      return { clean: this.memoryCopyCleaner(ownerId)(memory) };
    } catch {
      return { clean: null };
    }
  }

  /**
   * Copies every principal's legacy memories that have no current knowledge copy, in bounded
   * batches, once at runner start, so agent admission (which reads only knowledge) keeps every
   * repository note after the upgrade without waiting for the owner. Each copy goes through the same
   * redaction as the Dashboard copy, copies the owner deleted stay deleted, and a failure never
   * stops startup: the Dashboard copy reports what is left. An unredacted schema v10 copy that
   * cannot be rewritten (a conflict, a skip, or a redactor that cannot be built) is retired.
   */
  copyPendingMemoriesToKnowledge(): void {
    const now = Date.now();
    let principals: string[];
    try {
      principals = this.store.knowledge.principalsWithMemories(now);
    } catch {
      return;
    }
    for (const principalId of principals) {
      try {
        if (this.store.knowledge.pendingMemoryCopies(principalId, now) === 0) continue;
        const cleaner = this.memoryCopyCleaner(principalId);
        let cursor: string | undefined;
        do {
          const result = this.store.knowledge.migrateMemories({
            principalId, dryRun: false, limit: KNOWLEDGE_MEMORY_MIGRATION_LIMITS.maxBatch, ...(cursor ? { cursor } : {}), cleaner
          });
          cursor = result.nextCursor;
        } while (cursor);
      } catch {
        // Left for the owner's Dashboard copy, which reports the notes it cannot copy. An unredacted
        // v10 copy is not left readable meanwhile: it is retired, failing closed.
        try {
          this.store.knowledge.retireUnrewrittenImportedCopies(principalId, Date.now());
        } catch {
          // Startup never stops on the copy.
        }
      }
    }
  }

  /**
   * The owner-initiated, bounded and idempotent copy of legacy memories into knowledge, from the
   * Dashboard. Source memories are never deleted or changed.
   */
  migrateMemoriesToKnowledge(ownerId: string, input: KnowledgeMemoryMigrationInput): KnowledgeMemoryMigrationResult {
    return this.store.knowledge.migrateMemories({
      principalId: ownerId,
      dryRun: input.dryRun,
      limit: input.limit,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      cleaner: this.memoryCopyCleaner(ownerId)
    });
  }

  /**
   * A workspace reaches repository-scoped knowledge only of its own checkouts (the primary and any
   * added repository), as list and search already do: an item of another repository answers
   * NOT_FOUND, the same as an unknown id. Unknown ids are left to the store, which answers as before.
   */
  private requireKnowledgeFromRepository(ownerId: string, record: WorkspaceRecord, ids: readonly string[]): void {
    const keys = this.workspaceRepositoryKeys(record);
    for (const id of ids) {
      const scope = this.store.knowledge.itemRepositoryScope(ownerId, id);
      if (scope && scope.repositoryKey !== null && !keys.has(scope.repositoryKey)) {
        throw new HarnessError('NOT_FOUND', 'knowledge item not found', 404, false);
      }
    }
  }

  private workspaceRepositoryKeys(record: WorkspaceRecord): Set<string> {
    return new Set([record.repositoryUrl, ...this.store.workspaceRepositories(record.id).map((entry) => entry.repositoryUrl)]
      .filter((url): url is string => typeof url === 'string' && url.length > 0)
      .map((repositoryUrl) => memoryRepositoryKey({ repositoryUrl })));
  }

  private requireArtifacts(): ArtifactStore {
    if (!this.artifacts) throw new HarnessError('UNAVAILABLE', 'artifact store is unavailable', 503);
    return this.artifacts;
  }
  private async runLifecycleHooks(
    record: WorkspaceRecord,
    event: 'pre_commit' | 'post_commit' | 'post_checkout' | 'on_workspace_open',
    signal?: AbortSignal
  ): Promise<void> {
    // A scoped record (one checkout of a multi-repository workspace) runs only the activations bound to
    // that repository; activations of another repository never apply, even with an identical manifest.
    const activations = this.store.getActiveHookActivations(record.ownerId, record.id, record.repositoryScope?.id);
    const act = activations.find((a) => a.event === event);
    if (!act) return;

    let listRes: RunnerResponse;
    try {
      listRes = await this.runWorker(record, 'hooks_list', { event }, signal);
    } catch {
      return;
    }
    if (!listRes.ok || !listRes.data || typeof listRes.data !== 'object') return;
    const manifestSha = (listRes.data as Record<string, unknown>).manifestSha256;
    if (manifestSha !== act.manifestSha256) {
      return;
    }

    const hooks = ((listRes.data as Record<string, unknown>).hooks || []) as Array<{ name: string; failurePolicy?: string }>;
    for (const h of hooks) {
      let runRes: RunnerResponse;
      try {
        runRes = await this.runWorker(record, 'hooks_run', {
          name: h.name,
          expectedManifestSha256: act.manifestSha256
        }, signal);
      } catch (err: unknown) {
        if (event === 'pre_commit' && h.failurePolicy === 'block') {
          throw new HarnessError('HOOK_FAILED', `pre_commit hook "${h.name}" failed: ${err instanceof Error ? err.message : String(err)}`, 400, false);
        }
        continue;
      }
      if (!runRes.ok) {
        if (event === 'pre_commit' && h.failurePolicy === 'block') {
          throw new HarnessError('HOOK_FAILED', `pre_commit hook "${h.name}" failed: ${runRes.message}`, 400, false);
        }
      }
    }
  }

  /**
   * Returns the workspaces startup could not reconcile; each is already closed or held for recovery,
   * so the caller only reports them.
   */
  async start(): Promise<StartupReconcileFailure[]> {
    if (isMultiPrincipal(this.config.authMode)) {
      const legacyOwners = this.store.legacyWorkspaceOwnerIds();
      if (legacyOwners.length > 0 && !this.config.legacyPrincipalMapping) {
        throw new Error(`${this.config.authMode} mode requires an exact legacy principal mapping before startup`);
      }
      if (this.config.legacyPrincipalMapping) this.store.applyLegacyPrincipalMapping(this.config.legacyPrincipalMapping);
      this.store.applyPrincipalRelinks(this.config.principalRelinks ?? [], (database, result) => {
        if (!this.metadata) throw new Error('principal relink audit store is unavailable');
        this.metadata.recordAuditInTransaction(
          database,
          result.principalId,
          'principal.relinked',
          'principal',
          result.principalId,
          1,
          { oldIssuer: result.oldIssuer, newIssuer: result.newIssuer }
        );
      });
    }
    await mkdir(this.config.jobsRoot, { recursive: true, mode: 0o700 });
    const failures: StartupReconcileFailure[] = [];
    for (const record of this.store.active()) {
      try {
        await this.reconcileRetainedWorkspace(record);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failures.push({ workspaceId: record.id, reason });
        if (error instanceof HarnessError && error.code === 'EXPIRED') {
          // The checkout is gone, so there is nothing to recover; close it like a missing executor.
          await this.closeRecord(record, `executor reconciliation failed during startup: ${reason}`).catch(() => undefined);
        } else {
          await this.holdForRecovery(record, `executor reconciliation failed during startup: ${reason}`);
        }
      }
    }
    await this.toolkitCacheManager.reconcileStartup().catch(() => undefined);
    await this.reconcileContainers(failures);
    // After leftover containers are gone, so no builder can still be writing below the packages root.
    if (this.config.packagesEnabled === true) await this.packages.reconcileStartup();
    await this.reconcileJobDirectories();
    // Before any agent launches, so admission finds the knowledge copies of older memories.
    this.copyPendingMemoriesToKnowledge();
    await this.agentManager?.start();
    this.reaper = setInterval(() => {
      if (this.reaperRunning || this.reaperPaused) return;
      this.reaperRunning = true;
      void this.reapExpired().catch(() => undefined).finally(() => { this.reaperRunning = false; });
    }, this.config.reaperIntervalSeconds * 1_000);
    this.reaper.unref();
    return failures;
  }

  /**
   * Brings one retained workspace back to a usable executor after a runner restart. A failure here
   * belongs to this workspace alone; the caller holds it for recovery so startup finishes for the rest.
   */
  private async reconcileRetainedWorkspace(record: WorkspaceRecord): Promise<void> {
    if (record.status === 'NETWORK_QUARANTINED') {
      if (record.containerName) {
        try {
          await removeContainer(record.containerName);
          this.store.update(record.id, { containerName: null });
        } catch {
          // retain record.containerName for retry
        }
      }
      return;
    }
    if (record.status === 'CREATING') await this.closeAtStartup(record, 'runner restarted during workspace creation', false);
    else if (!record.containerName || !(await inspectContainer(record.containerName))) await this.closeAtStartup(record, 'executor missing during startup reconciliation', true);
    else {
      const inspection = await inspectContainer(record.containerName);
      const hostConfig = inspection?.HostConfig as { NetworkMode?: string } | undefined;
      const expectedNetwork = record.networkProfile === 'network-none' ? 'none' : (this.config.dependencyNetworkName ?? 'cloud-harness-dependency-access');
      if (hostConfig?.NetworkMode !== expectedNetwork) {
        await removeContainer(record.containerName).catch(() => undefined);
        if (record.networkProfile === 'dependency-access') {
          const readiness = await this.confirmedFirewallAttestation(Date.now());
          if (!readiness.ok) {
            this.store.update(record.id, { containerName: null, status: 'NETWORK_QUARANTINED', error: `dependency-access network unavailable: ${readiness.reason}` });
            return;
          }
        }
        await this.ensureActiveExecutor(record);
        return;
      }
      if (record.networkProfile === 'dependency-access') {
        const readiness = await this.confirmedFirewallAttestation(Date.now());
        if (!readiness.ok) {
          await removeContainer(record.containerName).catch(() => undefined);
          this.store.update(record.id, { containerName: null, status: 'NETWORK_QUARANTINED', error: `dependency-access network unavailable: ${readiness.reason}` });
          return;
        }
      }
      // A runner that stopped mid-pause leaves the executor paused; resume it before the restart.
      if (inspection) await this.resumeLeftoverPause(record, inspection);
      const restarted = await runDocker(['restart', record.containerName], { timeoutMs: 30_000, maxBytes: 65_536 });
      if (restarted.exitCode !== 0) {
        // A container that will not restart is replaced; the checkout lives on the host, not in it.
        await removeContainer(record.containerName).catch(() => undefined);
        await this.ensureActiveExecutor({ ...record, containerName: null });
      }
    }
  }

  /**
   * Moves a workspace whose executor could not be reconciled into the recoverable state an idle expiry
   * leaves, so its checkout is kept and `workspace_recover` rebuilds the executor. Any other state
   * (closed, quarantined, or already demoted by a failed close) is left as it is.
   */
  private async holdForRecovery(record: WorkspaceRecord, reason: string): Promise<void> {
    const current = this.store.byId(record.id);
    if (!current || current.status !== 'ACTIVE' || !this.store.claimForReaping(current.id, current.generation, true)) return;
    const claimed = this.store.byId(current.id)!;
    if (claimed.containerName) await removeContainer(claimed.containerName).catch(() => undefined);
    this.markExpiredRecoverable(claimed, Date.now(), reason);
  }

  /**
   * Managed toolbox packages: plans, durable applies, releases, and the per-workspace mount profiles.
   * Built on first use so a runner with managed packages off never validates their paths.
   */
  get packages(): PackageService {
    if (!this.packageService) {
      const builder = new PackageBuilder({
        executorImage: this.config.executorImage,
        instanceId: this.instanceId,
        packagesRoot: this.config.packagesRoot,
        provisioningNetwork: this.config.provisioningNetwork || 'cloud-harness-mcp_provisioning',
        proxy: this.config.toolkitEgressProxy,
        planTimeoutMs: this.config.packagesBuildTimeoutMs
      });
      this.packageService = new PackageService({
        database: this.store.database,
        config: this.config,
        builder,
        ...(this.metadata ? { audit: this.metadata.recordAuditInTransaction.bind(this.metadata) } : {}),
        instanceId: this.instanceId,
        workspaces: databaseWorkspaceDirectory(this.store.database, new PackageStore(this.store.database))
      });
    }
    return this.packageService;
  }

  beginShutdown(): void {
    this.agentManager?.fence();
  }

  /**
   * Suspends or resumes the periodic reaper tick. A host-side test that mutates iptables directly
   * cannot otherwise keep the reaper from attesting a half-applied ruleset and fencing a healthy
   * workspace for drift it is about to repair itself. Attestation inside `workspace_open` and every
   * other call path stays active, so quarantine on genuine drift is unchanged; only the background
   * tick is held. A pass already running is allowed to finish.
   */
  setReaperPaused(paused: boolean): void {
    this.reaperPaused = paused;
  }

  async stop(): Promise<void> {
    this.beginShutdown();
    clearInterval(this.reaper);
    // Running wall-TTL captures and the drain captures share one bounded phase beside the agent stop.
    await Promise.all([this.shutdownCheckpoints(), this.agentManager?.stop()]);
    await this.packageService?.shutdown();
  }
  /**
   * Removes managed containers no active workspace owns. A workspace executor that Docker will not remove is
   * reported and left for the next startup (a fixed-name rebuild also removes it first) instead of aborting this
   * one. Ephemeral helpers stay strict: package startup cleanup relies on every builder being gone.
   */
  private async reconcileContainers(failures: StartupReconcileFailure[]): Promise<void> {
    const managed = await runDocker([
      'ps', '-a', '--filter', 'label=cloud-harness.managed=true',
      '--filter', `label=cloud-harness.instance=${this.instanceId}`,
      '--format', '{{.Names}}\t{{.Label "cloud-harness.workspace"}}'
    ], { timeoutMs: 30_000, maxBytes: 1_048_576 });
    if (managed.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'Docker container inventory failed', 503, true);
    for (const line of managed.stdout.split('\n').filter(Boolean)) {
      const [name, workspaceId] = line.split('\t');
      if (!name) continue;
      const record = workspaceId ? this.store.byId(workspaceId) : undefined;
      if (record && activeStatus.has(record.status) && record.containerName === name) continue;
      try {
        await removeContainer(name);
      } catch (error) {
        failures.push({ workspaceId: workspaceId || name, reason: `leftover container ${name} could not be removed: ${error instanceof Error ? error.message : String(error)}` });
      }
    }

    const helpers = await runDocker([
      'ps', '-a', '--filter', 'label=cloud-harness.ephemeral=true',
      '--filter', `label=cloud-harness.instance=${this.instanceId}`, '--format', '{{.Names}}'
    ], { timeoutMs: 30_000, maxBytes: 1_048_576 });
    if (helpers.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'Docker clone-helper inventory failed', 503, true);
    for (const name of helpers.stdout.split('\n').filter(Boolean)) await removeContainer(name);
  }

  private async reconcileJobDirectories(): Promise<void> {
    for (const entry of await readdir(this.config.jobsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^ws_[A-Za-z0-9_-]{20,80}$/.test(entry.name)) continue;
      const record = this.store.byId(entry.name);
      if (!record || (!activeStatus.has(record.status) && record.status !== 'EXPIRED_RECOVERABLE')) {
        await this.safeRemovePath(join(this.config.jobsRoot, entry.name));
      } else {
        // A leftover only costs disk until the workspace closes, so a failed sweep does not block startup.
        await this.removeLeftoverStaging(record, join(this.config.jobsRoot, entry.name)).catch((error: unknown) => {
          console.warn('[runner] leftover workspace staging cleanup failed', record.id, error instanceof Error ? error.message : String(error));
        });
      }
    }
  }

  /**
   * Removes the clone and Git-transfer staging directories a runner that stopped mid-call left in a retained
   * workspace. Runs at startup after every helper container is gone, and touches only real directories that
   * sit directly in the workspace's canonical directory and match the exact staging name.
   */
  private async removeLeftoverStaging(record: WorkspaceRecord, workspaceDirectory: string): Promise<void> {
    if (resolve(record.workspacePath) !== resolve(workspaceDirectory)) return;
    for (const entry of await readdir(workspaceDirectory, { withFileTypes: true })) {
      if (!WORKSPACE_STAGING_DIRECTORY.test(entry.name)) continue;
      const path = join(workspaceDirectory, entry.name);
      const stats = await lstat(path).catch(() => undefined);
      if (!stats?.isDirectory() || stats.isSymbolicLink()) continue;
      await this.safeRemovePath(path);
    }
  }

  /**
   * The runner-configured per-principal limit. The `??` fallback mirrors the
   * existing `dependencyNetworkName` pattern and exists because several tests
   * build partial `RunnerConfig` literals; production values always come from the
   * validated schema. Admission passes this to the store, which applies a
   * Dashboard override inside its own transaction.
   */
  private configuredActiveWorkspaceLimit(): number {
    return this.config.maxActiveWorkspacesPerOwner ?? DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER;
  }

  /** Concurrent counted workspaces this owner may hold now: the Dashboard override, else the runner value. */
  private activeWorkspaceLimit(): number {
    return this.store.effectiveActiveWorkspaceLimit(this.configuredActiveWorkspaceLimit());
  }

  /** The runner-configured lifecycle values a cleared Dashboard override falls back to. */
  private runnerLifecycleValues(): Record<WorkspaceLifecycleSettingName, number> {
    return {
      maxActiveWorkspacesPerOwner: this.configuredActiveWorkspaceLimit(),
      idleTtlSeconds: this.config.idleTtlSeconds,
      wallTtlSeconds: this.config.wallTtlSeconds,
      // An unset ceiling equals the default lifetime, so a request can never exceed what the instance grants.
      maxWallTtlSeconds: this.config.maxWallTtlSeconds ?? this.config.wallTtlSeconds,
      recoverableGraceSeconds: this.config.recoverableGraceSeconds ?? DEFAULT_RECOVERABLE_GRACE_SECONDS
    };
  }

  /** The lifecycle policy a workspace opened now receives: each Dashboard override, else the runner value. */
  private effectiveLifecyclePolicy(overrides: WorkspaceLifecycleOverrides = this.store.getWorkspaceLifecycleOverrides()): Record<WorkspaceLifecycleSettingName, number> {
    const runner = this.runnerLifecycleValues();
    const wallTtlSeconds = overrides.wallTtlSeconds ?? runner.wallTtlSeconds;
    return {
      maxActiveWorkspacesPerOwner: overrides.maxActiveWorkspacesPerOwner ?? runner.maxActiveWorkspacesPerOwner,
      idleTtlSeconds: overrides.idleTtlSeconds ?? runner.idleTtlSeconds,
      wallTtlSeconds,
      // The ceiling never falls below the default lifetime: a raised default without a configured ceiling
      // still grants the default, and the settings write refuses an explicit ceiling below it.
      maxWallTtlSeconds: Math.max(overrides.maxWallTtlSeconds ?? this.config.maxWallTtlSeconds ?? wallTtlSeconds, wallTtlSeconds),
      recoverableGraceSeconds: overrides.recoverableGraceSeconds ?? runner.recoverableGraceSeconds
    };
  }

  /** The lifetime limits the next workspace_open receives, so a caller can check them before opening. */
  private workspaceLifetimeCapability(): WorkspaceLifetimeCapability {
    const policy = this.effectiveLifecyclePolicy();
    return {
      defaultLifetimeSeconds: policy.wallTtlSeconds,
      maxWorkspaceLifetimeSeconds: policy.maxWallTtlSeconds,
      minLifetimeSeconds: WORKSPACE_LIFECYCLE_BOUNDS.maxWallTtlSeconds.min,
      defaultIdleTtlSeconds: policy.idleTtlSeconds
    };
  }

  /** The idle timeout this workspace was opened with; a row from before the snapshot uses the runner value. */
  private idleTtlSecondsFor(record: WorkspaceRecord): number {
    return record.idleTtlSeconds ?? this.config.idleTtlSeconds;
  }

  /** The recoverable grace this workspace was opened with; a row from before the snapshot keeps the former hour. */
  private recoverableGraceSecondsFor(record: WorkspaceRecord): number {
    return record.recoverableGraceSeconds ?? DEFAULT_RECOVERABLE_GRACE_SECONDS;
  }

  /**
   * Finishes an expiry claimed with `claimForExpiry`: the executor is already gone, the slot is released,
   * and the recoverable window opens from the expiry itself rather than from the last tool activity.
   */
  private markExpiredRecoverable(claimed: WorkspaceRecord, now: number, error?: string): WorkspaceRecord | undefined {
    // An expired workspace hosts no agent; its tool sandbox goes with the executor (startup reconciliation
    // removes one this misses).
    void this.agentSandboxes.remove(claimed.id).catch(() => undefined);
    return this.store.updateFenced(claimed.id, claimed.generation, ['REAPING'], {
      status: 'EXPIRED_RECOVERABLE',
      containerName: null,
      ...(error ? { error } : {}),
      lastActivityAt: now,
      expiredAt: now,
      recoverableUntil: now + this.recoverableGraceSecondsFor(claimed) * 1_000
    });
  }

  /** The window a failed close leaves before the reaper tries again, so a failing close is not retried every pass. */
  private failedCloseWindow(claimed: WorkspaceRecord, now: number): Pick<WorkspaceRecord, 'expiredAt' | 'recoverableUntil'> {
    return { expiredAt: claimed.expiredAt ?? now, recoverableUntil: now + AUTO_CLOSE_RETRY_MS };
  }

  /**
   * The remedy deliberately omits "wait for one to expire":
   * `NETWORK_QUARANTINED` and `REAPING` records are counted but no sweep ever
   * expires them, so `workspace_close` is the only remedy that always works.
   */
  private activeWorkspaceLimitError(active: number, limit: number): HarnessError {
    return new HarnessError(
      'LIMIT_EXCEEDED',
      `active workspace limit reached: ${active} active of a maximum ${limit}; close a workspace with workspace_close before opening another`,
      429,
      true
    );
  }

  private async ensureCapacity(ownerId: string): Promise<void> {
    this.heartbeatLiveWork(this.store.list(ownerId));
    const list = this.store.list(ownerId);
    const active = list.filter((record) => activeStatus.has(record.status));
    const now = Date.now();
    for (const record of active) {
      if (record.status === 'ACTIVE' && (record.expiresAt <= now || record.hardExpiresAt <= now)) {
        const claimed = this.store.claimForExpiry(record.id, record.generation);
        if (claimed) {
          this.operations.stopWorkspaceTerminals(claimed.id, 'workspace expired');
          if (claimed.containerName) {
            await removeContainer(claimed.containerName).catch(() => undefined);
          }
          this.markExpiredRecoverable(claimed, now);
          if (claimed.hardExpiresAt <= now) this.startCheckpoint({ ...claimed, containerName: null }, 'expiry');
        }
      }
    }
    const remainingActive = this.store.list(ownerId).filter((record) => countedStatus.has(record.status));
    const limit = this.activeWorkspaceLimit();
    if (remainingActive.length >= limit) {
      throw this.activeWorkspaceLimitError(remainingActive.length, limit);
    }
    const info = await statfs(this.config.jobsRoot);
    const freeBytes = Number(info.bavail) * Number(info.bsize);
    if (freeBytes < this.config.minFreeBytes) throw new HarnessError('LIMIT_EXCEEDED', 'host free-space reserve would be violated', 507, true);
  }

  private async workspaceBytes(record: WorkspaceRecord): Promise<number | undefined> {
    let result;
    if (record.containerName) {
      result = await runDocker(
        ['exec', record.containerName, '/usr/bin/du', '-sb', '--apparent-size', '/workspace', '/opt/user-tools', '/var/cache/harness'],
        { timeoutMs: 30_000, maxBytes: 8_192 }
      );
    }
    if (!result || result.exitCode !== 0) {
      const helperName = `chm-size-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
      try {
        result = await runDocker([
          'run', '--rm', '--pull', 'never', '--name', helperName,
          '--label', 'cloud-harness.role=size-helper', '--label', 'cloud-harness.ephemeral=true',
          '--label', `cloud-harness.instance=${this.instanceId}`, '--label', `cloud-harness.workspace=${record.id}`,
          '--network', 'none', '--user', '0:0', '--read-only',
          '--pids-limit', '32', '--memory', '128m', '--memory-swap', '128m', '--cpus', '0.25',
          '--volume', `${record.workspacePath}:/target:ro`, '--entrypoint', '/usr/bin/du', this.config.executorImage,
          '-sb', '--apparent-size', '/target'
        ], { timeoutMs: 30_000, maxBytes: 8_192 });
      } finally {
        await removeContainer(helperName);
      }
    }
    if (result.exitCode !== 0) return undefined;
    const lines = result.stdout.trim().split('\n');
    let totalBytes = 0;
    for (const line of lines) {
      const bytes = Number(line.trim().split(/\s+/, 1)[0]);
      if (Number.isSafeInteger(bytes) && bytes >= 0) {
        totalBytes += bytes;
      }
    }
    return totalBytes >= 0 ? totalBytes : undefined;
  }

  private async resourceViolation(record: WorkspaceRecord): Promise<string | undefined> {
    const bytes = await this.workspaceBytes(record);
    if (bytes === undefined) {
      throw new HarnessError('UNAVAILABLE', 'workspace size could not be measured safely', 503, true);
    }
    if (bytes > this.config.maxWorkspaceBytes) return 'workspace soft size ceiling exceeded';
    const info = await statfs(this.config.jobsRoot);
    const freeBytes = Number(info.bavail) * Number(info.bsize);
    return freeBytes < this.config.minFreeBytes ? 'host free-space reserve violated' : undefined;
  }

  private async enforceActiveLimits(record: WorkspaceRecord): Promise<void> {
    const violation = await this.resourceViolation(record);
    if (!violation) return;
    await this.closeRecord(record, violation);
    throw new HarnessError('LIMIT_EXCEEDED', `${violation}; workspace was closed`, 507, false);
  }

  /** The idle deadline after activity at `activityAt`, never past the hard deadline fixed at open. */
  private expiry(record: Pick<WorkspaceRecord, 'hardExpiresAt' | 'idleTtlSeconds'>, activityAt: number): number {
    return Math.min(record.hardExpiresAt, activityAt + (record.idleTtlSeconds ?? this.config.idleTtlSeconds) * 1_000);
  }

  /**
   * Clones into the record's checkout, or into `destination` (a host path and its `/job` path) when given.
   * A retry removes the failed attempt host-side, so a destination must be a directory the executor cannot
   * reach; the default checkout path qualifies only while no executor runs yet (open).
   */
  private async clone(
    record: WorkspaceRecord,
    repositoryUrl: URL,
    ref?: string,
    historySpec = '',
    destination?: { hostPath: string; jobPath: string },
    pinCommit?: string
  ): Promise<string> {
    const jobPath = record.workspacePath;
    const repositoryPath = destination?.hostPath ?? checkoutHostPath(record);
    const helperName = `chm-clone-${record.id.slice(3, 15)}${record.repositoryScope ? `-${record.repositoryScope.alias}` : ''}`;
    await mkdir(jobPath, { recursive: true, mode: 0o700 });
    await chmod(jobPath, 0o777);

    const decision = await this.resolveRepositoryCredential(record.ownerId, repositoryUrl, 'read');
    // An App mint failure that no other credential covered is raised, as it always was.
    if (!decision.credential && decision.mintError !== undefined) throw decision.mintError;
    let credential = decision.credential;
    // The user lane found nothing that applies to this owner: no credential is used, and none is tried later.
    const ownerUnreachable = decision.ownerUnreachable === true;
    let repositoryToken = credential?.token;
    let credentialSource: GitHubCredentialSource = credential?.source ?? 'none';
    let appMintError: unknown = credential?.appMintError;
    // Every credential this clone used, a user token before and after a refresh included: the helper's
    // output is cleaned of all of them before it can reach an error.
    const usedTokens: string[] = [];
    let cachePathForVolume: string | undefined;
    if (this.config.enableRepoCache) {
      try {
        const cacheResult = await this.repoCacheManager.acquireCacheMirror(record.ownerId, record.repositoryUrl, credential?.token);
        if (cacheResult.isReady) {
          cachePathForVolume = cacheResult.cachePath;
        }
      } catch { /* fallback to direct clone */ }
    }

    const buildArgs = (cachePath?: string) => [
      'run', '-i', '--rm', '--pull', 'never', '--name', helperName,
      '--label', 'cloud-harness.role=clone-helper', '--label', 'cloud-harness.ephemeral=true',
      '--label', `cloud-harness.instance=${this.instanceId}`,
      '--label', `cloud-harness.workspace=${record.id}`, '--network', 'bridge', '--user', '10001:10001',
      '--read-only', '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=64m', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--memory', '512m', '--memory-swap', '512m', '--cpus', '1',
      '--env', 'HOME=/tmp/cloud-harness-home', '--env', 'GIT_CONFIG_NOSYSTEM=1', '--env', 'GIT_TERMINAL_PROMPT=0',
      // Passed by environment so an older helper ignores it; the caller verifies HEAD afterwards.
      ...(pinCommit ? ['--env', `CLOUD_HARNESS_PIN_COMMIT=${pinCommit}`] : []),
      '--volume', `${jobPath}:/job`,
      ...(cachePath ? ['--volume', `${cachePath}:/job/cache:ro`] : []),
      '--entrypoint', '/opt/harness/clone-helper.sh', this.config.executorImage,
      record.repositoryUrl, destination?.jobPath ?? checkoutJobPath(record), ref ?? '', cachePath ? '/job/cache' : '', historySpec
    ];

    const runClone = async (token: string | undefined, cachePath?: string) => {
      if (token) usedTokens.push(token);
      try {
        const output = await runDocker(buildArgs(cachePath), { stdin: `${token ?? ''}\n`, timeoutMs: 120_000, maxBytes: this.config.maxOutputBytes });
        return { ...output, stdout: redactCredentials(output.stdout, usedTokens), stderr: redactCredentials(output.stderr, usedTokens) };
      } finally {
        await removeContainer(helperName);
      }
    };

    let result = await runClone(repositoryToken, cachePathForVolume);
    if (result.exitCode !== 0 && cachePathForVolume) {
      // Fallback to independent clone without cache
      await this.safeRemovePath(repositoryPath);
      result = await runClone(repositoryToken, undefined);
    }
    if (result.exitCode !== 0 && credential?.source === 'github-user' && isGitHubCredentialRejection(`${result.stderr}\n${result.stdout}`)) {
      // GitHub rejected the user token itself (401): it expired, or a refresh rotated it. The user lane
      // recovers with its own token, once. It never switches to another credential.
      credential = await this.recoverUserCredential(record.ownerId, credential);
      await this.safeRemovePath(repositoryPath);
      repositoryToken = credential.token;
      result = await runClone(repositoryToken, undefined);
    }
    // The user token lane is final: a refused user token is never retried with an App token, and a user
    // whose owner is unreachable never reaches for one either.
    if (result.exitCode !== 0 && credentialSource !== 'github-app' && credentialSource !== 'github-user' && !ownerUnreachable) {
      // A fallback (or missing) credential failed: the principal's GitHub App
      // grant may simply be stale, so reconcile once and retry with an App token.
      let refreshedToken: string | undefined;
      try {
        refreshedToken = await this.refreshRepositoryToken(record.ownerId, repositoryUrl);
      } catch (error) {
        appMintError = error;
      }
      if (refreshedToken) {
        await this.safeRemovePath(repositoryPath);
        repositoryToken = refreshedToken;
        credentialSource = 'github-app';
        result = await runClone(repositoryToken, undefined);
      }
    }
    if (result.exitCode !== 0) {
      if (credentialSource === 'github-user' && isGitHubSamlRefusal(`${result.stderr}\n${result.stdout}`)) {
        throw githubSamlRefusal(this.repositoryOwner(repositoryUrl));
      }
      const appNote = appMintError !== undefined && credentialSource !== 'github-app'
        ? ` [GitHub App token unavailable: ${appMintError instanceof Error ? appMintError.message : 'mint failed'}]`
        : '';
      const userNote = ownerUnreachable
        ? ` [your connected GitHub user cannot reach a GitHub App installation of ${this.repositoryOwner(repositoryUrl)}; no credential was used]`
        : '';
      throw new HarnessError(
        'UNAVAILABLE',
        `repository clone failed (credential: ${credentialSource})${appNote}${userNote}: ${result.stderr || result.stdout}`.slice(0, 2_000),
        502,
        true
      );
    }
    return repositoryPath;
  }
  private async refreshRepositoryToken(ownerId: string, repositoryUrl: URL, permission: 'read' | 'write' = 'read'): Promise<string | undefined> {
    if (!isMultiPrincipal(this.config.authMode)) return undefined;
    if (!this.githubInstallations || !this.githubBinding || !this.config.githubApp) return undefined;
    if (repositoryUrl.hostname.toLowerCase() !== 'github.com') return undefined;
    const repositoryOwner = repositoryUrl.pathname.replace(/^\/+/, '').split('/')[0]?.toLowerCase();
    const installation = this.githubInstallations.listInstallations(ownerId).find((candidate) =>
      candidate.status !== 'uninstalled' && candidate.accountLogin.toLowerCase() === repositoryOwner
    );
    if (!installation) return undefined;
    await this.githubBinding.reconcile(ownerId, this.installationReconcileAudit(ownerId), installation.installationId);
    return await mintPrincipalRepositoryToken({
      config: this.config,
      principalId: ownerId,
      repositoryUrl,
      installations: this.githubInstallations,
      requiredPermission: permission
    });
  }

  /** Audit hook for installation records rewritten by a reconcile with GitHub. */
  private installationReconcileAudit(ownerId: string): ((record: GitHubInstallationRecord) => void) | undefined {
    return this.metadata
      ? (record: GitHubInstallationRecord) => this.metadata!.recordAuditInTransaction(
          this.store.database,
          ownerId,
          record.status === 'uninstalled' ? 'github.uninstalled' : 'github.reconciled',
          'github_installation',
          record.installationId,
          record.generation,
          { status: record.status }
        )
      : undefined;
  }

  private async provisionMountDirectories(record: WorkspaceRecord): Promise<{ toolsPath: string; cachePath: string; ownerSkillsPath: string }> {
    const jobPath = record.workspacePath;
    const toolsPath = join(jobPath, 'tools');
    const cachePath = join(jobPath, 'cache');
    const ownerSkillsPath = join(jobPath, 'toolkit-projection', 'owner-skills');
    await mkdir(toolsPath, { recursive: true, mode: 0o755 });
    await mkdir(cachePath, { recursive: true, mode: 0o755 });
    await mkdir(ownerSkillsPath, { recursive: true, mode: 0o755 });
    try {
      await chown(toolsPath, 10001, 10001);
      await chown(cachePath, 10001, 10001);
      await chown(ownerSkillsPath, 10001, 10001);
      await chmod(toolsPath, 0o755);
      await chmod(cachePath, 0o755);
      await chmod(ownerSkillsPath, 0o755);
    } catch {
      const helperName = `chm-chown-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
      try {
        const result = await runDocker([
          'run', '--rm', '--pull', 'never', '--name', helperName,
          '--label', 'cloud-harness.role=chown-helper', '--label', 'cloud-harness.ephemeral=true',
          '--label', `cloud-harness.instance=${this.instanceId}`, '--label', `cloud-harness.workspace=${record.id}`,
          '--network', 'none', '--user', '0:0',
          '--volume', `${jobPath}:/job`,
          '--entrypoint', '/bin/sh', this.config.executorImage,
          '-c', 'mkdir -p /job/tools /job/cache /job/toolkit-projection/owner-skills && chown -R 10001:10001 /job/tools /job/cache /job/toolkit-projection/owner-skills && chmod -R 0755 /job/tools /job/cache /job/toolkit-projection/owner-skills'
        ], { timeoutMs: 30_000, maxBytes: 8_192 });
        if (result.exitCode !== 0) {
          throw new HarnessError('UNAVAILABLE', `mount directory provisioning failed: ${result.stderr || result.stdout}`.slice(0, 2_000), 502, true);
        }
      } finally {
        await removeContainer(helperName);
      }
    }
    return { toolsPath, cachePath, ownerSkillsPath };
  }

  private async createExecutor(record: WorkspaceRecord, repositoryPath: string, environment: Record<string, string> = {}): Promise<string> {
    const name = `cloud-harness-ws-${record.id.slice(3, 19).toLowerCase()}`;
    await removeContainer(name).catch(() => undefined);
    const { toolsPath, cachePath, ownerSkillsPath } = await this.provisionMountDirectories(record);
    // Recorded as the workspace's profile; later binding changes apply only when the executor is recreated.
    const packageProfile = this.config.packagesEnabled === true
      ? this.packages.profileFor(record.ownerId, record.id)
      : { mounts: [], binDirs: [] };
    const envEntries = Object.entries(environment);
    const envFilePath = join(record.workspacePath, `.env.injected-${randomBytes(6).toString('hex')}`);
    let useEnvFile = false;
    if (envEntries.length > 0) {
      const content = envEntries.map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
      await writeFile(envFilePath, content, { mode: 0o600, encoding: 'utf8' });
      useEnvFile = true;
    }
    try {
      await this.networkProfileManager.ensureProfileReady(record.networkProfile);
      const networkArgs = this.networkProfileManager.dockerLaunchArgs(record.networkProfile);
      const args = [
        'create', '--name', name,
        '--label', 'cloud-harness.managed=true', '--label', `cloud-harness.instance=${this.instanceId}`,
        '--label', `cloud-harness.workspace=${record.id}`,
        ...EXECUTOR_HARDENING_ARGS, '--workdir', '/workspace',
        ...networkArgs,
        '--volume', `${repositoryPath}:/workspace:rw`,
        '--volume', `${toolsPath}:/opt/user-tools:rw`,
        '--volume', `${cachePath}:/var/cache/harness:rw`,
        '--volume', `${ownerSkillsPath}:/opt/cloud-harness/owner-skills:ro`,
        ...builtinSkillsMountArgs(this.config.builtinSkillsRoot),
        ...packageProfile.mounts.flatMap((mount) => ['--volume', `${mount.source}:${mount.target}:ro`]),
        '--env', 'HOME=/tmp/cloud-harness-home',
        '--env', 'GIT_CONFIG_NOSYSTEM=1',
        '--env', 'XDG_CONFIG_HOME=/tmp/cloud-harness-home/.config',
        '--env', 'XDG_CACHE_HOME=/var/cache/harness',
        '--env', 'XDG_DATA_HOME=/opt/user-tools/data',
        '--env', 'NPM_CONFIG_PREFIX=/opt/user-tools',
        '--env', 'NPM_CONFIG_CACHE=/var/cache/harness/npm',
        '--env', 'UV_CACHE_DIR=/var/cache/harness/uv',
        '--env', 'BUN_INSTALL=/opt/user-tools/bun',
        '--env', 'PNPM_HOME=/opt/user-tools/pnpm',
        '--env', 'UV_TOOL_BIN_DIR=/opt/user-tools/bin',
        '--env', `PATH=${withManagedBins(EXECUTOR_PATH, packageProfile.binDirs)}`,
        ...managedPathEnvArgs(packageProfile.binDirs),
        ...(useEnvFile ? ['--env-file', envFilePath] : []),
        this.config.executorImage
      ];
      const created = await runDocker(args, { timeoutMs: 30_000 });
      if (created.exitCode !== 0) throw new HarnessError('UNAVAILABLE', `executor creation failed: ${created.stderr}`.slice(0, 2_000), 502, true);
      const started = await runDocker(['start', name], { timeoutMs: 30_000 });
      if (started.exitCode !== 0) {
        await removeContainer(name);
        throw new HarnessError('UNAVAILABLE', `executor start failed: ${started.stderr}`.slice(0, 2_000), 502, true);
      }
      return name;
    } finally {
      if (useEnvFile) {
        await rm(envFilePath, { force: true }).catch(() => undefined);
      }
    }
  }

  private async ensureActiveExecutor(record: WorkspaceRecord): Promise<WorkspaceRecord> {
    // A pause or tree freeze this runner holds must outlive the change it protects; resuming, restarting, or
    // rebuilding the executor in that window would let workspace processes write into a verified tree.
    if (this.pausedExecutors.has(record.id) || this.frozenTrees.has(record.id)) {
      throw new HarnessError('CONFLICT', 'the executor is paused for a repository change or Git transfer; retry shortly', 409, true);
    }
    // The repair spans several awaits, so it is claimed for its whole run: a pause or freeze that began after
    // the check above would otherwise freeze a container this repair then replaces with a running one.
    if (this.repairingExecutors.has(record.id)) {
      throw new HarnessError('CONFLICT', 'the executor is already being recovered; retry shortly', 409, true);
    }
    this.repairingExecutors.add(record.id);
    try {
      return await this.repairExecutor(record);
    } finally {
      this.repairingExecutors.delete(record.id);
    }
  }

  private async repairExecutor(record: WorkspaceRecord): Promise<WorkspaceRecord> {
    // Dependency-access requires a fresh attestation before reuse; a quarantined
    // record must never resume its existing container. Force removal and rebuild
    // through createExecutor (which re-attests) instead of reusing a container
    // that may sit behind a drifted firewall.
    const mustRebuild = record.networkProfile === 'dependency-access' || record.status === 'NETWORK_QUARANTINED';
    if (record.containerName && mustRebuild) {
      await removeContainer(record.containerName).catch(() => undefined);
    } else if (record.containerName) {
      const inspected = await inspectContainer(record.containerName);
      if (inspected) {
        const state = inspected.State as { Running?: boolean; Paused?: boolean } | undefined;
        // A paused executor reports Running; one a failed resume left paused is resumed, else rebuilt.
        if (state?.Running && await this.resumeLeftoverPause(record, inspected)) {
          return record;
        }
        const started = await runDocker(['start', record.containerName], { timeoutMs: 30_000 });
        if (started.exitCode === 0) {
          return record;
        }
      }
      await removeContainer(record.containerName).catch(() => undefined);
    }
    const repositoryPath = join(record.workspacePath, 'repo');
    const repoExists = await stat(repositoryPath).then(() => true).catch(() => false);
    if (!repoExists) {
      throw new HarnessError('EXPIRED', 'workspace repository data is no longer retained on disk and cannot be recovered', 410);
    }
    let environment: Record<string, string> = {};
    try {
      const snapshotResult = this.store.getSecretSnapshot(record.id);
      if (snapshotResult.initialized) {
        const decrypted: Record<string, string> = {};
        for (const item of snapshotResult.secrets) {
          decrypted[item.name] = this.metadata?.decryptEnvelope(record.ownerId, item.environmentId, item.name, item.version, item.envelope) ?? '';
        }
        environment = decrypted;
      } else if (record.environmentId) {
        environment = this.metadata?.environmentValues(record.ownerId, record.environmentId) ?? {};
      }
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      throw new HarnessError('UNAVAILABLE', 'Workspace secret injection is temporarily unavailable', 503, false);
    }
    const containerName = await this.createExecutor(record, repositoryPath, validatedWorkspaceEnvironment(environment));
    let updated: WorkspaceRecord | undefined;
    try {
      updated = this.store.activateWithLimit(
        record.id,
        record.generation,
        ['ACTIVE', 'EXPIRED_RECOVERABLE', 'NETWORK_QUARANTINED'],
        { containerName, status: 'ACTIVE', error: null },
        this.configuredActiveWorkspaceLimit()
      );
    } catch (error) {
      await removeContainer(containerName).catch(() => undefined);
      if (error instanceof ActiveWorkspaceLimitReachedError) {
        throw this.activeWorkspaceLimitError(error.active, error.limit);
      }
      throw error;
    }
    if (!updated) {
      await removeContainer(containerName).catch(() => undefined);
      throw new HarnessError('CONFLICT', 'workspace lifecycle changed during executor activation', 409, true);
    }
    return updated;
  }

  /**
   * Expands `workspace_open({projectId})` from the owner's Project defaults. Another principal's
   * project, or one that is gone, is NOT_FOUND; a field that would widen a default is FORBIDDEN.
   * The expanded request is validated again with the public schema.
   */
  private resolveProjectOpen(ownerId: string, input: WorkspaceOpenRequest): { request: WorkspaceOpenRequest; summary: ProjectLaunchSummary } {
    const metadata = this.metadata;
    if (!metadata || input.projectId === undefined) throw new HarnessError('NOT_FOUND', 'project not found', 404, false);
    const record = metadata.projectDefaults.get(ownerId, input.projectId);
    if (!record) throw new HarnessError('NOT_FOUND', 'project not found', 404, false);
    try {
      const resolution = resolveProjectWorkspaceOpen(record, input, (environmentId) => metadata.activeProjectOfEnvironment(ownerId, environmentId));
      return { request: TOOL_SCHEMA_BY_NAME.workspace_open.parse(resolution.request), summary: resolution.summary };
    } catch (error) {
      throw projectLaunchHarnessError(error);
    }
  }

  async open(ownerId: string, input: Record<string, unknown>): Promise<RunnerResponse> {
    const callerRequest = TOOL_SCHEMA_BY_NAME.workspace_open.parse(input);
    // A project launch expands into an ordinary request first, so every later step (fingerprint,
    // skill-set plan, environment injection, clone) sees the same validated shape as a direct open.
    const project = callerRequest.projectId === undefined ? undefined : this.resolveProjectOpen(ownerId, callerRequest);
    const validatedRequest = project ? project.request : callerRequest;
    const request = { ...validatedRequest, idempotencyKey: validatedRequest.idempotencyKey ?? generateIdempotencyKey() };
    // Lock-derived kits join the explicit toolkits before fingerprinting, so a replay with a different
    // lock is a different request and every later step sees one toolkit list.
    const kitLockPlan = planKitLockToolkits(request.kitLocks, {
      enabled: this.config.enableKitLockInstall,
      explicitToolkits: request.toolkits
    });
    const parsed = kitLockPlan.toolkits.length > 0
      ? { ...request, toolkits: [...request.toolkits, ...kitLockPlan.toolkits] }
      : request;
    const requestFingerprint = computeWorkspaceOpenFingerprint({ ...parsed, projectId: project?.summary.projectId });
    const projectData = project ? { project: project.summary } : {};
    const prior = this.store.byIdempotency(ownerId, parsed.idempotencyKey);
    if (prior) {
      if (!workspaceOpenReplayMatches(prior, parsed, requestFingerprint)) {
        throw new HarnessError('CONFLICT', 'idempotency key reused with mismatched request parameters', 409, true);
      }
      return { ok: prior.status === 'ACTIVE', message: 'Idempotent workspace result', data: { ...this.openedWorkspaceData(prior, parsed), ...projectData }, truncated: false };
    }
    // Skill sets are resolved before a record, clone, or container exists, so an unknown set, a stale
    // generation, or an unusable member refuses the launch instead of dropping the selection.
    const skillSetPlan = this.planSkillSets(ownerId, parsed.skillSets);
    // A promotion re-checks the grant, the repository identity, and the commit before any record exists.
    const promotion = parsed.promoteFrom === undefined ? undefined : await resolveWorkspacePromotion(
      parsed.promoteFrom,
      async (value) => await validateRepositoryUrl(value, this.config.allowedGitHosts),
      async (repositoryUrl, sha) => await this.runBrokeredGitHubAction({ ownerId, repositoryUrl }, 'repository_info', [sha], undefined, { repositoryIdentity: true })
    );
    await this.ensureCapacity(ownerId);
    const now = Date.now();
    const workspaceId = opaqueId('ws');
    const repositories = await this.openRepositorySet(workspaceId, parsed);
    const primary = repositories.find((entry) => entry.primary);
    const url = await validateRepositoryUrl(promotion?.repositoryUrl ?? primary?.repositoryUrl ?? parsed.repositoryUrl ?? '', this.config.allowedGitHosts);
    // A promoted workspace receives secrets, global ones included, only when the caller confirmed them.
    const injectSecrets = promotion === undefined || parsed.confirmEnvironmentInjection === true;
    if (parsed.ref?.startsWith('-')) throw new HarnessError('INVALID_INPUT', 'ref cannot start with a dash');
    // The lifecycle policy is snapshotted here: a later Settings change applies to workspaces opened after
    // it and never shortens or extends this one. The hard deadline is the granted lifetime: the request
    // clamped to the instance ceiling, else the default lifetime.
    const policy = this.effectiveLifecyclePolicy();
    const lifetime = grantWorkspaceLifetime(policy, parsed);
    const hardExpiresAt = now + lifetime.grantedSeconds * 1_000;
    const record: WorkspaceRecord = {
      id: workspaceId, ownerId, idempotencyKey: parsed.idempotencyKey, repositoryUrl: url.toString(),
      repositoryRef: primary ? primary.repositoryRef : parsed.ref ?? null, containerName: null, workspacePath: join(this.config.jobsRoot, workspaceId),
      environmentId: parsed.environmentId ?? null,
      // Resolution order: explicit request, then the operator's persisted instance
      // default, then the runner configuration (shipped default: dependency-access).
      status: 'CREATING', networkProfile: parsed.networkProfile ?? this.store.getWorkspaceDefaultNetworkProfile() ?? this.config.networkProfile, createdAt: now,
      lastActivityAt: now, expiresAt: Math.min(hardExpiresAt, now + lifetime.grantedIdleTtlSeconds * 1_000), hardExpiresAt, gitAuthorName: null, gitAuthorEmail: null,
      mutationLockedUntil: null, generation: 1, error: null, requestFingerprint,
      idleTtlSeconds: lifetime.grantedIdleTtlSeconds, recoverableGraceSeconds: policy.recoverableGraceSeconds, expiredAt: null, recoverableUntil: null
    };
    try {
      this.store.admit(record, this.configuredActiveWorkspaceLimit(), repositories);
    } catch (error) {
      const replay = this.store.byIdempotency(ownerId, parsed.idempotencyKey);
      if (replay) {
        if (!workspaceOpenReplayMatches(replay, parsed, requestFingerprint)) {
          throw new HarnessError('CONFLICT', 'idempotency key reused with mismatched request parameters', 409, true);
        }
        return { ok: replay.status === 'ACTIVE', message: 'Idempotent workspace result', data: { ...this.openedWorkspaceData(replay, parsed), ...projectData }, truncated: false };
      }
      if (error instanceof ActiveWorkspaceLimitReachedError) {
        throw this.activeWorkspaceLimitError(error.active, error.limit);
      }
      throw error;
    }
    if (project) this.metadata?.projectDefaults.bindWorkspace(ownerId, project.summary.projectId, workspaceId, now);
    try {
      let environment: Record<string, string> = {};
      const hasGlobals = injectSecrets && Boolean(this.metadata?.hasActiveGlobalSecrets(ownerId));
      if (injectSecrets && (parsed.environmentId || hasGlobals)) {
        try {
          const globalEnvelopes = this.metadata?.globalSecretEnvelopes(ownerId) ?? [];
          let envEnvelopes: Array<{ name: string; version: number; envelope: EncryptedSecret }> = [];
          if (parsed.environmentId) {
            const envFound = this.metadata?.environmentSecretEnvelopes(ownerId, parsed.environmentId);
            if (!envFound) {
              throw new HarnessError('NOT_FOUND', 'environment not found', 404, false);
            }
            envEnvelopes = envFound;
          }
          const mergedMap = new Map<string, { name: string; version: number; environmentId: string; envelope: EncryptedSecret }>();
          for (const g of globalEnvelopes) {
            mergedMap.set(g.name, { name: g.name, version: g.version, environmentId: 'global', envelope: g.envelope });
          }
          for (const e of envEnvelopes) {
            mergedMap.set(e.name, { name: e.name, version: e.version, environmentId: parsed.environmentId!, envelope: e.envelope });
          }
          const combined = Array.from(mergedMap.values());
          if (combined.length > 0 || parsed.environmentId) {
            this.store.saveSecretSnapshot(workspaceId, combined);
          }
          const decrypted: Record<string, string> = {};
          for (const item of combined) {
            decrypted[item.name] = this.metadata?.decryptEnvelope(ownerId, item.environmentId, item.name, item.version, item.envelope) ?? '';
          }
          environment = decrypted;
          const fallbackToken = resolveGitHubFallbackToken({
            config: this.config,
            principalId: ownerId,
            metadata: this.metadata
          });
          this.redactorCache.set(workspaceId, new SecretSnapshotRedactor(
            fallbackToken ? { ...environment, GH_TOKEN: fallbackToken } : environment
          ));
        } catch (error) {
          if (error instanceof HarnessError) throw error;
          throw new HarnessError('UNAVAILABLE', 'Workspace secret injection is temporarily unavailable', 503, false);
        }
      }
      const { lockItems, bundlePaths } = await this.toolkitService.resolveToolkits(ownerId, parsed.toolkits);
      assertKitLockSatisfied(kitLockPlan.expectations, bundlePaths);
      const ownerBundles = bundlePaths.filter(b => b.scope === 'owner');
      const workspaceBundles = bundlePaths.filter(b => b.scope === 'workspace');

      await this.composeOwnerToolkitProjection(record, ownerBundles, skillSetPlan, parsed.skillOverrides);

      const historySpec = cloneHistorySpec(parsed.fetchDepth, parsed.shallowSince);
      let repositoryPath: string;
      if (repositories.length === 0) {
        repositoryPath = await this.clone(record, url, parsed.ref, historySpec, undefined, promotion?.commitSha);
        if (promotion) {
          assertPinnedCheckout(await this.runCheckoutGit(record, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 8_192), promotion.commitSha);
        }
        if (workspaceBundles.length > 0) {
          await this.applyWorkspaceToolkitPatches(record, workspaceBundles, repositoryPath);
        }
      } else {
        repositoryPath = await this.cloneRepositorySet(record, repositories, historySpec);
        if (workspaceBundles.length > 0 && primary) {
          await this.applyWorkspaceToolkitPatches(record, workspaceBundles, checkoutHostPath(scopedRecordView(record, primary)));
        }
      }

      this.store.saveWorkspaceToolkits(
        workspaceId,
        ownerId,
        lockItems.map((item, idx) => ({
          ordinal: idx,
          toolkitId: item.id,
          scope: item.scope,
          requestedJson: JSON.stringify(item),
          resolvedJson: JSON.stringify(item),
          bundleSha256: item.bundleSha256
        }))
      );

      const cloneViolation = await this.resourceViolation(record);
      if (cloneViolation) throw new HarnessError('LIMIT_EXCEEDED', cloneViolation, 507, false);
      const containerName = await this.createExecutor(record, repositoryPath, validatedWorkspaceEnvironment(environment ?? {}));
      const active = this.store.updateFenced(workspaceId, record.generation, ['CREATING'], { containerName, status: 'ACTIVE', lastActivityAt: Date.now(), error: null });
      if (!active) {
        await removeContainer(containerName);
        throw new HarnessError('CONFLICT', 'workspace creation lost its lifecycle lease', 409, true);
      }
      await this.runLifecycleHooks(active, 'on_workspace_open').catch(() => undefined);
      // Eager guidance bootstrap: scanned after open hooks so the snapshot reflects the checkout an
      // agent will see. A scan failure never fails the open; agent_spawn rescans and fails closed.
      const guidance = await this.repositoryGuidance(this.primaryRecordView(active)).catch(() => undefined);
      return {
        ok: true,
        message: 'Workspace opened',
        data: {
          ...this.withOpenedLifetime(this.publicWorkspaceRecord(active), active, parsed),
          ...(guidance ? { repositoryContext: repositoryGuidanceSummary(guidance.snapshot) } : {}),
          ...(promotion ? { promotedFrom: { ...promotion, secretInjectionConfirmed: injectSecrets } } : {}),
          ...projectData
        },
        truncated: false
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'workspace creation failed';
      this.store.updateFenced(workspaceId, record.generation, ['CREATING'], { status: 'FAILED', error: message.slice(0, 2_000) });
      this.store.deleteSecretSnapshot(workspaceId);
      this.redactorCache.delete(workspaceId);
      await this.safeRemovePath(record.workspacePath);
      throw error;
    }
  }

  /**
   * The registry rows of a multi-repository open, or none for a single-repository open. Every URL is
   * validated before admission, so a disallowed host or address never reaches the store or a clone.
   */
  private async openRepositorySet(
    workspaceId: string,
    parsed: { repositories?: Array<{ url: string; alias: string; ref?: string | undefined; access: 'read-write' | 'read-only' }> | undefined; primaryRepositoryAlias?: string | undefined }
  ): Promise<WorkspaceRepositoryRecord[]> {
    if (!parsed.repositories) return [];
    const limit = this.config.maxWorkspaceRepositories ?? DEFAULT_MAX_WORKSPACE_REPOSITORIES;
    if (parsed.repositories.length > limit) {
      throw new HarnessError('LIMIT_EXCEEDED', `a workspace holds at most ${limit} repositories on this instance; ${parsed.repositories.length} were requested`, 400, false);
    }
    const primaryAlias = parsed.primaryRepositoryAlias ?? parsed.repositories[0]!.alias;
    const entries: WorkspaceRepositoryRecord[] = [];
    for (const [position, entry] of parsed.repositories.entries()) {
      const url = await validateRepositoryUrl(entry.url, this.config.allowedGitHosts);
      entries.push({
        id: opaqueId('repo'),
        workspaceId,
        alias: entry.alias,
        repositoryUrl: url.toString(),
        repositoryRef: entry.ref ?? null,
        access: entry.access,
        position,
        primary: entry.alias === primaryAlias
      });
    }
    return entries;
  }

  /**
   * Clones each repository into its own `repos/<alias>` checkout, two at a time. The first failure
   * stops further clones and names the repository; the caller removes the whole job directory.
   */
  private async cloneRepositorySet(record: WorkspaceRecord, repositories: readonly WorkspaceRepositoryRecord[], historySpec: string): Promise<string> {
    const pending = [...repositories];
    let failure: unknown;
    const worker = async () => {
      for (let entry = pending.shift(); entry && failure === undefined; entry = pending.shift()) {
        const view = scopedRecordView(record, entry);
        try {
          const url = await validateRepositoryUrl(entry.repositoryUrl, this.config.allowedGitHosts);
          await this.clone(view, url, entry.repositoryRef ?? undefined, historySpec);
        } catch (error) {
          failure ??= error instanceof HarnessError
            ? new HarnessError(error.code, `repository ${entry.alias}: ${error.message}`.slice(0, 2_000), error.status, error.retryable)
            : error;
        }
      }
    };
    await Promise.all([worker(), worker()]);
    if (failure !== undefined) throw failure;
    return join(record.workspacePath, 'repo');
  }

  /**
   * Resolves the selected Skill Sets for this owner into the library skills a launch projects.
   *
   * Every refusal is a named error: an unknown set, a generation that moved since the operator saw it,
   * a member whose source is gone, not enabled, or not an owner-tier skill, and a pinned revision whose
   * bundle is missing from the cache. Each member is read from the revision the set pinned, never from
   * the skill's current revision.
   */
  private planSkillSets(ownerId: string, selections: ReadonlyArray<{ skillSetId: string; expectedGeneration: number }>): SkillSetPlan {
    if (selections.length === 0) return { members: [], sets: [] };
    const sets = selections.map((selection) => {
      const set = this.store.getSkillSet(ownerId, selection.skillSetId);
      if (!set) throw new HarnessError('NOT_FOUND', `Skill set ${selection.skillSetId} was not found`, 404, false);
      return set;
    });
    try {
      assertSkillSetGenerations(selections, sets.map((set) => ({ skillSetId: set.id, generation: set.generation })));
    } catch (error) {
      if (error instanceof SkillSetGenerationError) throw new HarnessError('STALE_GENERATION', error.message, 409, false);
      throw error;
    }

    const members: SkillSetMember[] = [];
    for (const set of sets) {
      for (const item of set.items) {
        const source = this.store.getSkillSource(ownerId, item.skillSourceId);
        if (!source) throw new HarnessError('NOT_FOUND', `Skill ${item.name} in skill set ${set.id} no longer exists`, 404, false);
        if (source.state !== 'enabled') {
          throw new HarnessError('CONFLICT', `Skill ${item.name} in skill set ${set.id} is ${source.state}; enable it or remove it from the set`, 409, false);
        }
        // A registry skill is installed into the owner tier; built-in, workspace and repository sources are
        // not library skills and are never projected from a set.
        if (source.kind !== 'owner' && source.kind !== 'registry') {
          throw new HarnessError('INVALID_INPUT', `Skill ${item.name} in skill set ${set.id} is a ${source.kind} skill and cannot be launched from a set`, 400, false);
        }
        if (!OWNER_SKILL_NAME.test(item.name) || !OWNER_SKILL_NAME.test(source.slug)) {
          throw new HarnessError('INVALID_INPUT', `Skill ${item.name} in skill set ${set.id} has a name that cannot be projected`, 400, false);
        }
        const revision = this.store.getSkillRevision(ownerId, item.skillSourceId, item.revisionId);
        if (!revision) throw new HarnessError('NOT_FOUND', `Revision ${item.revisionId} of skill ${item.name} in skill set ${set.id} was not found`, 404, false);
        if (!BUNDLE_SHA256.test(revision.bundleSha256)) {
          throw new HarnessError('NOT_FOUND', `Revision ${item.revisionId} of skill ${item.name} has no bundle`, 404, false);
        }
        const bundle = this.toolkitCacheManager.bundlePath(ownerId, revision.bundleSha256);
        // The layouts a library bundle may use, as the Skills extension reads them.
        const sourceDir = [join(bundle, 'skills', source.slug), join(bundle, source.slug), bundle]
          .find(holdsSkillDocument) ?? soleBundledSkillDir(bundle);
        if (!sourceDir) {
          throw new HarnessError('NOT_FOUND', `Bundle of revision ${item.revisionId} for skill ${item.name} is missing from the skill cache; re-upload the skill`, 404, false);
        }
        members.push({ name: item.name, skillSourceId: item.skillSourceId, revisionId: item.revisionId, sourceDir });
      }
    }
    return {
      members,
      sets: sets.map((set) => ({
        skillSetId: set.id,
        skillSetGeneration: set.generation,
        snapshotSha256: createHash('sha256').update(JSON.stringify(set.items.map((item) => [item.name, item.skillSourceId, item.revisionId]))).digest('hex')
      }))
    };
  }

  private async composeOwnerToolkitProjection(
    record: WorkspaceRecord,
    ownerBundlePaths: Array<{ instanceId: string; path: string }>,
    skillSetPlan: SkillSetPlan,
    overrides?: Record<string, string>
  ): Promise<void> {
    const ownerSkillsPath = join(record.workspacePath, 'toolkit-projection', 'owner-skills');
    await mkdir(ownerSkillsPath, { recursive: true, mode: 0o755 });

    // The same-tier collision rule has one owner, the resolver, so the launch path and the preview
    // path cannot drift on what counts as a conflict or on how an override settles one. A library
    // skill is identified by its `skrev_` revision id and a toolkit skill by its content digest, and
    // an override pins whichever of the two it names.
    const candidates: SkillCandidate[] = [];
    const sources = new Map<string, string>();
    const library = new Map<string, SkillSetMember>();

    for (const member of skillSetPlan.members) {
      const digest = (await computeFullTreeDigestAsync(member.sourceDir)).bundleSha256;
      candidates.push({
        name: member.name,
        tier: 'owner',
        sourceId: member.skillSourceId,
        revisionId: member.revisionId,
        contentSha256: digest
      });
      sources.set(`${member.name}:${digest}`, member.sourceDir);
      library.set(`${member.name}:${member.revisionId}`, member);
    }

    for (const item of ownerBundlePaths) {
      const skillsDir = join(item.path, 'skills');
      if (!existsSync(skillsDir)) continue;

      const entries = await readdir(skillsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !OWNER_SKILL_NAME.test(entry.name)) continue;
        const srcSkill = join(skillsDir, entry.name);
        const skillMd = join(srcSkill, 'SKILL.md');
        if (!existsSync(skillMd)) continue;

        const digest = (await computeFullTreeDigestAsync(srcSkill)).bundleSha256;
        candidates.push({
          name: entry.name,
          tier: 'owner',
          sourceId: item.instanceId,
          revisionId: digest,
          contentSha256: digest,
          rootPath: item.path
        });
        sources.set(`${entry.name}:${digest}`, srcSkill);
      }
    }

    const resolution = resolveWorkspaceSkills({ candidates, overrides });
    const conflict = resolution.conflicts[0];
    if (conflict) {
      throw new HarnessError(
        'CONFLICT',
        `Same-tier skill collision: ${conflict.name} is defined with conflicting content by more than one skill set or toolkit; pin one with skillOverrides { "${conflict.name}": <identity> } using one of: ${conflict.candidates.map((candidate) => `${candidate.tier}:${candidate.revisionId}`).join(', ')} (a skrev_ revision id for a skill set member, or the content digest for a toolkit skill)`,
        409,
        false
      );
    }

    const provenance: Record<string, { revisionId: string; sourceId: string }> = {};
    const assignments: Array<{ name: string; skillSourceId: string; revisionId: string; tier: 'owner'; pinned: boolean }> = [];
    for (const skill of resolution.resolved) {
      const srcSkill = sources.get(`${skill.name}:${skill.contentSha256}`);
      if (!srcSkill) continue;
      const destSkill = join(ownerSkillsPath, skill.name);
      if (!existsSync(destSkill)) {
        await cp(srcSkill, destSkill, { recursive: true });
        await normalizeProjectedModes(destSkill);
      }
      const member = library.get(`${skill.name}:${skill.revisionId}`);
      if (member) {
        provenance[skill.name] = { revisionId: member.revisionId, sourceId: member.skillSourceId };
        assignments.push({ name: skill.name, skillSourceId: member.skillSourceId, revisionId: member.revisionId, tier: 'owner', pinned: skill.pinned });
      }
    }

    if (skillSetPlan.sets.length > 0) {
      // The executor lists the owner mount by directory, so this file is invisible as a skill; the
      // worker reads it to report which library revision each projected skill is.
      try {
        await writeFile(join(ownerSkillsPath, OWNER_SKILL_PROVENANCE_FILE), `${JSON.stringify(provenance)}\n`, { mode: 0o644 });
      } catch {
        // The raw filesystem error names host paths, and a failed open persists its message.
        throw new HarnessError('UNAVAILABLE', 'The skill revision manifest could not be written for this workspace', 503, true);
      }
      this.store.recordWorkspaceSkillSelection({
        ownerId: record.ownerId,
        workspaceId: record.id,
        sets: skillSetPlan.sets,
        assignments
      });
    }
  }

  private async applyWorkspaceToolkitPatches(
    record: WorkspaceRecord,
    workspaceBundlePaths: Array<{ instanceId: string; path: string }>,
    repositoryPath: string
  ): Promise<string[]> {
    const changedPaths: string[] = [];
    const realRepoPath = realpathSync(repositoryPath);
    const cloudHarnessDir = join(repositoryPath, '.cloud-harness');
    if (existsSync(cloudHarnessDir)) {
      const st = lstatSync(cloudHarnessDir);
      if (st.isSymbolicLink()) {
        throw new HarnessError('INVALID_INPUT', 'repository contains .cloud-harness as a symbolic link', 400, false);
      }
      const realCloudHarness = realpathSync(cloudHarnessDir);
      if (!realCloudHarness.startsWith(realRepoPath)) {
        throw new HarnessError('INVALID_INPUT', '.cloud-harness escapes repository root', 400, false);
      }
    }
    const targetSkillsRoot = join(cloudHarnessDir, 'skills');
    if (existsSync(targetSkillsRoot)) {
      const st = lstatSync(targetSkillsRoot);
      if (st.isSymbolicLink()) {
        throw new HarnessError('INVALID_INPUT', 'repository contains .cloud-harness/skills as a symbolic link', 400, false);
      }
      const realSkills = realpathSync(targetSkillsRoot);
      if (!realSkills.startsWith(realRepoPath)) {
        throw new HarnessError('INVALID_INPUT', '.cloud-harness/skills escapes repository root', 400, false);
      }
    }
    await mkdir(targetSkillsRoot, { recursive: true, mode: 0o755 });

    for (const item of workspaceBundlePaths) {
      const skillsDir = join(item.path, 'skills');
      if (!existsSync(skillsDir)) continue;

      const entries = await readdir(skillsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const srcSkill = join(skillsDir, entry.name);
        const destSkill = join(targetSkillsRoot, entry.name);

        if (existsSync(destSkill)) {
          const st = lstatSync(destSkill);
          if (st.isSymbolicLink()) {
            throw new HarnessError('INVALID_INPUT', `target skill path ${entry.name} is a symbolic link`, 400, false);
          }
          const srcDigest = computeFullTreeDigest(srcSkill).bundleSha256;
          const destDigest = computeFullTreeDigest(destSkill).bundleSha256;
          if (srcDigest !== destDigest) {
            throw new HarnessError('CONFLICT', `Workspace skill patch conflict for ${entry.name}: target exists with different content`, 409, false);
          }
        } else {
          await cp(srcSkill, destSkill, { recursive: true });
          changedPaths.push(`.cloud-harness/skills/${entry.name}`);
        }
      }
    }

    try {
      await chown(targetSkillsRoot, 10001, 10001);
    } catch { /* ignore non-posix chown */ }

    return changedPaths;
  }

  list(ownerId: string, input: Record<string, unknown>): RunnerResponse {
    const records = this.store.list(ownerId);
    const offset = Number(input.cursor ?? 0);
    const limit = input.limit as number;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new HarnessError('INVALID_INPUT', 'invalid workspace cursor');
    const page = records.slice(offset, offset + limit);
    const next = offset + page.length < records.length ? String(offset + page.length) : undefined;
    return { ok: true, message: 'Workspaces listed', data: { workspaces: page.map((rec) => this.publicWorkspaceRecord(rec)) }, truncated: false, ...(next ? { cursor: next } : {}) };
  }

  status(ownerId: string, workspaceId?: string): RunnerResponse {
    const record = this.requireWorkspace(ownerId, workspaceId, false, true);
    return { ok: true, message: 'Workspace status', data: this.publicWorkspaceRecord(record), truncated: false };
  }

  publicWorkspaceRecord(record: WorkspaceRecord): Record<string, unknown> {
    const repositories = this.store.workspaceRepositories(record.id);
    if (repositories.length === 0) return publicRecord(record, this.computeWorkspaceCapabilities(record));
    // A multi-repository workspace reports its primary repository's capabilities at the top level, as
    // single-repository callers expect, and lists every checkout for repository-scoped calls.
    const primary = repositories.find((entry) => entry.primary) ?? repositories[0]!;
    return {
      ...publicRecord(record, this.computeWorkspaceCapabilities(scopedRecordView(record, primary))),
      primaryRepositoryId: primary.id,
      repositories: repositories.map((entry) => publicRepositoryEntry(entry, true))
    };
  }

  private extractRepositoryName(repositoryUrl: URL): string | null {
    if (repositoryUrl.hostname.toLowerCase() !== 'github.com') return null;
    const parts = repositoryUrl.pathname.replace(/^\//, '').replace(/\.git$/, '').split('/');
    if (parts.length === 2 && parts[0] && parts[1]) {
      return `${parts[0]}/${parts[1]}`;
    }
    return null;
  }

  computeWorkspaceCapabilities(record: WorkspaceRecord): WorkspaceCapabilityResult {
    let repoName: string | null = null;
    let isGitHub = false;
    let owner = '';
    let repository = '';
    try {
      const url = new URL(record.repositoryUrl);
      if (url.hostname.toLowerCase() === 'github.com') {
        isGitHub = true;
        const parts = url.pathname.replace(/^\//, '').replace(/\.git$/, '').split('/');
        if (parts.length === 2 && parts[0] && parts[1]) {
          owner = parts[0].toLowerCase();
          repository = parts[1].toLowerCase();
          repoName = `${parts[0]}/${parts[1]}`;
        }
      }
    } catch {
      // Ignore invalid url format fallback
    }

    const multiPrincipal = isMultiPrincipal(this.config.authMode);
    // A fallback credential is a GitHub credential: it never widens capability
    // for a non-GitHub host, and in a multi-principal mode the operator-wide
    // environment token is excluded by `envFallbackGitHubToken`. A connected or revoked GitHub
    // user authorization closes that lane by its stored status, so a secret the principal still
    // holds advertises nothing.
    // The stored authorization is read straight from the database, so a connected or revoked user closes
    // the fallback lane whether or not OAuth is configured on this runner.
    const userRecord = isGitHub && multiPrincipal ? readGitHubUserAuthorization(this.store.database, record.ownerId) : undefined;
    const userAuthorization = userRecord?.status;
    const fallbackAvailable = isGitHub && hasGitHubFallbackCredential(this.config, record.ownerId, this.metadata, userAuthorization);
    // A connected user token is a credential of its own for every owner the user can reach, provided this
    // runner can use the connection at all. Reach is known only from the short-lived cache, and unknown is
    // not a denial, so it is advertised until the cache says the owner is unreachable. GitHub decides each call.
    const userAuthorizations = this.githubBinding?.userAuthorizations;
    const userTokenAvailable = userAuthorization === 'connected' && userAuthorizations !== undefined
      && userAuthorizations.cachedOwnerVisible(record.ownerId, owner) !== false;
    let contentsRead = true;
    let contentsWrite = false;
    let issuesRead = false;
    let issuesWrite = false;
    let pullRequestsRead = false;
    let pullRequestsWrite = false;
    // A GitHub credential the broker can use exists. Statuses, checks, and Actions levels are not
    // recorded per installation, so those operations are advertised on this and GitHub decides per call.
    let githubBrokered = false;
    // Set when the GitHub App installation cannot read the repository because it lacks Contents.
    let repositoryAccessReason: string | undefined;

    if (multiPrincipal) {
      if (this.githubInstallations && isGitHub && owner && repository) {
        const grant = this.githubInstallations.getRepositoryGrant(record.ownerId, owner, repository);
        const lacksContents = this.githubInstallations.listInstallations(record.ownerId).find((candidate) =>
          candidate.status === 'active' &&
          candidate.contents === 'none' &&
          String(this.config.githubApp?.appId) === candidate.appId &&
          (grant?.status === 'granted' ? candidate.installationId === grant.installationId : candidate.accountLogin.toLowerCase() === owner)
        );
        if (lacksContents) {
          repositoryAccessReason = CONTENTS_PERMISSION_MISSING_REASON;
        } else if (grant && grant.status === 'granted') {
          const installation = this.githubInstallations.getInstallation(record.ownerId, grant.installationId);
          if (
            installation &&
            installation.status === 'active' &&
            String(this.config.githubApp?.appId) === installation.appId
          ) {
            githubBrokered = true;
            contentsRead = true;
            contentsWrite = grant.contents === 'write';
            // The installation's granted levels are the authority for issue and
            // pull-request access. `null` means this runner has not verified the
            // installation since the permission columns existed, so the previous
            // optimistic value is kept until the next verification.
            const grantedIssues = installation.issues ?? null;
            const grantedPullRequests = installation.pullRequests ?? null;
            issuesRead = grantedIssues === null || grantedIssues !== 'none';
            issuesWrite = grantedIssues === null ? grant.contents === 'write' : grantedIssues === 'write';
            pullRequestsRead = grantedPullRequests === null || grantedPullRequests !== 'none';
            pullRequestsWrite = grantedPullRequests === null ? grant.contents === 'write' : grantedPullRequests === 'write';
          }
        }
      }
      // A principal's own global secret is that principal's credential, so it
      // authorizes the operations its scopes allow even without an App grant. Issue
      // and pull-request access is independent of Contents, so this widening is not
      // gated on `contentsWrite`. The fallback credential's own permission set is
      // unknown to the harness, so these flags mean "a credential exists and is
      // expected to be able to perform this", not "the harness verified it".
      if (repositoryAccessReason && !fallbackAvailable) {
        // The App cannot read the repository and no other credential can: do not claim access.
        contentsRead = false;
        contentsWrite = false;
      }
      if (fallbackAvailable || (userTokenAvailable && !repositoryAccessReason)) {
        // A user token is bounded by the App installation's own permissions, so it widens nothing
        // while the installation lacks Contents; the fallback secret is independent of the App.
        repositoryAccessReason = undefined;
        githubBrokered = true;
        contentsRead = true;
        contentsWrite = true;
        issuesRead = true;
        issuesWrite = true;
        pullRequestsRead = true;
        pullRequestsWrite = true;
      }
    } else {
      // owner-bearer mode
      if (isGitHub && (this.config.githubApp?.installationId || fallbackAvailable)) {
        const boundInstallationId = this.config.githubApp?.installationId;
        const installation = this.githubInstallations && boundInstallationId
          ? this.githubInstallations.getInstallation(record.ownerId, String(boundInstallationId))
          : undefined;
        // A fallback credential can perform the action, an unverified installation
        // keeps the previous optimistic value, and a verified grant decides.
        const grantedIssues = installation?.issues ?? null;
        const grantedPullRequests = installation?.pullRequests ?? null;
        githubBrokered = true;
        if (installation?.contents === 'none' && !fallbackAvailable) {
          repositoryAccessReason = CONTENTS_PERMISSION_MISSING_REASON;
          contentsRead = false;
          contentsWrite = false;
        } else {
          contentsRead = true;
          contentsWrite = true;
        }
        issuesRead = fallbackAvailable || grantedIssues === null || grantedIssues !== 'none';
        issuesWrite = fallbackAvailable || grantedIssues === null || grantedIssues === 'write';
        pullRequestsRead = fallbackAvailable || grantedPullRequests === null || grantedPullRequests !== 'none';
        pullRequestsWrite = fallbackAvailable || grantedPullRequests === null || grantedPullRequests === 'write';
      }
    }

    // A read-only repository of a multi-repository workspace advertises no brokered write, whatever the
    // credential could do; the matching write paths refuse with FORBIDDEN.
    const readOnlyRepository = record.repositoryScope?.access === 'read-only';
    if (readOnlyRepository) {
      contentsWrite = false;
      issuesWrite = false;
      pullRequestsWrite = false;
    }
    const brokeredWrite = githubBrokered && !readOnlyRepository;
    // Privileged execution is approved on the operator Dashboard, so only a mode that serves it can offer it.
    const privileged = hasOperatorDashboard(this.config.authMode);

    return {
      workspaceId: record.id,
      repository: repoName,
      repositoryUrl: record.repositoryUrl,
      ...(record.repositoryScope ? {
        repositoryId: record.repositoryScope.id,
        repositoryAlias: record.repositoryScope.alias,
        repositoryAccess: record.repositoryScope.access
      } : {}),
      capabilities: {
        repository: {
          read: contentsRead,
          push: contentsWrite,
          issuesRead,
          issuesWrite,
          pullRequestsRead,
          pullRequestsWrite
        },
        workspace: {
          shell: true,
          tasks: true,
          sessions: true,
          deployments: true,
          privileged,
          networkProfile: record.networkProfile,
          defaultNetworkProfile: this.store.getWorkspaceDefaultNetworkProfile() ?? this.config.networkProfile
        }
      },
      ...(repositoryAccessReason ? { repositoryAccessReason } : {}),
      permissions: {
        contents: {
          read: contentsRead,
          write: contentsWrite
        },
        issues: {
          read: issuesRead,
          write: issuesWrite
        },
        pullRequests: {
          read: pullRequestsRead,
          write: pullRequestsWrite
        }
      },
      operations: {
        gitFetch: contentsRead,
        gitPull: contentsRead,
        gitPush: contentsWrite,
        issueList: issuesRead,
        issueView: issuesRead,
        issueCreate: issuesWrite,
        issueComment: issuesWrite,
        issueUpdate: issuesWrite,
        issuePublish: issuesWrite,
        labelCreate: issuesWrite,
        pullRequestList: pullRequestsRead,
        pullRequestView: pullRequestsRead,
        pullRequestDiff: pullRequestsRead,
        pullRequestCreate: pullRequestsWrite,
        pullRequestUpdate: pullRequestsWrite,
        pullRequestComment: pullRequestsWrite,
        pullRequestReview: pullRequestsWrite,
        pullRequestReviewComment: pullRequestsWrite,
        pullRequestReviewThread: pullRequestsWrite,
        pullRequestReviewerManage: pullRequestsWrite,
        pullRequestReady: pullRequestsWrite,
        pullRequestMerge: pullRequestsWrite && contentsWrite,
        pullRequestAutoMerge: pullRequestsWrite && contentsWrite,
        commitList: isGitHub && contentsRead,
        compare: isGitHub && contentsRead,
        fileRead: isGitHub && contentsRead,
        treeList: isGitHub && contentsRead,
        repositoryInfo: isGitHub && contentsRead,
        codeSearch: isGitHub && contentsRead,
        batchRead: isGitHub && contentsRead,
        releaseList: isGitHub && contentsRead,
        tagList: isGitHub && contentsRead,
        pullRequestReviewList: pullRequestsRead,
        refGet: isGitHub && contentsRead,
        refCreateIfAbsent: contentsWrite,
        refCompareAndSwap: contentsWrite,
        refDeleteIfMatch: contentsWrite,
        commitStatusRead: githubBrokered,
        commitStatusCreate: brokeredWrite,
        checkRunList: githubBrokered,
        workflowRunRead: githubBrokered,
        workflowDispatch: brokeredWrite,
        workflowRunRerun: brokeredWrite,
        execRun: true,
        privilegedExec: privileged,
        deploymentsRun: true
      },
      githubActions: {
        readOnlyTool: 'github_read',
        readOnly: [...GITHUB_READ_ACTIONS],
        gated: [...GITHUB_WRITE_ACTIONS],
        repositoryReference: true
      }
    };
  }

  /**
   * The canonical host path of one workspace's checkout, for serving its files without the executor.
   * The workspace is looked up by explicit id within the owner's records only, never as an implicit
   * "active" workspace, and must be ACTIVE with an unexpired lease. A missing, foreign, closing, closed,
   * failed, quarantined, or expired workspace all fail with the same NOT_FOUND, so the answer never says
   * whether another principal's workspace exists. Reading does not count as activity: the lease is untouched.
   */
  async readableCheckoutRoot(ownerId: string, workspaceId: string): Promise<string> {
    const unavailable = () => new HarnessError('NOT_FOUND', `workspace ${workspaceId} is not available`, 404, false);
    const record = this.store.byOwnerAndId(ownerId, workspaceId);
    const now = Date.now();
    if (!record || record.status !== 'ACTIVE' || record.expiresAt <= now || record.hardExpiresAt <= now) throw unavailable();
    try {
      return await realpath(join(record.workspacePath, 'repo'));
    } catch {
      throw unavailable();
    }
  }

  /**
   * The roster the suggestion engine ranks against. It runs in the workspace's own executor, which is
   * where the skills are, so the control plane reads the inventory instead of guessing at it.
   */
  async skillRoster(
    principal: PrincipalSelector,
    workspaceId: string,
    repositoryId?: string
  ): Promise<{ entries: Array<Record<string, unknown>>; rosterDigest: string }> {
    const ownerId = this.store.resolvePrincipal(principal);
    const workspaceRecord = this.requireWorkspace(ownerId, workspaceId);
    // One repository's roster: the selected one, or the primary one of a multi-repository workspace.
    const record = this.resolveRepositoryView(workspaceRecord, repositoryId === undefined ? {} : { repositoryId }, 'primary', 'skill_suggest').scoped;
    const response = await this.runWorker(record, 'skills_roster', {});
    if (!response.ok) {
      throw new HarnessError('UNAVAILABLE', response.message || 'the workspace could not list its skills', 503, true);
    }
    const data = (response.data ?? {}) as { entries?: Array<Record<string, unknown>>; rosterDigest?: string };
    return { entries: data.entries ?? [], rosterDigest: data.rosterDigest ?? '' };
  }

  /**
   * The Git identity a workspace records on commits it creates: its own override from
   * git_identity_set, then the owner's default, then the harness default.
   */
  private resolveGitIdentity(ownerId: string, record?: WorkspaceRecord): { name: string; email: string; source: 'workspace' | 'owner' | 'default' } {
    if (record?.gitAuthorName && record.gitAuthorEmail) return { name: record.gitAuthorName, email: record.gitAuthorEmail, source: 'workspace' };
    const owner = this.store.getGitIdentity(ownerId);
    if (owner) return { ...owner, source: 'owner' };
    return { name: 'Cloud Harness Agent', email: 'agent@cloud-harness.local', source: 'default' };
  }

  /**
   * Worker input for a commit-creating Git operation. A configured identity is injected; with none,
   * the worker keeps its executor-environment and default fallback.
   */
  private withGitIdentity(ownerId: string, record: WorkspaceRecord, input: Record<string, unknown>): Record<string, unknown> {
    const identity = this.resolveGitIdentity(ownerId, record);
    if (identity.source === 'default') return input;
    return {
      ...input,
      authorName: (input.authorName as string | undefined) || identity.name,
      authorEmail: (input.authorEmail as string | undefined) || identity.email
    };
  }

  private requireWorkspace(ownerId: string, workspaceId?: string, active = true, allowRecoverable = false): WorkspaceRecord {
    let record: WorkspaceRecord;
    try {
      record = this.store.resolveActiveWorkspace(ownerId, workspaceId);
    } catch (err: unknown) {
      if (err instanceof Error) {
        if (err.message === 'NO_ACTIVE_WORKSPACE' || err.message === 'NOT_FOUND') {
          throw new HarnessError('NOT_FOUND', 'workspace not found', 404);
        }
        if (err.message === 'AMBIGUOUS_ACTIVE_WORKSPACES') {
          const list = this.store.list(ownerId).filter((w) => w.status === 'ACTIVE' || w.status === 'CREATING');
          throw new HarnessError('CONFLICT', `Multiple active workspaces found (${list.map((w) => w.id).join(', ')}). Specify workspaceId on each call.`, 409);
        }
        if (err.message === 'FORBIDDEN') {
          throw new HarnessError('FORBIDDEN', 'workspace access not authorized', 403);
        }
      }
      throw new HarnessError('NOT_FOUND', `workspace ${workspaceId ?? ''} not found`, 404);
    }
    if (record.status === 'EXPIRED_RECOVERABLE') {
      if (allowRecoverable) return record;
      throw new HarnessError('EXPIRED', 'workspace is expired and in recoverable grace state; use workspace_recover or workspace_lease_renew', 410);
    }
    if (record.status === 'NETWORK_QUARANTINED') {
      if (allowRecoverable) return record;
      throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', `workspace is quarantined due to network security policy drift (${record.error ?? 'firewall attestation failed'}); use workspace_recover after policy reconciliation or workspace_close`, 503, false);
    }
    if (active && record.status !== 'ACTIVE') {
      throw new HarnessError(record.status === 'CLOSED' ? 'EXPIRED' : 'CONFLICT', `workspace is ${record.status.toLowerCase()}`, 409);
    }
    if (active && record.status === 'ACTIVE' && (record.expiresAt <= Date.now() || record.hardExpiresAt <= Date.now())) {
      const now = Date.now();
      const claimed = this.store.claimForExpiry(record.id, record.generation);
      if (claimed) {
        this.operations.stopWorkspaceTerminals(claimed.id, 'workspace expired');
        if (claimed.containerName) {
          void removeContainer(claimed.containerName).catch(() => undefined);
        }
        this.markExpiredRecoverable(claimed, now);
        throw new HarnessError('EXPIRED', 'workspace expired', 410);
      }
      return this.store.byId(record.id) ?? record;
    }
    return record;
  }

  /**
   * Starts the workspace's emergency checkpoint unless it already has one. It runs beside the reaper, so
   * a slow capture never delays enforcing another workspace's wall TTL. A pre-expiry capture that fails
   * (the executor may be removed under it at the deadline) frees the slot, so the expiry trigger retries
   * it from the retained checkout. The hard wall TTL triggers it here, and a graceful drain takes its own
   * bounded pass (`shutdownCheckpoints`); an idle expiry and an explicit close keep or discard the checkout as before.
   */
  private startCheckpoint(record: WorkspaceRecord, trigger: CheckpointTrigger): void {
    if (!this.artifacts || this.checkpointed.has(record.id)) return;
    this.checkpointed.add(record.id);
    const retryAfterExpiry = () => {
      if (trigger !== 'pre-expiry' || this.checkpointShutdown.signal.aborted) return;
      this.checkpointed.delete(record.id);
      // The deadline may have passed while this capture ran; the expiry trigger then already saw the slot taken.
      const current = this.store.byId(record.id);
      if (current?.status === 'EXPIRED_RECOVERABLE' && current.hardExpiresAt <= Date.now()) this.startCheckpoint({ ...current, containerName: null }, 'expiry');
    };
    const task: Promise<void> = this.emergencyCheckpoint(record, trigger, { signal: this.checkpointShutdown.signal })
      .then((captured) => { if (!captured) retryAfterExpiry(); }, () => { retryAfterExpiry(); })
      .finally(() => { this.checkpointTasks.delete(task); });
    this.checkpointTasks.add(task);
  }

  /**
   * The checkpoint phase of a graceful stop. It waits for wall-TTL captures already running and takes a
   * best-effort `drain` checkpoint of every workspace with a running executor that has none yet: the
   * workspace and its checkout outlive the stop, so this only adds a restore point for uncommitted work (a
   * clean or unchanged checkout stores nothing). Drain captures take the same safe path and audit events as
   * the wall-TTL checkpoint, at most `DRAIN_CHECKPOINT_CONCURRENCY` at once. After
   * `DRAIN_CHECKPOINT_BUDGET_MS` one shared signal aborts every capture still running, each audited as
   * failed, and the phase never waits past that budget plus a short ceiling, so the stop stays within the
   * container's shutdown grace.
   */
  private async shutdownCheckpoints(): Promise<void> {
    const controller = this.checkpointShutdown;
    const queue = this.artifacts
      ? this.store.active().filter((record) => record.status === 'ACTIVE' && record.containerName && !this.checkpointed.has(record.id))
      : [];
    if (queue.length === 0 && this.checkpointTasks.size === 0) return;
    const deadline = Date.now() + DRAIN_CHECKPOINT_BUDGET_MS;
    const abort = setTimeout(() => controller.abort(), DRAIN_CHECKPOINT_BUDGET_MS);
    const capture = async () => {
      for (let next = queue.shift(); next && !controller.signal.aborted; next = queue.shift()) {
        this.checkpointed.add(next.id);
        await this.emergencyCheckpoint(next, 'drain', { signal: controller.signal, timeBudgetMs: deadline - Date.now() - 1_000 }).catch(() => false);
      }
    };
    let release: () => void = () => undefined;
    const ceiling = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, DRAIN_CHECKPOINT_BUDGET_MS + 500);
      release = () => { clearTimeout(timer); resolve(); };
    });
    const work = Promise.allSettled([
      this.settleCheckpoints(),
      ...Array.from({ length: Math.min(DRAIN_CHECKPOINT_CONCURRENCY, queue.length) }, capture)
    ]);
    try {
      // An aborted Docker call may be slow to return; the stop does not wait for it.
      await Promise.race([work, ceiling]);
    } finally {
      clearTimeout(abort);
      release();
    }
  }

  /** The ID of the workspace's latest stored checkpoint when it carries exactly `patch`, compared by digest. */
  private unchangedCheckpoint(artifacts: ArtifactStore, record: WorkspaceRecord, view: WorkspaceRecord, patch: string): string | undefined {
    try {
      const latest = artifacts.latestForWorkspace(record.ownerId, {
        workspaceId: record.id, repositoryId: view.repositoryScope?.id, logicalNamePrefix: checkpointNamePrefix(record.id, view.repositoryScope?.alias)
      });
      if (!latest) return undefined;
      return checkpointPatchDigest(artifacts.readPayload(record.ownerId, latest.artifactId).content) === patchDigest(patch) ? latest.artifactId : undefined;
    } catch {
      // An unreadable earlier checkpoint is no reason to skip this one.
      return undefined;
    }
  }

  /** Waits for running checkpoints; shutdown and tests use it so no capture helper outlives its caller. */
  private async settleCheckpoints(): Promise<void> {
    while (this.checkpointTasks.size > 0) await Promise.allSettled([...this.checkpointTasks]);
  }

  /**
   * Captures every checkout of the workspace into a retained artifact: tracked changes and untracked
   * files Git does not ignore, as a patch built by the worker in the executor or an offline read-only
   * helper. Git metadata, credential-shaped files, binary and oversized files are skipped and listed,
   * the environment is never read, and the patch passes the workspace secret redactor before it is
   * stored. Returns whether every checkout was captured (an empty change set counts as captured).
   */
  private async emergencyCheckpoint(
    record: WorkspaceRecord,
    trigger: CheckpointTrigger,
    options: { signal?: AbortSignal; timeBudgetMs?: number } = {}
  ): Promise<boolean> {
    const artifacts = this.requireArtifacts();
    const repositories = this.store.workspaceRepositories(record.id);
    const views = repositories.length === 0 ? [record] : repositories.map((entry) => scopedRecordView(record, entry));
    let complete = true;
    for (const view of views) {
      try {
        if (options.signal?.aborted) throw new Error('the runner stopped before the checkpoint finished');
        const response = await this.runRecoveryWorker(view, 'workspace_recover', {
          mode: 'checkpoint',
          maxFileBytes: CHECKPOINT_MAX_FILE_BYTES,
          maxTotalBytes: checkpointPatchBudget(this.config.maxArtifactBytes, this.workerResponseMaxBytes()),
          timeBudgetMs: Math.max(1_000, Math.min(CHECKPOINT_TIME_BUDGET_MS, options.timeBudgetMs ?? CHECKPOINT_TIME_BUDGET_MS))
        }, options.signal);
        if (!response.ok) throw new Error(response.error?.message ?? response.message);
        const redactor = this.getRedactor(record.id);
        const parsed = WorkerCheckpointSchema.parse(response.data);
        const checkpoint = {
          ...parsed,
          patch: redactor.sanitizeString(parsed.patch),
          skipped: parsed.skipped.map((entry) => ({ path: redactor.sanitizeString(entry.path), reason: entry.reason }))
        };
        if (!checkpoint.patch && checkpoint.skippedCount === 0) continue;
        if (trigger === 'drain') {
          // A graceful stop repeats on every restart; an unchanged checkout already has this restore point.
          const unchanged = this.unchangedCheckpoint(artifacts, record, view, checkpoint.patch);
          if (unchanged) {
            this.auditWorkspaceOutcome(record.ownerId, 'workspace.checkpoint_unchanged', view, { trigger, artifactId: unchanged });
            continue;
          }
        }
        const capturedAt = Date.now();
        const rendered = checkpointArtifact({
          workspaceId: record.id, repositoryAlias: view.repositoryScope?.alias, trigger, capturedAt, hardExpiresAt: record.hardExpiresAt, checkpoint
        });
        const artifact = artifacts.create(record.ownerId, {
          logicalName: rendered.logicalName,
          content: rendered.content,
          workspaceId: record.id,
          ...(view.repositoryScope ? { repositoryId: view.repositoryScope.id, repositoryAlias: view.repositoryScope.alias } : {})
        }, (database, _owner, created) => {
          this.metadata?.recordAuditInTransaction(
            database, record.ownerId, 'artifact.created', 'artifact', created.artifactId,
            created.generation, { sizeBytes: created.sizeBytes, ...(created.repositoryId ? { repositoryId: created.repositoryId } : {}) }
          );
        });
        this.auditWorkspaceOutcome(record.ownerId, 'workspace.checkpoint_created', view, {
          trigger, artifactId: artifact.artifactId, files: checkpoint.files, skippedFiles: checkpoint.skippedCount
        });
      } catch (error) {
        complete = false;
        const reason = this.getRedactor(record.id).sanitizeString(error instanceof Error ? error.message : String(error)).slice(0, 500);
        this.auditWorkspaceOutcome(record.ownerId, 'workspace.checkpoint_failed', view, { trigger, reason });
      }
    }
    return complete;
  }

  /**
   * Refreshes the idle lease of every active workspace with live work: a running agent, task, operation or
   * terminal, or a shell or session used within the idle TTL. It is the same activity refresh a tool call makes, so it only moves
   * `expiresAt` and `lastActivityAt`, keeps the generation, and never passes `hardExpiresAt`; the wall TTL
   * still ends the workspace. A workspace whose work has stopped idles out from its last refresh.
   */
  private heartbeatLiveWork(records: readonly WorkspaceRecord[]): void {
    const now = Date.now();
    for (const record of records) {
      if (record.status !== 'ACTIVE' || record.hardExpiresAt <= now) continue;
      const idleWindowMs = (record.idleTtlSeconds ?? this.config.idleTtlSeconds) * 1_000;
      // A parked agent keeps its workspace until its approval's deadline, so an approve can continue it there.
      const live = this.agentManager?.hasActiveAgents(record.ownerId, record.id) === true
        || this.agentManager?.hasParkedAgents(record.ownerId, record.id) === true
        || this.operations.hasLiveWork(record.id, idleWindowMs, now);
      if (!live) continue;
      try {
        this.touch(record);
      } catch {
        // The lifecycle moved since the read; the next pass sees the new record.
      }
    }
  }

  private touch(record: WorkspaceRecord): WorkspaceRecord {
    if (record.status === 'EXPIRED_RECOVERABLE' || record.status === 'NETWORK_QUARANTINED') return record;
    const now = Date.now();
    // Activity extends the idle lease but never shortens one that workspace_lease_renew already extended.
    const touched = this.store.updateFenced(record.id, record.generation, ['ACTIVE'], {
      lastActivityAt: now,
      expiresAt: Math.min(record.hardExpiresAt, Math.max(record.expiresAt, this.expiry(record, now)))
    });
    if (!touched) throw new HarnessError('EXPIRED', 'workspace lifecycle changed', 410);
    return touched;
  }

  private async withMutationLease<T>(record: WorkspaceRecord, action: () => Promise<T>, timeoutMs?: number): Promise<T> {
    const now = Date.now();
    const holdDuration = Math.max(600_000, (timeoutMs ?? 600_000) + 30_000);
    const holdExpiry = Math.min(record.hardExpiresAt + holdDuration, Math.max(record.expiresAt, now + holdDuration));
    try {
      this.store.acquireMutationLease(record.id, record.generation, holdExpiry);
    } catch {
      throw new HarnessError('EXPIRED', 'workspace lifecycle changed or is no longer active', 410);
    }
    let actionSucceeded = false;
    try {
      const result = await action();
      actionSucceeded = true;
      return result;
    } finally {
      this.store.releaseMutationLease(record.id, record.generation);
      if (actionSucceeded) {
        this.touch(record);
      }
    }
  }

  /**
   * `skills_run` executes the verified script inside a disposable helper container rather than in the
   * workspace executor, and that path is gated on an owner privilege grant. Without a grant the caller
   * receives an approval request instead of a run, and there is deliberately no local fallback: a caller
   * must never be able to read an isolation guarantee into a run that did not have it.
   */
  private async runSkillInHelperContainer(
    record: WorkspaceRecord,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    const name = input.name as string;
    const script = input.script as string;
    const timeoutMs = (input.timeoutMs as number) || SKILL_RUN_DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = this.config.maxOutputBytes;
    const grantCommand = skillRunGrantDescriptor(input, record.repositoryScope?.id);
    const commandSha256 = createHash('sha256').update(grantCommand).digest('hex');
    const approvalGrantToken = input.approvalGrantToken as string | undefined;

    if (!approvalGrantToken) {
      const grant = this.store.createPrivilegeGrant({
        ownerId: record.ownerId,
        workspaceId: record.id,
        command: grantCommand,
        cwd: '.',
        ttlMs: 60_000
      });
      return {
        ok: false,
        message: 'Skill execution requires explicit operator approval grant',
        error: {
          code: 'PRIVILEGE_APPROVAL_REQUIRED',
          message: `Approval grant required to run skill script ${name}/${script}${record.repositoryScope ? ` from repository ${record.repositoryScope.alias}` : ''} in a disposable helper container`,
          grantRequest: {
            grantId: grant.id,
            workspaceId: grant.workspaceId,
            commandSha256: grant.commandSha256,
            cwd: grant.cwd,
            expiresAt: new Date(grant.expiresAt).toISOString()
          },
          retryable: true
        },
        truncated: false
      };
    }

    const grantValid = this.store.consumePrivilegeGrant({
      ownerId: record.ownerId,
      workspaceId: record.id,
      grantId: approvalGrantToken,
      commandSha256,
      cwd: '.'
    });
    if (!grantValid) {
      throw new HarnessError('FORBIDDEN', 'Invalid, expired, or already-consumed approval grant token, or the request does not match the approved run', 403, false);
    }

    // The helper container reuses the worker's one-shot entry point, so the snapshot, the digest check,
    // and the read-only hardening that the tests cover stay exactly where they were; only the process
    // that finally runs the script moves into a container of its own.
    const payload = JSON.stringify({ operation: 'skills_run', input: { ...input, approvalGrantToken: undefined } });
    const command = `printf '%s' ${shellQuote(payload)} | node /opt/harness/harness-worker.mjs`;
    const result = await this.runPrivilegedEphemeralExec(record, { command, cwd: '.', timeoutMs, maxOutputBytes, runAs: 'unprivileged' }, signal);

    const raw = (result.data as { stdout?: string } | undefined)?.stdout ?? '';
    let parsed: RunnerResponse;
    try {
      parsed = RunnerResponseSchema.parse(JSON.parse(raw));
    } catch {
      throw new HarnessError('INTERNAL_ERROR', 'skill helper container returned an invalid bounded result', 500, true);
    }
    const redactor = this.getRedactor(record.id);
    const sanitized = redactor.sanitizeObject(parsed);
    return {
      ...sanitized,
      data: sanitized.data && typeof sanitized.data === 'object'
        ? { ...sanitized.data, executionMode: 'helper-container' }
        : sanitized.data
    };
  }

  /** An open replay carries the cached guidance summary when this runner still holds one. */
  private openedWorkspaceData(record: WorkspaceRecord, request: { ttlSeconds?: number | undefined; idleTtlSeconds?: number | undefined }) {
    const cached = this.guidanceCache.get(guidanceCacheKey(this.primaryRecordView(record)));
    return {
      ...this.withOpenedLifetime(this.publicWorkspaceRecord(record), record, request),
      ...(cached && cached.generation === record.generation ? { repositoryContext: repositoryGuidanceSummary(cached.snapshot) } : {})
    };
  }

  /** Adds the lifetime block, and a lease warning when the instance ceiling capped the requested lifetime. */
  private withOpenedLifetime(
    data: Record<string, unknown>,
    record: WorkspaceRecord,
    request: { ttlSeconds?: number | undefined; idleTtlSeconds?: number | undefined }
  ): Record<string, unknown> {
    // A record persisted before open requests were fingerprinted replays any request, so its original
    // lifetime request is unknown and is not compared with this one.
    const lifetime = openedLifetime(record, record.requestFingerprint ? request : {}, this.config.idleTtlSeconds);
    if (!lifetime.capped) return { ...data, lifetime };
    const existing = Array.isArray(data.leaseWarnings) ? data.leaseWarnings as string[] : [];
    const warning = `Requested lifetime ${lifetime.requestedSeconds}s exceeds the instance maximum; granted ${lifetime.grantedSeconds}s (hardExpiresAt ${String(data.hardExpiresAt)}).`;
    return { ...data, lifetime, leaseWarnings: [...existing, warning] };
  }

  /**
   * Resolves the workspace's repository-guidance snapshot. The worker compares candidate file
   * identities against the cached fingerprint, so an unchanged checkout costs one stat pass and
   * reuses the digest-addressed snapshot instead of re-reading guidance for every agent.
   */
  async repositoryGuidance(record: WorkspaceRecord, signal?: AbortSignal): Promise<{ snapshot: RepositoryGuidanceSnapshot; reused: boolean }> {
    const cacheKey = guidanceCacheKey(record);
    const cached = this.guidanceCache.get(cacheKey);
    const known = cached && cached.generation === record.generation ? cached : undefined;
    const response = await this.runWorker(
      record, 'workspace_bootstrap_context', { timeoutMs: 10_000, ...(known ? { knownFingerprint: known.fingerprint } : {}) }, signal
    );
    const data = response.ok && response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : undefined;
    const fingerprint = typeof data?.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(data.fingerprint) ? data.fingerprint : undefined;
    if (!data || !fingerprint) throw new HarnessError('UNAVAILABLE', 'repository guidance could not be scanned', 503, true);
    if (data.unchanged === true && known && known.fingerprint === fingerprint) return { snapshot: known.snapshot, reused: true };
    if (data.unchanged === true) throw new HarnessError('UNAVAILABLE', 'repository guidance scan returned no snapshot', 503, true);
    const snapshot = buildRepositoryGuidanceSnapshot(data.manifest);
    // A scan the clock cut short is used once but never cached, so a slow open cannot pin an
    // incomplete snapshot for every later agent. A workspace closed mid-scan is not re-cached.
    const current = this.store.byId(record.id);
    if (!snapshot.truncationReasons.includes('time-limit') && current?.status === 'ACTIVE' && current.generation === record.generation) {
      this.guidanceCache.set(cacheKey, { generation: record.generation, fingerprint, snapshot });
    }
    return { snapshot, reused: false };
  }

  /** The stdout cap a worker call is read under; a response past it is cut and fails to parse. */
  private workerResponseMaxBytes(): number {
    return Math.min(67_108_864, Math.max(this.config.maxOutputBytes, 262_144) * 6 + 8_192);
  }

  private async runWorker(
    record: WorkspaceRecord,
    /**
     * `skills_roster` is executed by the worker but is not a public operation: it feeds the suggestion
     * engine rather than a caller, so it stays out of the shared operation enum and is named here.
     */
    operation: RunnerOperation | 'skills_roster' | 'workspace_bootstrap_context' | 'mission_git',
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    if (operation === 'skills_run') {
      return await this.runSkillInHelperContainer(record, input, signal);
    }
    if (!record.containerName) throw new HarnessError('UNAVAILABLE', 'workspace executor is unavailable', 503, true);
    const containerName = record.containerName;
    // A hook run that names no timeout uses its manifest value, which only the worker reads, so the
    // executor call allows the largest bound the worker enforces on that value.
    const timeout = typeof input.timeoutMs === 'number'
      ? input.timeoutMs + 5_000
      : (operation === 'hooks_run' ? COMMAND_MAX_TIMEOUT_MS : 60_000) + 5_000;
    const operationId = (typeof input.operationId === 'string' && input.operationId) || opaqueId('op');
    const pidFile = `/tmp/cloud-harness-operations/${operationId}.pid`;
    const jsonMaxBytes = this.workerResponseMaxBytes();
    this.operations.registerGenericOperation({
      id: operationId,
      workspaceId: record.id,
      kind: operation,
      deadlineMs: Date.now() + timeout,
      container: containerName,
      // A scoped call runs inside its checkout; an unscoped one at its cwd below the tree root.
      cwd: record.repositoryScope?.subpath ?? (typeof input.cwd === 'string' ? input.cwd : '.')
    });

    let result;
    try {
      result = await runDocker([
        'exec', '-i', ...scopedWorkerArgs(record), containerName, '/usr/bin/setsid', '--wait', '/opt/harness/worker-runner.sh', operationId
      ], {
        stdin: JSON.stringify({ operation, input }), timeoutMs: Math.min(timeout, 305_000), maxBytes: jsonMaxBytes,
        abortKillGraceMs: 2_000,
        ...(signal ? { signal } : {})
      });
    } catch (error) {
      this.operations.updateGenericOperation(operationId, {
        status: signal?.aborted ? 'cancelled' : 'failed',
        error: { code: signal?.aborted ? 'CANCELLED' : 'INTERNAL_ERROR', message: error instanceof Error ? error.message : 'worker failed', retryable: false }
      });
      if (signal?.aborted) {
        await terminateContainerProcessGroup(containerName, pidFile);
        throw new HarnessError('CANCELLED', 'request cancelled', 499, false);
      }
      throw error;
    }
    const redactor = this.getRedactor(record.id);
    if (result.exitCode !== 0) {
      const rawError = result.stderr || result.stdout || 'worker failed';
      const sanitized = redactor.sanitizeString(rawError);
      this.operations.updateGenericOperation(operationId, {
        status: 'failed',
        error: { code: 'INTERNAL_ERROR', message: sanitized.slice(0, 2_000), retryable: true }
      });
      throw new HarnessError('INTERNAL_ERROR', `worker failed: ${sanitized}`.slice(0, 2_000), 500, true);
    }
    try {
      const parsed = RunnerResponseSchema.parse(JSON.parse(result.stdout));
      const sanitized = redactor.sanitizeObject(parsed);
      this.operations.updateGenericOperation(operationId, {
        status: sanitized.ok ? 'completed' : 'failed',
        result: sanitized.data,
        error: sanitized.error
      });
      return {
        ...sanitized,
        data: sanitized.data && typeof sanitized.data === 'object' ? { ...sanitized.data, operationId } : sanitized.data
      };
    } catch {
      this.operations.updateGenericOperation(operationId, {
        status: 'failed',
        error: { code: 'INTERNAL_ERROR', message: 'worker returned an invalid bounded result', retryable: true }
      });
      throw new HarnessError('INTERNAL_ERROR', 'worker returned an invalid bounded result', 500, true);
    }
  }

  private async runRecoveryWorker(
    record: WorkspaceRecord,
    operation: RunnerOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    writable = false,
    /** A paused executor cannot take a `docker exec`, so the check runs in a read-only helper instead. */
    executorPaused = false
  ): Promise<RunnerResponse> {
    if (record.containerName && !executorPaused) {
      return await this.runWorker(record, operation, input, signal);
    }
    const helperName = `chm-rec-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
    const mode = writable ? 'rw' : 'ro';
    const jsonMaxBytes = this.workerResponseMaxBytes();
    try {
      const result = await runDocker([
        'run', '-i', '--rm', '--name', helperName,
        '--label', 'cloud-harness.role=recover-helper', '--label', 'cloud-harness.ephemeral=true',
        '--label', `cloud-harness.instance=${this.instanceId}`, '--label', `cloud-harness.workspace=${record.id}`,
        '--network', 'none', '--user', '10001:10001',
        '--read-only',
        '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=64m',
        '--pids-limit', '64', '--memory', '256m', '--memory-swap', '256m', '--cpus', '1',
        '--volume', `${record.workspacePath}/repo:/workspace:${mode}`,
        '--workdir', '/workspace',
        ...scopedWorkerArgs(record),
        '--env', 'HOME=/tmp/cloud-harness-home',
        '--entrypoint', '/opt/harness/worker-runner.sh',
        this.config.executorImage,
        opaqueId('rec')
      ], {
        stdin: JSON.stringify({ operation, input }),
        timeoutMs: 60_000,
        maxBytes: jsonMaxBytes,
        ...(signal ? { signal } : {})
      });
      if (result.exitCode !== 0) throw new HarnessError('INTERNAL_ERROR', `recovery worker failed: ${result.stderr || result.stdout}`.slice(0, 2_000), 500, true);
      return RunnerResponseSchema.parse(JSON.parse(result.stdout));
    } finally {
      await removeContainer(helperName);
    }
  }

  private async runGitTransferHelper(
    record: WorkspaceRecord,
    mode: 'fetch' | 'import' | 'stage-push' | 'inspect' | 'push',
    transferName: string,
    argument: string,
    token: string | undefined,
    expectedRemoteOid: string | undefined,
    signal?: AbortSignal,
    historySpec = '',
    redact: readonly string[] = []
  ) {
    const helperName = `chm-git-${mode.replaceAll('-', '').slice(0, 5)}-${randomBytes(6).toString('hex')}`;
    const network = mode === 'fetch' || mode === 'push' ? 'bridge' : 'none';
    const releaseTreeWriter = this.claimTreeWriter(record);
    try {
      if (mode === 'stage-push') await this.createTransferDirectory(join(record.workspacePath, transferName));
      const output = await runDocker([
        'run', '-i', '--rm', '--pull', 'never', '--name', helperName,
        '--label', 'cloud-harness.role=git-transfer-helper', '--label', 'cloud-harness.ephemeral=true',
        '--label', `cloud-harness.instance=${this.instanceId}`, '--label', `cloud-harness.workspace=${record.id}`,
        '--network', network, '--user', '10001:10001', '--read-only',
        '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '128', '--memory', '512m', '--memory-swap', '512m', '--cpus', '1',
        '--env', 'HOME=/tmp/cloud-harness-home', '--env', 'GIT_CONFIG_NOSYSTEM=1', '--env', 'GIT_TERMINAL_PROMPT=0',
        ...gitTransferVolumes(mode, record.workspacePath, transferName),
        '--entrypoint', '/opt/harness/git-transfer-helper.sh',
        this.config.executorImage, mode, record.repositoryUrl, checkoutJobPath(record), gitTransferRepositoryPath(transferName), argument, expectedRemoteOid ?? '', historySpec
      ], {
        // An inspection is decided on, not shown, so it is never capped by the operator's output cap: a commit
        // that passed the checkout gate must not be refused at push for its size. Its answer holds the commit
        // object in base64 (4/3 of its size) and the path listing, each read within CODING_GIT_MAX_BYTES on
        // the checkout, so three times that cap holds both (4/3 + 1, with room for the framing lines).
        stdin: `${token ?? ''}\n`, timeoutMs: 120_000, maxBytes: mode === 'inspect' ? 3 * CODING_GIT_MAX_BYTES : this.config.maxOutputBytes,
        ...(signal ? { signal } : {})
      });
      // Cleaned before the output is classified, thrown, or returned: it may echo the token it ran with.
      const credentials = [token, ...redact];
      const result = {
        ...output,
        stdout: redactCredentials(output.stdout, credentials),
        stderr: redactCredentials(output.stderr, credentials)
      };
      if (result.exitCode !== 0) {
        const action = mode === 'push' ? 'push' : mode === 'fetch' ? 'fetch' : 'transfer';
        // `push --porcelain` writes each ref's status line (`[rejected] (stale info)`, `[remote rejected]`)
        // to stdout while stderr carries only the summary and `remote:` lines, so classify on both.
        const errText = mode === 'push' ? [result.stderr, result.stdout].filter(Boolean).join('\n') : result.stderr || result.stdout;
        if (mode === 'push') {
          // The remote received the push and refused it by policy (branch protection, a ruleset, a
          // pre-receive hook, or a missing App permission), so retrying the same push cannot succeed.
          if (/\[remote rejected\]|^remote: error: GH0\d\d:/m.test(errText)) {
            const missingWorkflowsPermission = /without [`'"]?workflows[`'"]? permission|create or update workflow/i.test(errText);
            throw new HarnessError(
              missingWorkflowsPermission ? 'GITHUB_PERMISSION_MISSING' : 'FORBIDDEN',
              (missingWorkflowsPermission
                ? `Git push rejected: the credential lacks the GitHub workflows permission needed to change .github/workflows (${errText})`
                : `Git push rejected by the remote's branch protection, ruleset, or hook (${errText})`).slice(0, 2_000),
              403,
              false,
              { expectedRemoteOid }
            );
          }
          // The staged clone holds only branches and tags, so a source such as a remote-tracking ref never
          // reaches the remote; retrying cannot help.
          if (/src refspec .* does not match any/.test(errText)) {
            throw new HarnessError('INVALID_INPUT', `Git push source does not name a local branch, tag, or HEAD (${errText})`.slice(0, 2_000), 400, false);
          }
          if (/\[rejected\]|\(stale info\)|lease rejected:|non-fast-forward|fetch first/.test(errText)) {
            throw new HarnessError('CONFLICT', `Git push rejected: remote ref has diverged or force-with-lease failed (${errText})`.slice(0, 2_000), 409, false, {
              expectedRemoteOid,
              resumeAction: 'reconcile_push'
            });
          }
          if (errText.includes('Connection timed out') || errText.includes('Connection reset') || errText.includes('timed out') || errText.includes('Could not resolve host')) {
            throw new HarnessError('UNKNOWN_REMOTE_STATE', `Git push was interrupted by network failure (${errText})`.slice(0, 2_000), 504, true, {
              expectedRemoteOid,
              resumeAction: 'reconcile_push'
            });
          }
        }
        throw new HarnessError('UNAVAILABLE', `Git ${action} failed: ${errText}`.slice(0, 2_000), 502, true);
      }
      return result;
    } finally {
      try { await removeContainer(helperName); } finally { releaseTreeWriter(); }
    }
  }

  private async withPausedExecutor<T>(record: WorkspaceRecord, action: () => Promise<T>, purpose = 'an atomic Git transfer'): Promise<T> {
    const { value, resumed } = await this.runWithPausedExecutor(record, action, purpose);
    if (!resumed) throw new HarnessError('UNAVAILABLE', `executor could not be resumed after ${purpose}`, 503, true);
    return value;
  }

  /**
   * Pauses the executor for `action` and always tries to resume it. A pause that fails or times out may still
   * have taken effect in the daemon, so it is undone before the refusal. `resumed: false` reports an executor
   * left paused after a completed action; the caller decides whether that action's result still stands.
   */
  private async runWithPausedExecutor<T>(record: WorkspaceRecord, action: () => Promise<T>, purpose: string): Promise<{ value: T; resumed: boolean }> {
    const containerName = record.containerName;
    if (!containerName) throw new HarnessError('UNAVAILABLE', 'workspace executor is unavailable', 503, true);
    if (this.pausedExecutors.has(record.id)) {
      throw new HarnessError('UNAVAILABLE', `executor could not be paused for ${purpose}: it is paused for another change; retry shortly`, 503, true);
    }
    if (this.repairingExecutors.has(record.id)) {
      throw new HarnessError('UNAVAILABLE', `executor could not be paused for ${purpose}: it is being recovered; retry shortly`, 503, true);
    }
    if (this.agentSandboxes.creating(record.id)) {
      throw new HarnessError('UNAVAILABLE', `executor could not be paused for ${purpose}: the agent tool sandbox is starting; retry shortly`, 503, true);
    }
    this.pausedExecutors.add(record.id);
    try {
      const paused = await runDocker(['pause', containerName], { timeoutMs: 30_000, maxBytes: 8_192 }).catch(() => undefined);
      if (paused?.exitCode !== 0) {
        await this.resumeExecutor(containerName);
        throw new HarnessError('UNAVAILABLE', `executor could not be paused for ${purpose}`, 503, true);
      }
      // The agent tool sandbox mounts the same tree, so it is removed rather than paused: nothing an agent
      // started there can write meanwhile, and the next agent tool call recreates it.
      try {
        await this.agentSandboxes.remove(record.id);
      } catch {
        await this.resumeExecutor(containerName);
        throw new HarnessError('UNAVAILABLE', `the agent tool sandbox could not be stopped for ${purpose}`, 503, true);
      }
      let value: T | undefined;
      let actionError: unknown;
      try {
        value = await action();
      } catch (error) { actionError = error; }
      const resumed = await this.resumeExecutor(containerName);
      if (!resumed) console.warn('[runner] executor could not be resumed', record.id, purpose);
      if (actionError) throw actionError;
      return { value: value as T, resumed };
    } finally {
      this.pausedExecutors.delete(record.id);
    }
  }

  /** Unpauses an executor, retrying with a short backoff; an executor that is not paused counts as resumed. */
  private async resumeExecutor(containerName: string): Promise<boolean> {
    for (const delayMs of EXECUTOR_RESUME_RETRY_DELAYS_MS) {
      if (delayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      const resumed = await runDocker(['unpause', containerName], { timeoutMs: 30_000, maxBytes: 8_192 }).catch(() => undefined);
      if (resumed && (resumed.exitCode === 0 || /is not paused/i.test(resumed.stderr))) return true;
    }
    return false;
  }

  /**
   * Resumes this workspace's own managed executor when a failed resume left it paused. Callers have already
   * refused while this runner holds the pause, and a container without this workspace's managed labels is left
   * as it is. Returns false only when resuming this workspace's executor failed.
   */
  private async resumeLeftoverPause(record: WorkspaceRecord, inspected: Record<string, unknown>): Promise<boolean> {
    const state = inspected.State as { Paused?: boolean } | undefined;
    if (!state?.Paused || !record.containerName) return true;
    const labels = (inspected.Config as { Labels?: Record<string, string> } | undefined)?.Labels ?? {};
    if (labels['cloud-harness.managed'] !== 'true' || labels['cloud-harness.instance'] !== this.instanceId || labels['cloud-harness.workspace'] !== record.id) {
      return true;
    }
    return await this.resumeExecutor(record.containerName);
  }

  /**
   * Runs a host-side check-and-change of the workspace tree while nothing in the workspace can write to it.
   * Node's recursive `rm` re-resolves every path it descends, so a link swapped in mid-removal would be
   * followed; freezing the writers is what keeps a verified path verified. The executor (and every process
   * exec'd into it) is paused for the whole action, a privileged or transfer helper that mounts the tree
   * read-write may neither be running nor start meanwhile, and any other running workspace container
   * refuses the change. Agent containers mount no workspace tree; they reach it through the executor.
   * Every failure to establish the freeze refuses the change instead of running it unfrozen.
   */
  private async withFrozenWorkspaceTree<T>(record: WorkspaceRecord, action: () => Promise<T>): Promise<{ value: T; resumed: boolean }> {
    if (this.frozenTrees.has(record.id)) throw new HarnessError('CONFLICT', 'the workspace tree is frozen for another change; retry shortly', 409, true);
    this.frozenTrees.add(record.id);
    try {
      if ((this.treeWriters.get(record.id) ?? 0) > 0) {
        throw new HarnessError('CONFLICT', 'a privileged command or Git transfer is writing to the workspace tree; retry once it finishes', 409, true);
      }
      return await this.runWithPausedExecutor(record, async () => {
        await this.assertNoOtherTreeContainers(record);
        return await action();
      }, 'a repository change');
    } finally {
      this.frozenTrees.delete(record.id);
    }
  }

  private async assertNoOtherTreeContainers(record: WorkspaceRecord): Promise<void> {
    const listed = await runDocker([
      'ps', '--filter', `label=cloud-harness.instance=${this.instanceId}`, '--filter', `label=cloud-harness.workspace=${record.id}`,
      '--format', '{{.Names}}\t{{.Label "cloud-harness.agent-container"}}'
    ], { timeoutMs: 30_000, maxBytes: 65_536 });
    if (listed.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'the workspace containers could not be listed for a repository change', 503, true);
    const others = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
      .map((line) => line.split('\t'))
      .filter(([name, agent]) => name !== record.containerName && agent !== 'true')
      .map(([name]) => name!);
    if (others.length > 0) {
      throw new HarnessError('CONFLICT', `another container is using the workspace tree (${others.slice(0, 3).join(', ')}); retry once it finishes`, 409, true);
    }
  }

  /**
   * Counts a helper that mounts the workspace tree read-write until the returned release runs; none may
   * start while the tree is frozen. The check and the count are synchronous, so a freeze either sees the
   * helper or the helper sees the freeze.
   */
  private claimTreeWriter(record: WorkspaceRecord): () => void {
    if (this.frozenTrees.has(record.id)) {
      throw new HarnessError('CONFLICT', 'the workspace tree is briefly frozen for a repository change; retry shortly', 409, true);
    }
    this.treeWriters.set(record.id, (this.treeWriters.get(record.id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.treeWriters.get(record.id) ?? 1) - 1;
      if (remaining > 0) this.treeWriters.set(record.id, remaining);
      else this.treeWriters.delete(record.id);
    };
  }

  private async currentBranch(record: WorkspaceRecord, signal?: AbortSignal): Promise<string> {
    if (record.containerName) {
      const result = await runDocker([
        'exec', ...scopedWorkdirArgs(record), record.containerName, 'git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', 'branch', '--show-current'
      ], { timeoutMs: 30_000, maxBytes: 8_192, ...(signal ? { signal } : {}) });
      if (result.exitCode !== 0) throw new HarnessError('CONFLICT', 'current Git branch could not be determined', 409, false);
      return result.stdout.trim();
    }
    const helperName = `chm-br-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
    try {
      const result = await runDocker([
        'run', '--rm', '--name', helperName,
        '--label', 'cloud-harness.ephemeral=true',
        '--network', 'none', '--user', '10001:10001', '--read-only',
        '--volume', `${record.workspacePath}/repo:/workspace:ro`,
        '--workdir', checkoutContainerPath(record),
        '--entrypoint', 'git',
        this.config.executorImage,
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', 'branch', '--show-current'
      ], { timeoutMs: 30_000, maxBytes: 8_192, ...(signal ? { signal } : {}) });
      if (result.exitCode !== 0) throw new HarnessError('CONFLICT', 'current Git branch could not be determined', 409, false);
      return result.stdout.trim();
    } finally {
      await removeContainer(helperName);
    }
  }
  /**
   * Moves the checkout's remote-tracking ref to what a successful push left on the remote. The push runs
   * from a separate transfer repository, so without this the checkout keeps reporting pushed commits as
   * not on any remote. It is best-effort: a stale ref only makes the auto-close check keep the workspace.
   */
  private async trackPushedBranch(record: WorkspaceRecord, refspec: string, commit: string | null, signal?: AbortSignal): Promise<void> {
    const destination = refspec.split(':')[1] ?? '';
    if (!destination.startsWith('refs/heads/')) return;
    const branch = destination.slice('refs/heads/'.length);
    await this.runRecoveryWorker(record, 'workspace_recover', { mode: 'track_push', branch, commit }, signal, true).catch(() => undefined);
  }

  private async currentHead(record: WorkspaceRecord, signal?: AbortSignal, revision = 'HEAD'): Promise<string> {
    const revParse = revision === 'HEAD' ? ['rev-parse', 'HEAD'] : ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`];
    const unresolved = revision === 'HEAD' ? 'current Git HEAD could not be determined' : `Git revision ${revision} could not be resolved`;
    const result = await this.runCheckoutGit(record, revParse, 8_192, signal);
    if (result.exitCode !== 0) throw new HarnessError('CONFLICT', unresolved, 409, false);
    return result.stdout.trim();
  }

  /**
   * Runs a read-only Git command in the checkout: in the executor when it runs, else in a one-shot
   * network-disabled helper that mounts the checkout read-only. Hooks and pagers are off.
   */
  private async runCheckoutGit(record: WorkspaceRecord, gitArgs: string[], maxBytes: number, signal?: AbortSignal): Promise<CommandResult> {
    const options = { timeoutMs: 30_000, maxBytes, ...(signal ? { signal } : {}) };
    if (record.containerName) {
      return await runDocker([
        'exec', ...scopedWorkdirArgs(record), record.containerName, 'git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', ...gitArgs
      ], options);
    }
    const helperName = `chm-hd-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
    try {
      return await runDocker([
        'run', '--rm', '--name', helperName,
        '--label', 'cloud-harness.ephemeral=true',
        '--network', 'none', '--user', '10001:10001', '--read-only',
        '--volume', `${record.workspacePath}/repo:/workspace:ro`,
        '--workdir', checkoutContainerPath(record),
        '--entrypoint', 'git',
        this.config.executorImage,
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', ...gitArgs
      ], options);
    } finally {
      await removeContainer(helperName);
    }
  }

  /**
   * The branch's remote object ID, `null` when the remote answered that the branch does not exist, or
   * `undefined` when the probe was indeterminate: the helper could not run, or GitHub could not be asked.
   * With a user credential a 401 recovers it once, a revoked authorization throws
   * `GITHUB_USER_AUTHORIZATION_REQUIRED`, and a SAML refusal is the per-organization error, so a
   * lifecycle or policy decision is never reported as an unknown remote state.
   */
  private async probeRemoteRefOid(record: WorkspaceRecord, branch: string, credential: RepositoryCredential | undefined, signal?: AbortSignal): Promise<string | null | undefined> {
    const repositoryUrl = await validateRepositoryUrl(record.repositoryUrl, this.config.allowedGitHosts);
    // Every credential this probe used: its output is cleaned of all of them before it is read.
    const usedTokens: string[] = [];
    const probe = async (token: string | undefined) => {
      if (token) usedTokens.push(token);
      const helperName = `chm-probe-${randomBytes(6).toString('hex')}`;
      try {
        const askpassScript = `#!/usr/bin/env bash
case \${1:-} in
  *Username*) printf '%s\\n' x-access-token ;;
  *) printf '%s\\n' "$CLOUD_HARNESS_GIT_TOKEN" ;;
esac
`;
        const output = await runDocker([
          'run', '-i', '--rm', '--name', helperName,
          '--label', 'cloud-harness.role=probe-helper', '--label', 'cloud-harness.ephemeral=true',
          '--network', 'bridge', '--user', '10001:10001', '--read-only',
          '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--env', 'HOME=/tmp/cloud-harness-home', '--env', 'GIT_CONFIG_NOSYSTEM=1', '--env', 'GIT_TERMINAL_PROMPT=0',
          '--entrypoint', '/bin/bash', this.config.executorImage,
          '-c',
          `token=; IFS= read -r token || true;
if [[ -n $token ]]; then
  printf '%s\\n' '${askpassScript}' > /tmp/askpass;
  chmod 0700 /tmp/askpass;
  export CLOUD_HARNESS_GIT_TOKEN=$token;
  export GIT_ASKPASS=/tmp/askpass;
fi;
git -c http.followRedirects=false -c core.hooksPath=/dev/null ls-remote "$1" "$2"
`,
          'probe-helper', repositoryUrl.toString(), `refs/heads/${branch}`
        ], {
          stdin: `${token ?? ''}\n`,
          timeoutMs: 30_000,
          maxBytes: 65_536,
          ...(signal ? { signal } : {})
        });
        return { ...output, stdout: redactCredentials(output.stdout, usedTokens), stderr: redactCredentials(output.stderr, usedTokens) };
      } catch {
        return undefined;
      } finally {
        await removeContainer(helperName);
      }
    };
    let result = await probe(credential?.token);
    if (result && result.exitCode !== 0 && credential?.source === 'github-user') {
      if (isGitHubCredentialRejection(`${result.stderr}\n${result.stdout}`)) {
        const recovered = await this.recoverUserCredential(record.ownerId, credential);
        result = await probe(recovered.token);
      }
      if (result && result.exitCode !== 0 && isGitHubSamlRefusal(`${result.stderr}\n${result.stdout}`)) {
        throw githubSamlRefusal(this.repositoryOwner(repositoryUrl));
      }
    }
    if (!result || result.exitCode !== 0) return undefined;
    const line = result.stdout.trim().split('\n')[0];
    const oid = line?.split(/\s+/)[0];
    return oid || null;
  }

  private async remoteFetch(record: WorkspaceRecord, remoteRef: string | undefined, signal?: AbortSignal, historySpec = '') {
    const repositoryUrl = await validateRepositoryUrl(record.repositoryUrl, this.config.allowedGitHosts);
    const credential = await this.repositoryToken(record.ownerId, repositoryUrl, 'read');
    const transferName = `git-transfer-${randomBytes(12).toString('hex')}`;
    try {
      // One private transfer directory per logical fetch, including a user-token refresh retry.
      // The helper can safely reinitialize its own bare repository; the checkout is never mounted.
      await this.createTransferDirectory(join(record.workspacePath, transferName));
      const fetched = await this.runWithCredential(record.ownerId, repositoryUrl, credential, async (token, usedTokens) =>
        await this.runGitTransferHelper(record, 'fetch', transferName, remoteRef ?? '', token, undefined, signal, historySpec, usedTokens)
      );
      const imported = record.containerName
        ? await this.withPausedExecutor(record, async () =>
            await this.runGitTransferHelper(record, 'import', transferName, remoteRef ?? '', undefined, undefined, signal, historySpec)
          )
        : await this.runGitTransferHelper(record, 'import', transferName, remoteRef ?? '', undefined, undefined, signal, historySpec);
      return { fetched, imported };
    } finally {
      await this.safeRemovePath(join(record.workspacePath, transferName));
    }
  }

  /** The registry of a workspace: its multi-repository rows, or the synthesized entry of its one checkout. */
  workspaceRepositoryEntries(record: WorkspaceRecord): { multiRepository: boolean; entries: WorkspaceRepositoryRecord[] } {
    const rows = this.store.workspaceRepositories(record.id);
    return rows.length > 0 ? { multiRepository: true, entries: rows } : { multiRepository: false, entries: [legacyRepositoryEntry(record)] };
  }

  /**
   * Resolves `repositoryId` to a record view of one checkout. A single-repository workspace accepts its
   * own id or alias and keeps the unscoped record, so its calls are unchanged; the selector is dropped from
   * `validated` so idempotency fingerprints match calls without it. In a multi-repository workspace the
   * selector is normalized to the stable id, Git-bound operations require it (unless only one repository
   * exists), and command tools that take a `cwd` are rebased onto the chosen checkout.
   */
  private scopeRecordForOperation(record: WorkspaceRecord, operation: RunnerOperation, validated: Record<string, unknown>): WorkspaceRecord {
    // Owner-, project- and workspace-scoped memories and knowledge do not belong to a checkout, so only
    // a repository-scoped call falls back to the primary repository.
    const primaryDefault = REPOSITORY_PRIMARY_DEFAULT.has(operation)
      && (!MEMORY_OPERATIONS.has(operation) || validated.scope === 'repository');
    const mode = REPOSITORY_SELECTOR_REQUIRED.has(operation) ? 'required' : primaryDefault ? 'primary' : 'optional';
    const { entry, scoped } = this.resolveRepositoryView(record, validated, mode, operation);
    if (!entry) return scoped;
    if (CWD_REBASED_OPERATIONS.has(operation)) {
      const cwd = String(validated.cwd ?? '.').replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '');
      validated.cwd = cwd === '' || cwd === '.' ? repositorySubpath(entry.alias) : `${repositorySubpath(entry.alias)}/${cwd}`;
    }
    return scoped;
  }

  /**
   * The view workspace-level guidance reads: the primary checkout of a multi-repository workspace, so
   * open, its replay, and agent bootstrap all describe the same repository. Unchanged for one repository.
   */
  private primaryRecordView(record: WorkspaceRecord): WorkspaceRecord {
    const { multiRepository, entries } = this.workspaceRepositoryEntries(record);
    const primary = multiRepository ? entries.find((entry) => entry.primary) ?? entries[0] : undefined;
    return primary ? scopedRecordView(record, primary) : record;
  }

  /**
   * The shared selector resolution. `optional` leaves an unselected multi-repository call on the tree root,
   * `required` refuses it unless only one repository exists, and `primary` falls back to the primary one.
   */
  private resolveRepositoryView(
    record: WorkspaceRecord,
    validated: Record<string, unknown>,
    mode: 'optional' | 'required' | 'primary',
    operation: string
  ): { entry: WorkspaceRepositoryRecord | undefined; scoped: WorkspaceRecord } {
    const selector = validated.repositoryId as string | undefined;
    const { multiRepository, entries } = this.workspaceRepositoryEntries(record);
    let entry = selector === undefined ? undefined : findRepository(entries, selector);
    if (selector !== undefined && !entry) throw unknownRepository(entries, selector);
    if (!multiRepository) {
      delete validated.repositoryId;
      return { entry: undefined, scoped: record };
    }
    if (!entry && mode === 'primary') entry = entries.find((candidate) => candidate.primary) ?? entries[0];
    if (!entry && mode === 'required') {
      if (entries.length !== 1) {
        throw new HarnessError('INVALID_INPUT', `${operation} needs repositoryId in a multi-repository workspace; choose one of: ${entries.map((candidate) => candidate.alias).join(', ')}`, 400, false);
      }
      entry = entries[0];
    }
    if (!entry) return { entry: undefined, scoped: record };
    const scoped = scopedRecordView(record, entry);
    // The executor can replace repos/<alias> with a symlink to a sibling checkout or elsewhere; a scoped call
    // then refuses to follow it instead of operating, or confining the worker, on the link's target.
    let checkout: ReturnType<typeof lstatSync> | undefined;
    try { checkout = lstatSync(checkoutHostPath(scoped)); } catch { checkout = undefined; }
    if (!checkout?.isDirectory()) {
      throw new HarnessError('CONFLICT', `repository ${entry.alias} checkout at ${repositorySubpath(entry.alias)} is missing or is not a directory`, 409, false);
    }
    validated.repositoryId = entry.id;
    return { entry, scoped };
  }

  /**
   * The canonical host path of a checkout, for host-side reads and removal. The executor can replace
   * `repos/` or `repos/<alias>` with a symlink, so each component below the tree root must be a real
   * directory and the resolved path must be exactly the expected one; nothing here follows a link.
   */
  private async verifiedCheckoutPath(view: WorkspaceRecord): Promise<string> {
    const treeRoot = await realpath(join(view.workspacePath, 'repo'));
    if (!view.repositoryScope) return treeRoot;
    const { alias, subpath } = view.repositoryScope;
    const repositoriesDirectory = join(treeRoot, REPOSITORIES_DIRECTORY);
    const checkout = join(repositoriesDirectory, alias);
    for (const path of [repositoriesDirectory, checkout]) {
      const stats = await lstat(path).catch(() => undefined);
      if (!stats?.isDirectory()) throw new HarnessError('CONFLICT', `repository ${alias} checkout at ${subpath} is missing or is not a directory`, 409, false);
    }
    if (await realpath(checkout) !== checkout) {
      throw new HarnessError('CONFLICT', `repository ${alias} checkout at ${subpath} does not resolve inside the workspace tree`, 409, false);
    }
    return checkout;
  }

  /**
   * Adds or removes one checkout of a multi-repository workspace. Both are fenced by the workspace
   * generation (the mutation lease and the registry transaction), keyed by the caller's idempotency key,
   * and serialized per workspace so two changes never race for one `repos/<alias>` directory.
   */
  private async changeRepositories(ownerId: string, operation: 'workspace_repo_add' | 'workspace_repo_remove', validated: Record<string, unknown>): Promise<RunnerResponse> {
    const record = this.touch(this.requireWorkspace(ownerId, validated.workspaceId as string | undefined, true, false));
    const key = validated.idempotencyKey as string;
    const request = operation === 'workspace_repo_add'
      ? { operation, url: validated.url, alias: validated.alias, ref: validated.ref ?? null, access: validated.access }
      : { operation, repositoryId: validated.repositoryId };
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const replay = this.store.repositoryChangeReplay(ownerId, record.id, key);
    if (replay) {
      if (replay.fingerprint !== fingerprint) {
        throw new HarnessError('CONFLICT', 'Idempotency key reused with different repository change parameters', 409, false);
      }
      return parseCachedResponse(replay.resultJson);
    }
    const { multiRepository, entries } = this.workspaceRepositoryEntries(record);
    if (!multiRepository) {
      throw new HarnessError('INVALID_INPUT', `${operation} applies only to a multi-repository workspace; this workspace keeps its one checkout at the workspace root`, 400, false);
    }
    if (this.repositoryChanges.has(record.id)) {
      throw new HarnessError('CONFLICT', 'another repository change is in progress for this workspace', 409, true);
    }
    if (this.reposFinalizes.has(record.id)) {
      throw new HarnessError('CONFLICT', 'a workspace_repos_finalize is in progress for this workspace; retry the repository change after it ends', 409, true);
    }
    this.repositoryChanges.add(record.id);
    try {
      const change = { ownerId, record, entries, key, fingerprint };
      return await this.withMutationLease(record, () => operation === 'workspace_repo_add'
        ? this.addRepository(change, validated)
        : this.removeRepository(change, validated.repositoryId as string));
    } catch (error) {
      if (error instanceof RepositoryRegistryFenceError) throw new HarnessError('EXPIRED', error.message, 410, false);
      if (error instanceof RepositoryRegistryConflictError) throw new HarnessError('CONFLICT', error.message, 409, false);
      throw error;
    } finally {
      this.repositoryChanges.delete(record.id);
    }
  }

  /**
   * Finalizes several checkouts in the declared order. Each step is an ordinary `workspace_finalize` (and
   * `github_action` `pr_create`) call for the same principal with a derived idempotency key, so the
   * single-repository commit, push, read-only, and capability rules apply unchanged and a replay resolves a
   * recorded step through that step's own idempotency record instead of committing or pushing it again. The whole run holds the workspace mutation lease and is serialized per workspace.
   */
  private async finalizeRepositories(
    principal: PrincipalSelector | string,
    ownerId: string,
    validated: ReposFinalizeInput & { workspaceId?: string },
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    const record = this.touch(this.requireWorkspace(ownerId, validated.workspaceId, true, false));
    if (this.reposFinalizes.has(record.id)) {
      throw new HarnessError('CONFLICT', 'another workspace_repos_finalize is in progress for this workspace', 409, true);
    }
    if (this.repositoryChanges.has(record.id)) {
      throw new HarnessError('CONFLICT', 'a repository change is in progress for this workspace; retry workspace_repos_finalize after it ends', 409, true);
    }
    const recorded = this.store.reposFinalizeSteps(ownerId, record.id, validated.idempotencyKey);
    let plan: ReturnType<typeof resolveReposFinalizePlan>;
    try {
      plan = resolveReposFinalizePlan(this.workspaceRepositoryEntries(record).entries, validated);
    } catch (error) {
      // A repository an earlier run with this key recorded may have been removed since. Its steps can no
      // longer run, so a replay naming the same repositories in the same order reports the recorded status.
      const sameSteps = recorded.length === validated.repositories.length && validated.repositories.every((step, index) =>
        step.repositoryId === recorded[index]!.repositoryId || step.repositoryId === recorded[index]!.alias);
      if (sameSteps && error instanceof HarnessError && error.code === 'INVALID_INPUT') {
        return reposFinalizeResponse(record.id, recorded, true, validated.continueOnFailure);
      }
      throw error;
    }
    this.reposFinalizes.add(record.id);
    try {
      return await this.withMutationLease(record, () => runReposFinalize({
        store: this.store,
        ownerId,
        workspaceId: record.id,
        input: validated,
        plan,
        execute: (operation, input) => this.execute(principal, operation, input, signal),
        ...(signal ? { signal } : {})
      }));
    } finally {
      this.reposFinalizes.delete(record.id);
    }
  }

  /**
   * Clones the new repository with the same helper as open, then moves it to `repos/<alias>` and registers
   * it in one frozen step. The row is written only after the clone succeeded and the workspace stayed inside
   * its disk bounds; any failure removes only the directory this call created, never one found in its place.
   */
  private async addRepository(change: RepositoryChange, validated: Record<string, unknown>): Promise<RunnerResponse> {
    const { ownerId, record, entries } = change;
    const alias = validated.alias as string;
    const requestedUrl = validated.url as string;
    if (entries.some((entry) => entry.alias === alias)) throw new HarnessError('INVALID_INPUT', `duplicate repository alias: ${alias}`, 400, false);
    if (entries.some((entry) => normalizedRepositoryUrlKey(entry.repositoryUrl) === normalizedRepositoryUrlKey(requestedUrl))) {
      throw new HarnessError('INVALID_INPUT', 'duplicate repository URL', 400, false);
    }
    const limit = this.config.maxWorkspaceRepositories ?? DEFAULT_MAX_WORKSPACE_REPOSITORIES;
    if (entries.length >= limit) {
      throw new HarnessError('LIMIT_EXCEEDED', `a workspace holds at most ${limit} repositories on this instance; this one already holds ${entries.length}`, 400, false);
    }
    const url = await validateRepositoryUrl(requestedUrl, this.config.allowedGitHosts);
    const entry: WorkspaceRepositoryRecord = {
      id: opaqueId('repo'),
      workspaceId: record.id,
      alias,
      repositoryUrl: url.toString(),
      repositoryRef: (validated.ref as string | undefined) ?? null,
      access: validated.access === 'read-only' ? 'read-only' : 'read-write',
      position: Math.max(...entries.map((candidate) => candidate.position)) + 1,
      primary: false
    };
    const view = scopedRecordView(record, entry);
    await this.assertCheckoutPathFree(view);
    // The clone lands in a staging directory beside the tree, outside the executor's and the privileged and
    // skill helpers' mounts, so the executor can reach neither the clone nor its retry cleanup, and nothing it
    // writes is ever removed. Only the trusted clone, Git-transfer and size helpers mount the workspace root.
    const stagingName = `repository-add-${randomBytes(12).toString('hex')}`;
    const stagingRoot = join(record.workspacePath, stagingName);
    try {
      await mkdir(stagingRoot, { mode: 0o700 });
      await chmod(stagingRoot, 0o777);
      const staged = await this.clone(view, url, entry.repositoryRef ?? undefined, '', {
        hostPath: join(stagingRoot, alias),
        jobPath: `/job/${stagingName}/${alias}`
      });
      const violation = await this.resourceViolation(record);
      if (violation) throw new HarnessError('LIMIT_EXCEEDED', `${violation}; the new checkout was removed`, 507, false);
      const repositories = [...entries, entry];
      const result: RunnerResponse = {
        ok: true,
        message: `Repository ${alias} added`,
        data: {
          workspaceId: record.id,
          repository: publicRepositoryEntry(entry, true),
          repositories: repositories.map((candidate) => publicRepositoryEntry(candidate, true))
        },
        truncated: false
      };
      const { resumed } = await this.withFrozenWorkspaceTree(record, async () => {
        const identity = await this.placeStagedCheckout(view, staged);
        try {
          this.store.addWorkspaceRepository(entry, { generation: record.generation, limit, urlKey: normalizedRepositoryUrlKey }, {
            ownerId, key: change.key, operation: 'workspace_repo_add', fingerprint: change.fingerprint, resultJson: JSON.stringify(result)
          });
        } catch (error) {
          // An unregistered checkout would read as unsaved work and block auto-close, so the placed directory
          // is removed; a removal failure keeps the original error, and the leftover still blocks auto-close.
          await this.removeVerifiedCheckout(view, identity).catch(() => undefined);
          throw error;
        }
      });
      this.auditWorkspaceMutation(ownerId, 'workspace.repository_added', view, { operation: 'workspace_repo_add' });
      return resumed ? result : withExecutorLeftPaused(result);
    } catch (error) {
      if (error instanceof HarnessError && !(error.message.startsWith(`repository ${alias}`))) {
        throw new HarnessError(error.code, `repository ${alias}: ${error.message}`.slice(0, 2_000), error.status, error.retryable);
      }
      throw error;
    } finally {
      await this.safeRemovePath(stagingRoot).catch(() => undefined);
    }
  }

  /**
   * The new checkout's directory must not exist yet: anything already there is the caller's data. Returns
   * the checkout path below a `repos/` that is a real directory inside the tree.
   */
  private async assertCheckoutPathFree(view: WorkspaceRecord): Promise<string> {
    const { alias, subpath } = view.repositoryScope!;
    const treeRoot = await realpath(join(view.workspacePath, 'repo'));
    const repositoriesDirectory = join(treeRoot, REPOSITORIES_DIRECTORY);
    const stats = await lstat(repositoriesDirectory).catch(() => undefined);
    if (!stats?.isDirectory() || await realpath(repositoriesDirectory) !== repositoriesDirectory) {
      throw new HarnessError('CONFLICT', `${REPOSITORIES_DIRECTORY}/ is missing or is not a directory in the workspace tree`, 409, false);
    }
    const target = join(repositoriesDirectory, alias);
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing) {
      throw new HarnessError('CONFLICT', `${subpath} already exists in the workspace tree; move or delete it before adding repository ${alias}`, 409, false);
    }
    return target;
  }

  /**
   * Moves the staged clone to `repos/<alias>` inside a frozen tree. The path must still be free, so nothing
   * created there meanwhile is replaced, and the returned identity is the only directory a rollback removes.
   */
  private async placeStagedCheckout(view: WorkspaceRecord, staged: string): Promise<CheckoutIdentity> {
    const target = await this.assertCheckoutPathFree(view);
    const stats = await lstat(staged);
    if (!stats.isDirectory()) throw new HarnessError('INTERNAL_ERROR', 'the cloned checkout is not a directory', 500, false);
    await rename(staged, target);
    const identity: CheckoutIdentity = { dev: stats.dev, ino: stats.ino };
    this.assertCheckoutIdentity(view, identity, await lstat(await this.verifiedCheckoutPath(view)));
    return identity;
  }

  private assertCheckoutIdentity(view: WorkspaceRecord, expected: CheckoutIdentity, actual: CheckoutIdentity): void {
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
      const { alias, subpath } = view.repositoryScope!;
      throw new HarnessError('CONFLICT', `repository ${alias} checkout at ${subpath} was replaced while it was being changed`, 409, false);
    }
  }

  /**
   * Removes a checkout directory inside a frozen tree. Each component of `repos/<alias>` is verified again
   * to be a real directory resolving exactly there, and the directory must still be the one identified
   * earlier, so the removal cannot reach anything else.
   */
  private async removeVerifiedCheckout(view: WorkspaceRecord, identity: CheckoutIdentity): Promise<void> {
    const path = await this.verifiedCheckoutPath(view);
    this.assertCheckoutIdentity(view, identity, await lstat(path));
    await this.safeRemovePath(path);
  }

  /**
   * Removes one checkout once nothing would be lost: no unsaved work (the auto-close check plus linked
   * worktrees) and nothing running inside it. The registry row goes first, so a failed directory removal
   * leaves an unregistered entry that still blocks auto-close rather than a registered empty checkout.
   */
  private async removeRepository(change: RepositoryChange, selector: string): Promise<RunnerResponse> {
    const { ownerId, record, entries } = change;
    const entry = findRepository(entries, selector);
    if (!entry) throw unknownRepository(entries, selector);
    if (entries.length === 1) {
      throw new HarnessError('INVALID_INPUT', 'the last repository of a workspace cannot be removed; close the workspace instead', 400, false);
    }
    const view = scopedRecordView(record, entry);
    this.assertCheckoutUnused(ownerId, view);
    const remaining = entries.filter((candidate) => candidate.id !== entry.id);
    const promoted = entry.primary ? remaining[0]!.id : undefined;
    const result = (checkoutRemoved: boolean): RunnerResponse => ({
      ok: true,
      message: checkoutRemoved
        ? `Repository ${entry.alias} removed`
        : `Repository ${entry.alias} removed; its checkout directory could not be deleted and blocks auto-close until it is`,
      data: {
        workspaceId: record.id,
        removed: publicRepositoryEntry(entry, true),
        repositories: remaining.map((candidate) => publicRepositoryEntry(candidate.id === promoted ? { ...candidate, primary: true } : candidate, true)),
        checkoutRemoved
      },
      truncated: false
    });
    // Everything in the workspace that can write to the tree stays frozen from the unsaved-work check through
    // the removal, so no work can land in the checkout, and no link can be swapped into it, once it was checked.
    const { value: checkoutRemoved, resumed } = await this.withFrozenWorkspaceTree(record, async () => {
      // A checkout that is already gone has nothing left to lose; a link or file in its place is refused.
      const present = await lstat(checkoutHostPath(view)).then(() => true, () => false);
      let identity: CheckoutIdentity | undefined;
      if (present) {
        const checked = await lstat(await this.verifiedCheckoutPath(view));
        identity = { dev: checked.dev, ino: checked.ino };
        const blockers = [await this.linkedWorktreeBlocker(view), await this.checkoutCloseBlocker(view, true)].filter(Boolean);
        if (blockers.length > 0) {
          throw new HarnessError('CONFLICT', `repository ${entry.alias} has work that removing it would lose: ${blockers.join(', ')}; commit and push it, or move it out of the checkout first`, 409, false);
        }
        // Refuse anything that started inside the checkout before the freeze took hold.
        this.assertCheckoutUnused(ownerId, view);
        this.assertCheckoutIdentity(view, identity, await lstat(await this.verifiedCheckoutPath(view)));
      }
      this.store.removeWorkspaceRepository(record.id, entry.id, record.generation, {
        ownerId, key: change.key, operation: 'workspace_repo_remove', fingerprint: change.fingerprint, resultJson: JSON.stringify(result(true))
      });
      this.guidanceCache.delete(guidanceCacheKey(view));
      if (!identity) return true;
      try {
        await this.removeVerifiedCheckout(view, identity);
        return true;
      } catch {
        this.store.updateRepositoryChangeResult(ownerId, record.id, change.key, JSON.stringify(result(false)));
        return false;
      }
    });
    this.auditWorkspaceMutation(ownerId, 'workspace.repository_removed', view, { operation: 'workspace_repo_remove', checkoutRemoved });
    return resumed ? result(checkoutRemoved) : withExecutorLeftPaused(result(checkoutRemoved));
  }

  /**
   * Tasks, shells, sessions, terminals, and operations record the directory they run in, so one inside the
   * checkout uses it. An agent records no repository and can reach every checkout, so any active agent
   * in the workspace counts as a user of each one.
   */
  private assertCheckoutUnused(ownerId: string, view: WorkspaceRecord): void {
    const { alias, subpath } = view.repositoryScope!;
    const users = this.operations.checkoutUsers(view.id, subpath, ownerId);
    if (this.agentManager?.hasActiveAgents(ownerId, view.id)) users.unshift('agents running in the workspace');
    if (users.length === 0) return;
    const named = users.length > 5 ? `${users.slice(0, 5).join(', ')} and ${users.length - 5} more` : users.join(', ');
    throw new HarnessError('CONFLICT', `repository ${alias} is in use by ${named}; wait for them to finish or stop them first`, 409, true);
  }

  /**
   * The auto-close check counts dirty linked worktrees but not clean ones, whose directories and branches
   * a removal would still delete. Git registers each linked worktree under `.git/worktrees/`.
   */
  private async linkedWorktreeBlocker(view: WorkspaceRecord): Promise<string | undefined> {
    const gitDirectory = join(await this.verifiedCheckoutPath(view), '.git');
    const git = await lstat(gitDirectory).catch(() => undefined);
    if (!git?.isDirectory()) return 'the linked-worktree check could not run';
    const worktrees = join(gitDirectory, 'worktrees');
    const registered = await lstat(worktrees).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined));
    if (registered === null) return undefined;
    if (!registered?.isDirectory()) return 'the linked-worktree check could not run';
    const names = await readdir(worktrees);
    return names.length > 0 ? `${names.length} linked worktree(s)` : undefined;
  }

  /**
   * `scope: "all"` runs the search in each checkout in registry order, bounded by one `maxResults` budget.
   * Results carry the repository id and alias, with paths relative to that checkout. The cursor names
   * the next repository to search; a repository whose results were cut short is reported as truncated
   * in the per-repository summary, to be narrowed with repositoryId.
   */
  private async searchAllRepositories(record: WorkspaceRecord, operation: SearchOperation, validated: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    const { multiRepository, entries } = this.workspaceRepositoryEntries(record);
    const cursor = validated.cursor as string | undefined;
    const start = cursor === undefined ? 0 : entries.findIndex((entry) => entry.id === cursor);
    if (start < 0) {
      throw new HarnessError('INVALID_INPUT', 'search cursor does not name a repository of this workspace; restart the search without a cursor', 400, false);
    }
    const input: Record<string, unknown> = { ...validated };
    delete input.scope;
    delete input.cursor;
    const resultKey = SEARCH_RESULT_KEYS[operation];
    const maxResults = validated.maxResults as number;
    const results: unknown[] = [];
    const repositories: Record<string, unknown>[] = [];
    let firstError: unknown;
    let nextCursor: string | undefined;
    let truncated = false;
    for (let index = start; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const budget = maxResults - results.length;
      if (budget === 0) {
        nextCursor = entry.id;
        break;
      }
      const attribution = { repositoryId: entry.id, alias: entry.alias };
      let response: RunnerResponse;
      let prefix: string;
      try {
        const view = multiRepository ? this.resolveRepositoryView(record, { repositoryId: entry.id }, 'optional', operation).scoped : record;
        prefix = `${checkoutContainerPath(view)}/`;
        // One result past the budget proves the checkout had more: `grep_search` cuts at `maxResults`
        // without reporting truncation, so the worker's own flag alone would hide the cut.
        response = await this.runWorker(view, operation, { ...input, maxResults: budget + 1 }, signal);
      } catch (error) {
        firstError ??= error;
        repositories.push({ ...attribution, error: (error instanceof Error ? error.message : 'search failed').slice(0, 2_000) });
        continue;
      }
      const data = response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : {};
      const items = Array.isArray(data[resultKey]) ? data[resultKey] as unknown[] : [];
      if (!response.ok) {
        firstError ??= new HarnessError(response.error?.code ?? 'INTERNAL_ERROR', response.error?.message ?? response.message, 500, response.error?.retryable ?? false);
        repositories.push({ ...attribution, error: (response.error?.message ?? response.message).slice(0, 2_000) });
        continue;
      }
      const taken = items.slice(0, budget).map((item) => annotateSearchResult(operation, item, prefix, attribution));
      const repositoryTruncated = response.truncated === true || items.length > budget;
      results.push(...taken);
      repositories.push({ ...attribution, results: taken.length, truncated: repositoryTruncated });
      truncated ||= repositoryTruncated;
    }
    // Per-repository failures are reported beside the results; only a search that reached no checkout fails.
    if (firstError !== undefined && repositories.every((summary) => 'error' in summary)) throw firstError;
    return {
      ok: true,
      message: `Searched ${repositories.length} of ${entries.length} repositories`,
      data: { scope: 'all', [resultKey]: results, repositories },
      truncated: truncated || nextCursor !== undefined,
      ...(nextCursor !== undefined ? { cursor: nextCursor } : {})
    };
  }

  /**
   * The authoritative read of a verified push: the commit is read in the staged transfer clone (the
   * exact repository the push sends from, outside the executor's mount) with a clean configuration, and
   * the caller's verifier decides it. A refusal, or a read that cannot be made, throws before anything
   * is sent; the caller's `finally` discards the clone.
   */
  private async verifyStagedPush(record: WorkspaceRecord, transferName: string, source: string, verifier: PushVerifier, signal?: AbortSignal): Promise<void> {
    if (source !== verifier.sha || !isCommitSha(verifier.sha) || !isCommitSha(verifier.base)) {
      throw new HarnessError('INVALID_INPUT', 'a verified push must name the verified commit id as its source', 400, false);
    }
    const inspected = await this.runGitTransferHelper(record, 'inspect', transferName, verifier.sha, undefined, verifier.base, signal)
      .catch((error: unknown) => { verifier.stagingFailed?.(); throw error; });
    let refusal: string | null;
    try {
      refusal = await verifier.verify(parseTransferInspection(inspected.stdout, inspected.truncated));
    } catch {
      refusal = 'COMMIT_UNVERIFIED';
    }
    if (refusal !== null) throw new HarnessError('FORBIDDEN', `push refused before anything was sent: ${refusal}`.slice(0, 200), 403, false);
  }

  private async remotePush(record: WorkspaceRecord, input: Record<string, unknown>, signal?: AbortSignal, verifier?: PushVerifier): Promise<RunnerResponse> {
    assertRepositoryWritable(record, 'push');
    const repositoryUrl = await validateRepositoryUrl(record.repositoryUrl, this.config.allowedGitHosts);
    const repoStr = this.extractRepositoryName(repositoryUrl);
    let credential: RepositoryCredential | undefined;
    try {
      credential = await this.repositoryToken(record.ownerId, repositoryUrl, 'write');
    } catch (err: unknown) {
      if (err instanceof HarnessError && (err.code === 'FORBIDDEN' || err.code === 'REPOSITORY_OPERATION_NOT_AUTHORIZED')) {
        throw new HarnessError('REPOSITORY_OPERATION_NOT_AUTHORIZED', err.message, 403, false, {
          operation: 'git_push',
          repository: repoStr ?? undefined,
          requiredCapability: 'repository.push'
        });
      }
      throw err;
    }
    const token = credential?.token;
    if (!token) {
      throw new HarnessError('REPOSITORY_OPERATION_NOT_AUTHORIZED', 'Git push requires a configured GitHub App with repository write access', 403, false, {
        operation: 'git_push',
        repository: repoStr ?? undefined,
        requiredCapability: 'repository.push'
      });
    }
    const idempotencyKey = repositoryIdempotencyKey(record, input.idempotencyKey as string | undefined);
    const requestedRefspec = input.refspec as string | undefined;
    const branch = requestedRefspec ? '' : await this.currentBranch(record, signal);
    if (!requestedRefspec && !branch) throw new HarnessError('CONFLICT', 'git_push requires refspec when HEAD is detached', 409, false);
    const deleteRef = input.delete === true;
    const expectedAbsent = input.expectedAbsent === true;
    const refspec = deleteRef
      ? `:refs/heads/${requestedRefspec!.replace(/^refs\/heads\//, '')}`
      : normalizePushRefspec(requestedRefspec, branch);
    const expectedRemoteOid = input.expectedRemoteOid as string | undefined;
    const forceWithLease = Boolean(input.forceWithLease);
    // The transfer helper reads `absent` as the create-only lease and an object ID as compare-and-swap.
    const lease = expectedAbsent ? 'absent' : expectedRemoteOid;
    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify({
        refspec,
        expectedRemoteOid: expectedRemoteOid ?? null,
        forceWithLease,
        ...(expectedAbsent ? { expectedAbsent } : {}),
        ...(deleteRef ? { delete: deleteRef } : {})
      }))
      .digest('hex');
    // Reconcile compares the remote branch with the commit this push sends, which is the refspec source
    // (not necessarily HEAD), so a retried lock create recognises its own commit.
    const pushedSource = deleteRef ? 'HEAD' : refspec.split(':')[0] ?? 'HEAD';
    const currentLocalHead = await this.currentHead(record, signal, pushedSource);

    if (idempotencyKey) {
      const claim = this.store.acquireGitOperation({
        ownerId: record.ownerId,
        workspaceId: record.id,
        idempotencyKey,
        operation: 'push',
        requestFingerprint,
        targetRef: refspec,
        expectedRemoteOid: expectedRemoteOid ?? null,
        localCommitSha: currentLocalHead,
        createdAt: Date.now()
      });

      if (claim.action === 'FINGERPRINT_CONFLICT') {
        throw new HarnessError('CONFLICT', 'Idempotency key reused with different push parameters', 409, false);
      }
      if (claim.action === 'IN_FLIGHT') {
        throw new HarnessError('CONFLICT', 'Git push operation with this idempotency key is already in progress', 409, true);
      }
      if (claim.action === 'REPLAY_SUCCEEDED' && claim.existing?.resultJson) {
        const parsed = parseCachedResponse(claim.existing.resultJson);
        return { ...parsed, data: { ...(typeof parsed.data === 'object' && parsed.data ? parsed.data : {}), alreadyFinalized: true } };
      }
      if (claim.action === 'RECONCILE_REQUIRED' && claim.existing) {
        const existingOp = claim.existing;
        if (existingOp.status === 'UNKNOWN_REMOTE_STATE') {
          const targetBranchName = branch || (refspec.includes(':') ? refspec.split(':')[1]?.replace(/^refs\/heads\//, '') : refspec.replace(/^refs\/heads\//, '')) || 'main';
          const remoteOid = await this.probeRemoteRefOid(record, targetBranchName, credential, signal);
          const reconciled = (message: string): RunnerResponse => {
            const successResponse: RunnerResponse = { ok: true, message, data: { refspec, alreadyFinalized: true }, truncated: false };
            this.store.updateGitOperationStatus(record.ownerId, record.id, idempotencyKey, 'SUCCEEDED', JSON.stringify(successResponse), null, existingOp.localCommitSha);
            return successResponse;
          };
          if (remoteOid === undefined) {
            throw new HarnessError('UNKNOWN_REMOTE_STATE', 'Remote state could not be determined during reconciliation probe; please retry after verifying connection', 504, true, {
              expectedRemoteOid,
              resumeAction: 'reconcile_push'
            });
          }
          // A lease names the only remote value the retry may act on, so any other value is a conflict.
          if (deleteRef || expectedAbsent) {
            if (deleteRef && remoteOid === null) return reconciled('Git branch is absent on the remote (reconciled from remote state; it may have been deleted by this call or another)');
            if (expectedAbsent && remoteOid !== null && remoteOid === existingOp.localCommitSha) {
              return reconciled('Git push complete (reconciled from remote state)');
            }
            if (remoteOid !== (deleteRef ? expectedRemoteOid : null)) {
              throw new HarnessError('CONFLICT', `Remote branch is ${remoteOid ?? 'absent'} during push retry (expected ${deleteRef ? expectedRemoteOid : 'absent'})`, 409, false, {
                ...(remoteOid ? { currentRemoteOid: remoteOid } : {}),
                expectedRemoteOid,
                resumeAction: 'reconcile_push'
              });
            }
            this.store.updateGitOperationStatus(record.ownerId, record.id, idempotencyKey, 'PENDING');
          } else {
            if (remoteOid && existingOp.localCommitSha && remoteOid === existingOp.localCommitSha) {
              return reconciled('Git push complete (reconciled from remote state)');
            }
            if (expectedRemoteOid && remoteOid && remoteOid !== expectedRemoteOid && remoteOid !== existingOp.localCommitSha) {
              throw new HarnessError('CONFLICT', `Remote branch moved to ${remoteOid} during push retry (expected ${expectedRemoteOid})`, 409, false, {
                currentRemoteOid: remoteOid,
                expectedRemoteOid,
                resumeAction: 'reconcile_push'
              });
            }
            if (!remoteOid) {
              throw new HarnessError('UNKNOWN_REMOTE_STATE', 'Remote state could not be determined during reconciliation probe; please retry after verifying connection', 504, true, {
                expectedRemoteOid,
                resumeAction: 'reconcile_push'
              });
            }
            this.store.updateGitOperationStatus(record.ownerId, record.id, idempotencyKey, 'PENDING');
          }
        } else {
          this.store.updateGitOperationStatus(record.ownerId, record.id, idempotencyKey, 'PENDING');
        }
      }
    }

    const transferName = `git-transfer-${randomBytes(12).toString('hex')}`;
    try {
      // A verified push stages an isolated copy (no object files shared with the checkout), so the commit
      // inspected below is exactly what the push sends even after the executor resumes.
      const stageArgument = verifier ? 'isolated' : '';
      // Only the helper's own failure is reported to the verifier, not the executor pause around it.
      const stage = async () => await this.runGitTransferHelper(record, 'stage-push', transferName, stageArgument, undefined, undefined, signal)
        .catch((error: unknown) => { verifier?.stagingFailed?.(); throw error; });
      if (record.containerName) {
        await this.withPausedExecutor(record, stage);
      } else {
        await stage();
      }
      if (verifier) await this.verifyStagedPush(record, transferName, pushedSource, verifier, signal);
      let pushed: { exitCode: number; stdout: string; stderr: string; truncated: boolean };
      try {
        pushed = await this.runWithCredential(record.ownerId, repositoryUrl, credential, async (pushToken, usedTokens) =>
          await this.runGitTransferHelper(record, 'push', transferName, refspec, pushToken, lease, signal, '', usedTokens)
        );
      } catch (err: unknown) {
        if (err instanceof HarnessError && (err.code === 'TIMEOUT' || err.code === 'UNAVAILABLE')) {
          throw new HarnessError('UNKNOWN_REMOTE_STATE', `Git push interrupted by timeout or transport failure (${err.message})`.slice(0, 2_000), 504, true, {
            expectedRemoteOid,
            resumeAction: 'reconcile_push'
          });
        }
        throw err;
      }
      const response: RunnerResponse = {
        ok: true,
        message: 'Git push complete',
        data: { output: pushed.stdout || pushed.stderr, refspec },
        truncated: pushed.truncated
      };
      if (idempotencyKey) {
        this.store.updateGitOperationStatus(record.ownerId, record.id, idempotencyKey, 'SUCCEEDED', JSON.stringify(response), null, currentLocalHead);
      }
      await this.trackPushedBranch(record, refspec, deleteRef ? null : currentLocalHead, signal);
      return response;
    } catch (err: unknown) {
      if (err instanceof HarnessError && idempotencyKey) {
        const status: GitOperationStatus = err.code === 'UNKNOWN_REMOTE_STATE' ? 'UNKNOWN_REMOTE_STATE' : (err.code === 'CONFLICT' ? 'CONFLICT' : 'FAILED');
        this.store.updateGitOperationStatus(record.ownerId, record.id, idempotencyKey, status, null, JSON.stringify({ message: err.message, code: err.code }), currentLocalHead);
      }
      throw err;
    } finally {
      await this.safeRemovePath(join(record.workspacePath, transferName));
    }
  }

  /** `resultTarget` labels the stored async result for the `bash` workspace target, as its sync result is. */
  private async handleExecRun(record: WorkspaceRecord, validated: Record<string, unknown>, signal?: AbortSignal, resultTarget?: 'workspace'): Promise<RunnerResponse> {
    // A structured argv (validated.argv) carries no shell command; only the shell form may be privileged.
    const command = typeof validated.command === 'string' ? validated.command : undefined;
    const cwd = ((validated.cwd as string) || '.').replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '') || '.';
    const timeoutMs = (validated.timeoutMs as number) || 60_000;
    const maxOutputBytes = (validated.maxOutputBytes as number) || this.config.maxOutputBytes;
    const privileged = Boolean(validated.privileged);
    const approvalGrantToken = validated.approvalGrantToken as string | undefined;
    // A grant names the tree-relative directory it approved, so it cannot be spent in a sibling checkout.
    const grantCwd = record.repositoryScope ? (cwd === '.' ? record.repositoryScope.subpath : `${record.repositoryScope.subpath}/${cwd}`) : cwd;

    if (privileged) {
      if (command === undefined) throw new HarnessError('INVALID_INPUT', 'privileged commands take a shell command, not argv', 400, false);
      if (!hasOperatorDashboard(this.config.authMode)) {
        throw new HarnessError('FORBIDDEN', `Privileged execution requires Cloudflare Access operator dashboard approval and is disabled in ${this.config.authMode ?? 'owner-bearer'} mode`, 403, false);
      }
      const commandSha256 = createHash('sha256').update(command).digest('hex');
      if (!approvalGrantToken) {
        const grant = this.store.createPrivilegeGrant({
          ownerId: record.ownerId,
          workspaceId: record.id,
          command,
          cwd: grantCwd,
          ttlMs: 60_000
        });

        return {
          ok: false,
          message: 'Privileged execution requires explicit operator approval grant',
          error: {
            code: 'PRIVILEGE_APPROVAL_REQUIRED',
            message: `Approval grant required to execute privileged command on workspace ${record.id}`,
            grantRequest: {
              grantId: grant.id,
              workspaceId: grant.workspaceId,
              commandSha256: grant.commandSha256,
              cwd: grant.cwd,
              expiresAt: new Date(grant.expiresAt).toISOString()
            },
            retryable: true
          },
          truncated: false
        };
      }

      const grantValid = this.store.consumePrivilegeGrant({
        ownerId: record.ownerId,
        workspaceId: record.id,
        grantId: approvalGrantToken,
        commandSha256,
        cwd: grantCwd
      });

      if (!grantValid) {
        throw new HarnessError('FORBIDDEN', 'Invalid, expired, or already-consumed approval grant token', 403);
      }

      return await this.runPrivilegedEphemeralExec(record, { command, cwd, timeoutMs, maxOutputBytes }, signal);
    }
    if (validated.async === true) {
      const operationId = opaqueId('op');
      const serverAbortController = new AbortController();
      this.operations.registerGenericOperation({
        id: operationId,
        workspaceId: record.id,
        kind: 'exec_run',
        deadlineMs: Date.now() + timeoutMs,
        container: record.containerName ?? undefined,
        cwd: grantCwd,
        abortController: serverAbortController
      });
      const lockExpiry = Date.now() + timeoutMs + 10_000;
      this.store.setMutationLock(record.id, lockExpiry, record.generation);
      let timedOut = false;
      const deadlineTimer = setTimeout(() => {
        timedOut = true;
        serverAbortController.abort();
        this.operations.updateGenericOperation(operationId, {
          status: 'failed',
          error: {
            code: 'TIMEOUT',
            message: 'Command execution exceeded server deadline',
            retryable: false,
            retryAfterMs: 5000,
            deadline: new Date(Date.now()).toISOString()
          }
        });
      }, timeoutMs);
      deadlineTimer.unref();

      void (async () => {
        try {
          const result = await this.runWorker(record, 'exec_run', { ...validated, async: false }, serverAbortController.signal);
          clearTimeout(deadlineTimer);
          if (!timedOut) {
            this.operations.updateGenericOperation(operationId, {
              status: result.ok ? 'completed' : 'failed',
              result: resultTarget ? dataWithTarget(result.data, resultTarget) : result.data,
              error: result.error
            });
          }
        } catch (err: unknown) {
          clearTimeout(deadlineTimer);
          if (!timedOut) {
            this.operations.updateGenericOperation(operationId, {
              status: serverAbortController.signal.aborted ? 'cancelled' : 'failed',
              error: { code: serverAbortController.signal.aborted ? 'CANCELLED' : 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'command failed', retryable: false }
            });
          }
        } finally {
          this.store.clearMutationLock(record.id, record.generation);
        }
      })();
      return {
        ok: true,
        message: 'Command started in background',
        data: { operationId, status: 'running' },
        truncated: false
      };
    }

    return await this.runWorker(record, 'exec_run', validated, signal);
  }
  /**
   * Adds an advisory `data.diagnosis` (purpose `failure-diagnosis`) to a finished synchronous command
   * whose non-zero exit the deterministic exit classification could only call generic. Exit codes with a
   * known meaning, async handles and refused runs are returned unchanged, and the exit code stays
   * authoritative. `deadline` is when the API stops waiting for this request: with less than one
   * provider call plus `EXEC_DIAGNOSIS_HEADROOM_MS` left, the command returns undiagnosed rather than late.
   */
  private async withExecDiagnosis(
    record: WorkspaceRecord, result: RunnerResponse, command: { command: unknown; cwd: unknown }, signal?: AbortSignal, deadline?: number
  ): Promise<RunnerResponse> {
    const data = result.ok && result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : undefined;
    const exitCode = typeof data?.exitCode === 'number' ? data.exitCode : undefined;
    if (!data || exitCode === undefined || classifyExecExit(exitCode) !== EXEC_GENERIC_EXIT || signal?.aborted) return result;
    if (!this.decisionPlane?.available(record.ownerId, 'failure-diagnosis')) return result;
    if (deadline !== undefined && deadline - Date.now() < this.decisionPlane.callTimeoutMs + EXEC_DIAGNOSIS_HEADROOM_MS) return result;
    const output = typeof data.output === 'string' ? data.output : '';
    const diagnosis = await this.failureIntelligence?.diagnose({
      ownerId: record.ownerId,
      workspaceId: record.id,
      purpose: 'failure-diagnosis',
      operation: 'exec',
      // The repeat count is per command, so one failing command does not make another read as persistent.
      repeatKey: `exec ${createHash('sha256').update(JSON.stringify(command)).digest('hex').slice(0, 32)}`,
      deterministicCode: EXEC_GENERIC_EXIT,
      exitCode,
      stderr: output,
      stdout: '',
      networkProfile: record.networkProfile,
      secrets: () => this.redactionSecrets(record.id),
      ...(signal ? { signal } : {})
    }).catch(() => undefined);
    return diagnosis ? { ...result, data: { ...data, diagnosis } } : result;
  }

  /**
   * The `bash` toolbox target: one command in a disposable, no-network executor-image container with no
   * checkout, secrets, or Docker socket. The operator flag is the only authorization; the target the
   * caller asked for grants nothing by itself. A runner-wide cap bounds how many run at once, and an async
   * call returns an operation handle scoped to the calling owner.
   */
  private async runToolbox(ownerId: string, validated: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    if (this.config.packagesEnabled !== true) {
      throw new HarnessError('FORBIDDEN', 'The bash toolbox target is disabled on this instance (the operator enables it with PACKAGES_ENABLED=true); use target "workspace" to run in a workspace', 403, false);
    }
    // Partial test configs omit the key; production values always come from the validated schema.
    const limit = this.config.toolboxMaxConcurrent ?? 2;
    if (this.liveToolboxContainers.size >= limit) {
      throw new HarnessError('LIMIT_EXCEEDED', `toolbox concurrency limit reached: ${limit} toolbox commands are already running on this instance; retry after one finishes`, 429, true);
    }
    const name = toolboxContainerName();
    const timeoutMs = validated.timeoutMs as number;
    const run = (runSignal?: AbortSignal) => {
      // Held until the container is gone, so an uninstall cannot remove a release the command still reads.
      const held = this.packages.holdToolboxMounts(ownerId);
      const toolboxPackages = held.profile;
      this.liveToolboxContainers.add(name);
      return runToolboxCommand({
        name,
        image: this.config.executorImage,
        instanceId: this.instanceId,
        command: validated.command as string,
        mounts: toolboxPackages.mounts,
        binDirs: toolboxPackages.binDirs
      }, {
        timeoutMs,
        maxOutputBytes: Math.min(validated.maxOutputBytes as number, this.config.maxOutputBytes)
      }, runSignal).finally(() => {
        held.release();
        this.liveToolboxContainers.delete(name);
        // A container whose removal failed is left to the stale sweep, which must still be owed.
        this.noteDockerActivity();
      });
    };
    if (validated.async !== true) return toolboxResponse(await run(signal));

    const operationId = opaqueId('op');
    const abortController = new AbortController();
    this.operations.registerGenericOperation({ id: operationId, ownerId, kind: 'bash', deadlineMs: Date.now() + timeoutMs, abortController });
    const settle = (patch: Parameters<OperationManager['updateGenericOperation']>[1]) => {
      // A cancelled handle keeps its cancelled status; the run only reports into a handle still running.
      if (this.operations.getGenericOperation(operationId)?.status === 'running') this.operations.updateGenericOperation(operationId, patch);
    };
    const completion = run(abortController.signal).then((result) => {
      const response = toolboxResponse(result);
      settle({ status: response.ok ? 'completed' : 'failed', result: response.data, error: response.error });
    }, (error: unknown) => {
      const harness = error instanceof HarnessError ? error : undefined;
      settle({
        status: harness?.code === 'CANCELLED' ? 'cancelled' : 'failed',
        error: { code: harness?.code ?? 'INTERNAL_ERROR', message: error instanceof Error ? error.message : 'toolbox command failed', retryable: harness?.retryable ?? false }
      });
    });
    this.operations.updateGenericOperation(operationId, { completion });
    return { ok: true, message: 'Command started in background', data: { operationId, status: 'running', target: 'toolbox' }, truncated: false };
  }

  private async runPrivilegedEphemeralExec(
    record: WorkspaceRecord,
    input: {
      command: string;
      cwd: string;
      timeoutMs: number;
      maxOutputBytes: number;
      /**
       * Privileged commands run as root because that is what the owner approved. Skill scripts do not:
       * they are repository-controlled content, and the security model puts them under UID 10001, so the
       * skill path asks for the unprivileged variant rather than inheriting root from this helper.
       */
      runAs?: 'root' | 'unprivileged' | undefined;
    },
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    const privName = `chm-priv-${record.id.slice(3, 15)}-${randomBytes(4).toString('hex')}`;
    const toolsPath = join(record.workspacePath, 'tools');
    const cachePath = join(record.workspacePath, 'cache');
    const normalizedCwd = input.cwd.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '') || '.';
    const checkoutPath = checkoutContainerPath(record);
    const workdir = normalizedCwd === '.' ? checkoutPath : `${checkoutPath}/${normalizedCwd}`;
    const releaseTreeWriter = this.claimTreeWriter(record);
    try {
      await this.networkProfileManager.ensureProfileReady(record.networkProfile);
      const result = await runDocker([
        'run', '-i', '--rm', '--name', privName,
        '--label', 'cloud-harness.managed=true',
        '--label', `cloud-harness.instance=${this.instanceId}`,
        '--label', `cloud-harness.workspace=${record.id}`,
        '--label', 'cloud-harness.role=priv-exec',
        '--label', 'cloud-harness.ephemeral=true',
        ...this.networkProfileManager.dockerLaunchArgs(record.networkProfile),
        '--user', input.runAs === 'unprivileged' ? '10001:10001' : '0:0',
        ...(input.runAs === 'unprivileged' ? ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'] : []),
        '--workdir', workdir,
        // A scoped run confines the one-shot worker (skills_run) to the selected checkout, as a scoped
        // `docker exec` does; an unscoped record adds nothing.
        ...(record.repositoryScope ? ['--env', `CH_WORKSPACE_ROOT=${checkoutPath}`] : []),
        '--pids-limit', '256',
        '--memory', '1g', '--memory-swap', '1g', '--cpus', '1',
        '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=128m',
        '--tmpfs', '/run:rw,nosuid,nodev,size=8m',
        '--volume', `${record.workspacePath}/repo:/workspace:rw`,
        '--volume', `${toolsPath}:/opt/user-tools:rw`,
        '--volume', `${cachePath}:/var/cache/harness:rw`,
        '--env', 'HOME=/tmp/cloud-harness-home',
        '--env', 'BUN_INSTALL=/opt/user-tools/bun',
        '--env', 'PNPM_HOME=/opt/user-tools/pnpm',
        '--env', 'UV_TOOL_BIN_DIR=/opt/user-tools/bin',
        '--env', 'PATH=/workspace/node_modules/.bin:/opt/user-tools/bin:/opt/user-tools/pnpm/bin:/opt/user-tools/pnpm:/opt/user-tools/bun/bin:/tmp/cloud-harness-home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        '--entrypoint', '/bin/bash',
        this.config.executorImage,
        '-c', input.command
      ], {
        timeoutMs: input.timeoutMs,
        maxBytes: input.maxOutputBytes,
        ...(signal ? { signal } : {})
      });

      return {
        ok: result.exitCode === 0,
        message: result.exitCode === 0 ? 'Privileged execution completed successfully' : `Privileged execution failed with exit code ${result.exitCode}`,
        data: { output: result.stdout || result.stderr, stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode },
        truncated: result.truncated
      };
    } finally {
      try { await removeContainer(privName); } finally { releaseTreeWriter(); }
    }
  }

  /**
   * github_read pr_diff, file_read, tree_list, code_search, and batch_read: the helper reads each GitHub response through a download
   * cap, and the runner cuts one page whose serialized JSON stays within the output budget. With
   * `repositoryIdentity`, every helper call first resolves the repository's numeric ID, and cursors carry it.
   */
  private async readGitHubPage(
    record: GitHubBrokerTarget,
    scope: string,
    validated: Record<string, unknown>,
    signal?: AbortSignal,
    options: { repositoryIdentity?: boolean } = {}
  ): Promise<{ result: RunnerResponse; repositoryIdentity?: GitHubRepositoryIdentity }> {
    const budgetBytes = this.config.maxOutputBytes;
    const capped = { downloadCapped: true, ...(options.repositoryIdentity ? { repositoryIdentity: true } : {}) };
    const cap = String(GITHUB_READ_RESPONSE_MAX_BYTES);
    const helperStdout = ({ data }: RunnerResponse): string =>
      data && typeof data === 'object' && 'output' in data && typeof data.output === 'string' ? data.output : '';
    const withIdentity = (identity: GitHubRepositoryIdentity | undefined) => (identity ? { repositoryIdentity: identity } : {});
    if (validated.action === 'code_search') {
      const query = validated.query as string;
      const limit = (validated.limit as number | undefined) ?? CODE_SEARCH_DEFAULT_LIMIT;
      const cursor = decodeCodeSearchCursor(validated.cursor as string | undefined, scope, query, limit);
      const startIndex = cursor?.i ?? 0;
      const { page, perPage, skip } = codeSearchWindow(startIndex, limit);
      const { result, repositoryIdentity } = await this.runBrokeredGitHubAction(record, 'code_search', [query, String(page), String(perPage), cap], signal, capped);
      if (!result.ok) return { result, ...withIdentity(repositoryIdentity) };
      const parsed = parseCodeSearchHelperOutput(helperStdout(result));
      const output = shapeCodeSearchPage({
        scope, query, limit, startIndex, cursor, output: { ...parsed, items: parsed.items.slice(skip) }, budgetBytes,
        ...(repositoryIdentity ? { repositoryId: repositoryIdentity.id } : {})
      });
      return { result: { ok: true, message: 'GitHub code_search successful', data: { output }, truncated: false }, ...withIdentity(repositoryIdentity) };
    }
    if (validated.action === 'batch_read') {
      // One helper container resolves the revision once and reads every item at that commit.
      const items = validated.items as BatchReadItem[];
      const revision = validated.sha as string | undefined;
      const { result, usedTokens, repositoryIdentity } = await this.runBrokeredGitHubAction(
        record, 'batch_read', [revision ?? '', String(FILE_READ_MAX_BYTES), String(GITHUB_READ_RESPONSE_MAX_BYTES), JSON.stringify(items)], signal, capped
      );
      if (!result.ok) return { result, ...withIdentity(repositoryIdentity) };
      const output = shapeBatchReadPage({
        scope, revision, items, output: parseBatchReadHelperOutput(helperStdout(result), items.length), budgetBytes, credentials: usedTokens ?? [],
        ...(repositoryIdentity ? { repositoryId: repositoryIdentity.id } : {})
      });
      return { result: { ok: true, message: 'GitHub batch_read successful', data: { output }, truncated: false }, ...withIdentity(repositoryIdentity) };
    }
    if (validated.action === 'tree_list') {
      const path = (validated.path as string | undefined) ?? '';
      const revision = (validated.sha as string | undefined) ?? 'HEAD';
      const limit = (validated.maxEntries as number | undefined) ?? TREE_LIST_DEFAULT_MAX_ENTRIES;
      const { result, repositoryIdentity } = await this.runBrokeredGitHubAction(record, 'tree_list', [path, revision, String(limit), cap], signal, capped);
      if (!result.ok) return { result, ...withIdentity(repositoryIdentity) };
      const output = shapeTreeListPage({ path, revision, limit, output: parseTreeListHelperOutput(helperStdout(result)), budgetBytes });
      return { result: { ok: true, message: 'GitHub tree_list successful', data: { output }, truncated: false }, ...withIdentity(repositoryIdentity) };
    }
    if (validated.action === 'file_read') {
      const path = validated.path as string;
      const revision = validated.sha as string;
      const cursor = decodeFileReadCursor(validated.cursor as string | undefined, scope, path, revision);
      const { result, usedTokens, repositoryIdentity } = await this.runBrokeredGitHubAction(record, 'file_read', [path, revision, String(FILE_READ_MAX_BYTES), cap], signal, capped);
      if (!result.ok) return { result, ...withIdentity(repositoryIdentity) };
      const output = shapeFileReadPage({
        scope, path, revision, cursor, output: parseGitHubReadHelperOutput('file_read', helperStdout(result)), budgetBytes, credentials: usedTokens ?? [],
        ...(repositoryIdentity ? { repositoryId: repositoryIdentity.id } : {})
      });
      return { result: { ok: true, message: 'GitHub file_read successful', data: { output }, truncated: false }, ...withIdentity(repositoryIdentity) };
    }
    const prNumber = validated.prNumber as number;
    const cursor = decodePullRequestDiffCursor(validated.cursor as string | undefined, scope, prNumber);
    const startIndex = cursor?.i ?? 0;
    // A page of large patches can exceed the download cap; the same file index is then read in smaller pages.
    for (const pageSize of PULL_REQUEST_DIFF_PAGE_SIZES) {
      const { page } = pullRequestDiffPage(startIndex, pageSize);
      const { result, repositoryIdentity } = await this.runBrokeredGitHubAction(record, 'pr_diff', [String(prNumber), String(page), String(pageSize), cap], signal, capped);
      if (!result.ok && result.error?.code === 'LIMIT_EXCEEDED') continue;
      if (!result.ok) return { result, ...withIdentity(repositoryIdentity) };
      const output = shapePullRequestDiffPage({
        prNumber, scope, startIndex, pageSize, cursor, output: parseGitHubReadHelperOutput('pr_diff', helperStdout(result)), budgetBytes,
        ...(repositoryIdentity ? { repositoryId: repositoryIdentity.id } : {})
      });
      return { result: { ok: true, message: 'GitHub pr_diff successful', data: { output }, truncated: false }, ...withIdentity(repositoryIdentity) };
    }
    throw new HarnessError('LIMIT_EXCEEDED', `file ${startIndex + 1} of pull request #${prNumber} exceeded the ${GITHUB_READ_RESPONSE_MAX_BYTES}-byte download cap`);
  }

  /**
   * github_read against a repository the caller names directly. The reference passes the same host and
   * address policy as workspace_open, and every call goes through the same brokered credential resolution
   * as a workspace-bound read, so a revoked grant or another principal's repository is refused on the call
   * itself. Only the short-lived gh helper container runs; no workspace record, clone, or executor exists.
   * That helper first resolves the name to GitHub's immutable numeric repository ID and refuses a renamed or
   * transferred name instead of following GitHub's redirect. Cursors are bound to the principal and carry
   * that ID, so they never cross principals, workspaces, or repositories, and they survive a rename.
   */
  private async readRepositoryContext(ownerId: string, validated: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    const action = validated.action as string;
    if (requiredGitHubPermissions(action)?.write !== false) {
      throw new HarnessError('INVALID_INPUT', `github_read accepts read-only actions only; use github_action for ${action}`);
    }
    const reference = parseGitHubRepositoryReference(validated.repository as string);
    if (!reference) throw new HarnessError('INVALID_INPUT', 'repository must be "owner/name" or https://github.com/owner/name');
    const repositoryUrl = (await validateRepositoryUrl(reference.repositoryUrl, this.config.allowedGitHosts)).toString();
    const target: GitHubBrokerTarget = { ownerId, repositoryUrl };
    const identity = { repositoryIdentity: true };
    const { result, repositoryIdentity } = isGitHubPagedRead(action)
      ? await this.readGitHubPage(target, githubReadCursorScope(`repo:${ownerId}`, 'github'), validated, signal, identity)
      : await this.runBrokeredGitHubAction(target, action, githubActionArgs(action, validated), signal, identity);
    const repositoryContext = {
      provider: 'github',
      fullName: reference.fullName,
      repositoryUrl: reference.repositoryUrl,
      ...(repositoryIdentity ? { githubRepositoryId: repositoryIdentity.id } : {})
    };
    const data = result.data !== null && typeof result.data === 'object' ? result.data : {};
    return { ...result, data: { ...data, repositoryContext } };
  }
  private async runBrokeredGitHubAction(
    target: GitHubBrokerTarget,
    action: string,
    args: string[],
    signal?: AbortSignal,
    options: { downloadCapped?: boolean; repositoryIdentity?: boolean } = {}
  ): Promise<{ result: RunnerResponse; credentialSource: RepositoryCredentialSource; usedTokens?: readonly string[]; repositoryIdentity?: GitHubRepositoryIdentity }> {
    const record = target.workspace;
    const requirement = requiredGitHubPermissions(action);
    if (!requirement) throw new HarnessError('INVALID_INPUT', `unsupported github_action: ${action}`);
    const isWrite = requirement.write;
    const permissionScope = requirement.scope;
    const requiredCapability = permissionScope === 'contents'
      ? (isWrite ? 'repository.push' : 'repository.read')
      : `repository.${GITHUB_SCOPE_CAPABILITY[permissionScope]}${isWrite ? 'Write' : 'Read'}`;
    let repoUrl: URL;
    try {
      repoUrl = new URL(target.repositoryUrl);
    } catch {
      throw new HarnessError('INVALID_INPUT', 'Invalid repository URL');
    }
    const repoStr = this.extractRepositoryName(repoUrl);
    const auditFailure = (errorCode: string) => {
      // Writes always run inside a workspace; a repository-context read is never audited as an outcome.
      if (!isWrite || !record) return;
      this.auditWorkspaceOutcome(record.ownerId, `github_action.${action}`, record, {
        repository: record.repositoryUrl,
        action,
        success: false,
        errorCode
      });
    };

    let appToken: string | undefined;
    let appPermissions: Record<string, string> | undefined;
    let appAuthorizationError: unknown;
    try {
      const minted = await mintPrincipalRepositoryScopedToken({
        config: this.config,
        principalId: target.ownerId,
        repositoryUrl: repoUrl,
        installations: this.githubInstallations,
        permissionScope,
        requiredPermission: isWrite ? 'write' : 'read',
        ...(requirement.alsoWrite?.includes('contents') ? { contentsPermission: 'write' as const } : {}),
        ...(requirement.optionalScope ? { optionalScope: requirement.optionalScope } : {})
      });
      appToken = minted?.token;
      appPermissions = minted?.permissions;
    } catch (err: unknown) {
      appAuthorizationError = err;
    }
    // A minted token can still be short of the requirement, so acceptance is decided
    // by the permission GitHub reports for the token, never by the mint alone.
    const grantedLevel = appPermissions?.[permissionScope];
    const alsoWrite = requirement.alsoWrite ?? [];
    const appSatisfies = appToken !== undefined
      && (grantedLevel === 'write' || (!isWrite && grantedLevel === 'read'))
      && alsoWrite.every((scope) => appPermissions?.[scope] === 'write');
    const authorizationReason = appAuthorizationError instanceof HarnessError
      ? (appAuthorizationError.details as { reason?: string } | undefined)?.reason
      : undefined;

    let token: string | undefined;
    let credentialSource: RepositoryCredentialSource = 'runner-environment';
    let userCredential: RepositoryCredential | undefined;
    let ownerNotReachable = false;
    // An infrastructure mint failure is not evidence that the App cannot perform the
    // action, so it propagates instead of quietly falling back.
    const propagateMintFailure = appAuthorizationError !== undefined
      && !(appAuthorizationError instanceof HarnessError
        && (appAuthorizationError.code === 'FORBIDDEN' || appAuthorizationError.code === 'REPOSITORY_OPERATION_NOT_AUTHORIZED'));
    if (appSatisfies) {
      token = appToken;
      credentialSource = 'github-app';
    } else if (!propagateMintFailure) {
      // Resolved only when the App path cannot satisfy the action, so a usable App token never
      // decrypts the principal's stored credential. The user token lane comes first and is final;
      // a revoked authorization refuses here, whatever fallback secret exists.
      let lane: GitHubUserLane;
      try {
        lane = await this.userLane(target.ownerId, repoUrl);
      } catch (error) {
        auditFailure(error instanceof HarnessError ? error.code : 'UNAVAILABLE');
        throw error;
      }
      if (lane.lane === 'user') {
        token = lane.credential.token;
        credentialSource = 'github-user';
        userCredential = { token: lane.credential.token, source: 'github-user', userGeneration: lane.credential.generation };
      } else if (lane.lane === 'owner-not-visible') {
        ownerNotReachable = true;
      } else {
        const fallback = resolveGitHubFallbackCredential({
          config: this.config,
          principalId: target.ownerId,
          metadata: this.metadata,
          userAuthorization: this.userAuthorizationStatus(target.ownerId, repoUrl)
        });
        if (fallback) {
          token = fallback.token;
          credentialSource = fallback.source;
        }
      }
    }
    if (!token) {
      if (propagateMintFailure) throw appAuthorizationError;
      if (ownerNotReachable) {
        auditFailure('REPOSITORY_OPERATION_NOT_AUTHORIZED');
        throw githubUserOwnerNotReachable(this.repositoryOwner(repoUrl), {
          operation: `github_action.${action}`,
          repository: repoStr ?? undefined,
          requiredCapability
        });
      }
      if (authorizationReason === 'permission_not_granted' || appToken !== undefined) {
        const requiredLabel = [`${permissionScope}:${isWrite ? 'write' : 'read'}`, ...alsoWrite.map((scope) => `${scope}:write`)].join(' and ');
        auditFailure('GITHUB_PERMISSION_MISSING');
        throw new HarnessError(
          'GITHUB_PERMISSION_MISSING',
          `GitHub App installation cannot satisfy github_action ${action}: ${requiredLabel} is not granted. Add the permission to the GitHub App and approve the pending installation change, or configure an operator GH_TOKEN runtime secret.`,
          403,
          false,
          { operation: `github_action.${action}`, repository: repoStr ?? undefined, requiredCapability }
        );
      }
      if (appAuthorizationError instanceof HarnessError
        && (appAuthorizationError.code === 'FORBIDDEN' || appAuthorizationError.code === 'REPOSITORY_OPERATION_NOT_AUTHORIZED')) {
        auditFailure('REPOSITORY_OPERATION_NOT_AUTHORIZED');
        throw new HarnessError('REPOSITORY_OPERATION_NOT_AUTHORIZED', appAuthorizationError.message, 403, false, {
          operation: `github_action.${action}`,
          repository: repoStr ?? undefined,
          requiredCapability
        });
      }
      auditFailure('REPOSITORY_OPERATION_NOT_AUTHORIZED');
      throw new HarnessError('REPOSITORY_OPERATION_NOT_AUTHORIZED', `No GitHub App installation available for ${target.repositoryUrl}`, 403, false, {
        operation: `github_action.${action}`,
        repository: repoStr ?? undefined,
        requiredCapability
      });
    }

    // Every credential this action used, a user token before and after a refresh included. The helper's
    // output is cleaned of all of them before anything below classifies, reports, or diagnoses it.
    const usedTokens: string[] = [];
    const runHelper = async (helperToken: string) => {
      usedTokens.push(helperToken);
      // A repository-context read has no workspace: its helper carries no workspace label, and startup
      // reconciliation removes it like any other ephemeral helper.
      const helperName = `chm-gh-${record ? record.id.slice(3, 15) : 'repo'}-${randomBytes(4).toString('hex')}`;
      try {
        const output = await runDocker([
          'run', '-i', '--rm', '--name', helperName,
          '--label', 'cloud-harness.managed=true',
          '--label', `cloud-harness.instance=${this.instanceId}`,
          ...(record ? ['--label', `cloud-harness.workspace=${record.id}`] : []),
          '--label', 'cloud-harness.role=gh-helper',
          '--label', 'cloud-harness.ephemeral=true',
          '--network', 'bridge',
          '--user', '10001:10001',
          '--read-only',
          '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=64m',
          '--cap-drop', 'ALL',
          '--security-opt', 'no-new-privileges',
          '--pids-limit', '64',
          '--memory', '256m', '--memory-swap', '256m', '--cpus', '1',
          '--ulimit', 'nofile=1024:1024',
          // The helper holds a GitHub credential, so it never sees the agent-writable checkout: every
          // action names its target through GH_REPO and explicit numbers or refs, not local Git state.
          '--workdir', '/tmp',
          '--env', 'HOME=/tmp/cloud-harness-home',
          '--env', `GH_REPO=${new URL(target.repositoryUrl).pathname.replace(/^\//, '').replace(/\.git$/, '')}`,
          ...(options.repositoryIdentity ? ['--env', 'GH_REPOSITORY_IDENTITY=required'] : []),
          '--entrypoint', '/opt/harness/gh-helper.sh',
          this.config.executorImage,
          action,
          ...args
        ], {
          stdin: `${helperToken}\n`,
          timeoutMs: 60_000,
          maxBytes: options.downloadCapped ? GITHUB_READ_HELPER_OUTPUT_MAX_BYTES : this.config.maxOutputBytes,
          ...(signal ? { signal } : {})
        });
        return { ...output, stdout: redactCredentials(output.stdout, usedTokens), stderr: redactCredentials(output.stderr, usedTokens) };
      } finally {
        await removeContainer(helperName);
      }
    };

    let activeToken: string = token;
    // A capped read that hit its cap was stopped mid-response: its partial output is never classified or returned.
    // The helper reports its own cap with exit 3 and one exact stderr line; stderr can also echo a requested
    // path, so the marker text alone is not enough.
    const helperCapLine = new RegExp(`^${GITHUB_READ_DOWNLOAD_CAP_MARKER}: a GitHub response exceeded \\d+ bytes$`, 'm');
    const capExceeded = (output: { truncated: boolean; stderr: string; exitCode: number }) =>
      options.downloadCapped === true && (output.truncated || (output.exitCode === 3 && helperCapLine.test(output.stderr)));
    let result = await runHelper(activeToken);
    if (!capExceeded(result) && result.exitCode !== 0 && userCredential !== undefined
      && classifyGitHubFailure(result.stderr, result.stdout, action).code === 'AUTHENTICATION_FAILED') {
      // GitHub rejected the user token itself (401): it expired, or a refresh rotated it. The user lane
      // recovers with its own token and runs the action once more. It never switches to another credential.
      try {
        const recovered = await this.recoverUserCredential(target.ownerId, userCredential);
        activeToken = recovered.token;
      } catch (error) {
        auditFailure(error instanceof HarnessError ? error.code : 'UNAVAILABLE');
        throw error;
      }
      result = await runHelper(activeToken);
    }
    // The identity preflight runs before the action in the same helper. A rename or transfer is refused, and a
    // success without the identity line (an executor image without the preflight) fails closed.
    let repositoryIdentity: GitHubRepositoryIdentity | undefined;
    if (options.repositoryIdentity) {
      const moved = result.exitCode === 4 ? GITHUB_REPOSITORY_MOVED_LINE.exec(result.stderr.split('\n', 1)[0] ?? '') : null;
      if (moved) {
        throw new HarnessError('CONFLICT', `REPOSITORY_MOVED: GitHub repository ${repoStr ?? target.repositoryUrl} was renamed or transferred: the name now resolves to ${moved[1]} (repository id ${moved[2]}). Read it by its current name.`, 409, false, {
          reason: 'REPOSITORY_MOVED', operation: `github_read.${action}`, repository: moved[1]!
        });
      }
      // Exit 5 is reserved for the re-check after the action: the name resolved to another id during the read,
      // so its output was withheld. The child's own exit 5 is reported as 1, so the last line is the helper's.
      const changed = result.exitCode === 5 ? GITHUB_REPOSITORY_ID_CHANGED_LINE.exec(result.stderr.trimEnd().split('\n').at(-1) ?? '') : null;
      if (changed) {
        throw new HarnessError('CONFLICT', `REPOSITORY_ID_CHANGED: GitHub repository ${repoStr ?? target.repositoryUrl} resolved to repository id ${changed[1]} during the read; read it again`, 409, false, {
          reason: 'REPOSITORY_ID_CHANGED', operation: `github_read.${action}`, repository: repoStr ?? undefined
        });
      }
      const parsed = parseGitHubRepositoryIdentity(result.stderr);
      repositoryIdentity = parsed?.identity;
      if (parsed) result = { ...result, stderr: parsed.rest };
      if (result.exitCode === 0 && !capExceeded(result) && !repositoryIdentity) {
        throw new HarnessError('UNAVAILABLE', `GitHub ${action} returned no repository identity; the executor image may predate repository reads`, 502, true);
      }
    }
    if (capExceeded(result)) {
      const message = `GitHub ${action} exceeded the ${GITHUB_READ_RESPONSE_MAX_BYTES}-byte download cap`;
      return { result: { ok: false, message, error: { code: 'LIMIT_EXCEEDED', message, retryable: false }, truncated: true }, credentialSource, ...(repositoryIdentity ? { repositoryIdentity } : {}) };
    }

    // An executor image older than the runner refuses an action it does not know; that is a rollout gap, not a
    // failed read, so it is retryable once the image catches up.
    if (result.exitCode !== 0 && result.stderr.split('\n').includes(`Unsupported or forbidden GitHub action: ${action}`)) {
      throw new HarnessError('UNAVAILABLE', `GitHub ${action} is not supported by the executor image yet; retry after the image is updated`, 503, true);
    }
    if (result.exitCode === 0) {
      return {
        result: {
          ok: true,
          message: `GitHub ${action} successful`,
          data: { output: result.stdout || result.stderr },
          truncated: result.truncated
        },
        credentialSource,
        // Redaction runs on the helper's text; a caller that decodes content checks it against these.
        usedTokens,
        ...(repositoryIdentity ? { repositoryIdentity } : {})
      };
    }

    let classified = classifyGitHubFailure(result.stderr, result.stdout, action);
    const optionalScope = requirement.optionalScope;
    const optionalLevel = isWrite ? 'write' : 'read';
    const optionalGranted = optionalScope !== undefined
      && (appPermissions?.[optionalScope] === 'write' || appPermissions?.[optionalScope] === optionalLevel);
    if (classified.code === 'GITHUB_PERMISSION_MISSING' && optionalScope && credentialSource === 'github-app' && !optionalGranted
      && /Resource not accessible by integration/i.test(`${result.stderr}\n${result.stdout}`)) {
      // The App token holds the action's own scope, so a refusal here means the number names a
      // pull request the installation cannot reach: say which permission that is, not a generic hint.
      const hint = `GitHub ${action} was refused: the number most likely names a pull request, and this GitHub App installation does not grant ${optionalScope}:${optionalLevel}, which an issue action on a pull request needs. Use the matching pr_* action (pr_view, pr_comment), or add the Pull requests permission to the GitHub App and approve the installation change.`;
      classified = { ...classified, message: `${hint} Detail: ${result.stderr || result.stdout}`.trim().slice(0, 2_000) };
    }
    if (credentialSource === 'github-user') {
      // The user lane's refusals stay about the user lane: SAML is a per-organization state with its
      // own fix and revokes nothing, and a permission refusal never points at an operator secret.
      if (isGitHubSamlRefusal(`${result.stderr}\n${result.stdout}`)) {
        const saml = githubSamlRefusal(this.repositoryOwner(repoUrl));
        classified = { code: saml.code, message: saml.message, retryable: saml.retryable };
      } else if (classified.code === 'GITHUB_PERMISSION_MISSING') {
        classified = { ...classified, message: githubUserPermissionRefusal(action, result.stderr || result.stdout) };
      }
    }
    // Known errors stay authoritative; only the generic fallback gains an advisory diagnosis, and
    // the deterministic code and retryability are returned unchanged either way.
    // The advisory diagnosis is workspace-scoped (its redaction set and network profile), so a
    // repository-context read returns the deterministic code alone.
    const diagnosis = classified.code === 'GITHUB_ACTION_FAILED' && record
      ? await this.failureIntelligence?.diagnose({
        ownerId: record.ownerId,
        workspaceId: record.id,
        operation: `github ${action}`,
        deterministicCode: classified.code,
        exitCode: result.exitCode,
        stderr: result.stderr,
        stdout: result.stdout,
        networkProfile: record.networkProfile,
        secrets: () => ({ ...this.redactionSecrets(record.id), GITHUB_ACTION_TOKEN: activeToken }),
        ...(signal ? { signal } : {})
      }).catch(() => undefined)
      : undefined;
    return {
      result: {
        ok: false,
        message: classified.message,
        data: { output: result.stdout || result.stderr, ...(diagnosis ? { diagnosis } : {}) },
        error: {
          code: classified.code,
          message: classified.message,
          retryable: classified.retryable,
          ...(classified.retryAfterMs ? { retryAfterMs: classified.retryAfterMs } : {})
        },
        truncated: result.truncated
      },
      credentialSource,
      ...(repositoryIdentity ? { repositoryIdentity } : {})
    };
  }

  private async runPackageOperation(ownerId: string, operation: PackageOperation, validated: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    const data = await this.packages.execute(ownerId, operation, validated, signal);
    return { ok: true, message: packageMessage(operation, data), data, truncated: false };
  }

  /**
   * An operation handle is visible only to its owner: through its workspace's owner, or through the owner
   * recorded on a workspace-less (toolbox) handle. Any other handle reads as not found.
   */
  private ownedOperation(ownerId: string, operationId: string): TrackedOperation {
    const op = this.operations.getGenericOperation(operationId);
    const owned = op !== undefined && (op.workspaceId
      ? this.store.byOwnerAndId(ownerId, op.workspaceId) !== undefined
      : op.ownerId !== undefined && op.ownerId === ownerId);
    if (!owned) throw new HarnessError('NOT_FOUND', `operation ${operationId} not found`);
    return op;
  }

  /**
   * Removes agent traces past their retention, in bounded batches. It runs whether or not traces
   * are enabled, so turning the feature off never keeps old traces past their retention.
   */
  async purgeAgentTraces(now = Date.now(), signal?: AbortSignal): Promise<number> {
    return await this.tracePurger.purgeExpired(now, signal ? { signal } : {});
  }

  /**
   * `pushVerifier` is never reachable from the public API: only in-process callers (the coding engine) pass
   * it, and it makes a `git_push` decide the staged commit before anything is sent. `budgetMs` is how long the
   * API waits for this request (the only field the HTTP route sets), so work that answers with partial results,
   * such as repository listing, can finish inside it.
   */
  async execute(
    principal: PrincipalSelector | string,
    operation: RunnerOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    internal: { pushVerifier?: PushVerifier; budgetMs?: number | undefined } = {}
  ): Promise<RunnerResponse> {
    const receivedAt = Date.now();
    const ownerId = this.store.resolvePrincipal(typeof principal === 'string' ? { kind: 'owner', ownerId: principal } : principal);
    RunnerOperationSchema.parse(operation);
    const validated = withGeneratedIdempotencyKey(operation, TOOL_SCHEMA_BY_NAME[operation].parse(input) as Record<string, unknown>);
    if (operation === 'workspace_open') return await this.open(ownerId, validated);
    if (operation === 'workspace_list') return this.list(ownerId, validated);
    // Repository creation is not bound to a workspace: the repository does not exist yet.
    if (operation === 'github_repository_create') {
      return await this.repositoryCreator.create(ownerId, validated as GitHubRepositoryCreateInput, signal);
    }
    if (operation === 'github_repositories_list') {
      return await this.repositoryLister.list(ownerId, validated as GitHubRepositoriesListInput, { budgetMs: internal.budgetMs });
    }
    // A repository-context read never resolves a workspace, not even the single active one: the reference
    // names the repository explicitly, and no record, clone, or executor is involved.
    if (operation === 'github_read' && typeof validated.repository === 'string') {
      return await this.readRepositoryContext(ownerId, validated, signal);
    }
    if (operation === 'secrets_list') return this.secretsList(ownerId, validated);
    if (operation === 'bash' && validated.target === 'toolbox') return await this.runToolbox(ownerId, validated, signal);
    // Package operations are owner-scoped and never take a workspace mutation lock.
    if (isPackageOperation(operation)) return await this.runPackageOperation(ownerId, operation, validated, signal);
    // Trace reads are owner-scoped and workspace-independent: a trace outlives its workspace.
    if (isAgentTraceOperation(operation)) {
      return executeAgentTraceOperation(this.traceStore, ownerId, operation, validated, {
        now: Date.now(), maxSpans: this.config.agentTraces?.maxSpansPerTrace ?? 2_000
      });
    }
    if (operation === 'operation_status') {
      const op = this.ownedOperation(ownerId, validated.operationId as string);
      const offset = validated.cursor ? Number(validated.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new HarnessError('INVALID_INPUT', 'invalid operation output cursor');
      const total = op.output.length;
      const end = Math.min(total, offset + 65_536);
      const page = op.output.subarray(offset, end).toString('utf8');
      const isTruncated = end < total;
      const isOk = op.status !== 'failed' && op.status !== 'cancelled';
      return {
        ok: isOk,
        message: `Operation ${op.status}`,
        data: {
          operationId: op.id,
          status: op.status,
          kind: op.kind,
          createdAt: new Date(op.createdAt).toISOString(),
          deadline: op.deadlineMs ? new Date(op.deadlineMs).toISOString() : undefined,
          finishedAt: op.finishedAt ? new Date(op.finishedAt).toISOString() : undefined,
          progress: op.progress,
          result: op.result,
          output: page
        },
        ...(op.error ? { error: op.error } : {}),
        ...(isTruncated ? { cursor: String(end) } : {}),
        truncated: isTruncated
      };
    }
    if (operation === 'operation_cancel') {
      const opId = this.ownedOperation(ownerId, validated.operationId as string).id;
      const op = await this.operations.cancelGenericOperation(opId);
      return {
        ok: true,
        message: 'Operation cancelled',
        data: {
          operationId: op.id,
          status: op.status
        },
        truncated: false
      };
    }
    if (operation === 'operation_wait') {
      const timeoutMs = (validated.timeoutMs as number) || 60_000;
      if (validated.missionId !== undefined) {
        throw new HarnessError('NOT_SUPPORTED', 'missions are not available on this instance', 400, false);
      }
      if (validated.approvalId !== undefined) return await this.waitForApproval(ownerId, validated.approvalId as string, timeoutMs);
      if (validated.agentId !== undefined) return await this.waitForAgent(ownerId, validated.agentId as string, timeoutMs);
      const opId = this.ownedOperation(ownerId, validated.operationId as string).id;
      const startTime = Date.now();
      while (Date.now() - startTime < timeoutMs) {
        const op = this.operations.getGenericOperation(opId);
        if (!op) throw new HarnessError('NOT_FOUND', `operation ${opId} not found`);
        if (op.status === 'completed' || op.status === 'failed' || op.status === 'cancelled') {
          const isOk = op.status === 'completed';
          return {
            ok: isOk,
            message: `Operation ${op.status}`,
            data: {
              operationId: op.id,
              status: op.status,
              result: op.result,
              finishedAt: op.finishedAt ? new Date(op.finishedAt).toISOString() : undefined
            },
            ...(op.error ? { error: op.error } : {}),
            truncated: false
          };
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      return {
        ok: false,
        message: 'Operation wait timed out',
        error: {
          code: 'TIMEOUT',
          message: 'Operation did not reach terminal state within timeout',
          retryable: true,
          retryAfterMs: 2000,
          deadline: new Date(startTime + timeoutMs).toISOString()
        },
        truncated: false
      };
    }
    if (operation === 'workspace_set_active') {
      const targetId = validated.workspaceId as string;
      const targetRecord = this.store.byOwnerAndId(ownerId, targetId);
      if (!targetRecord) throw new HarnessError('NOT_FOUND', `workspace ${targetId} not found`);
      // The stored preference is consulted only when the target is unambiguous, so
      // reject a target resolution would ignore instead of reporting success for a
      // preference that never takes effect.
      const activeWorkspaces = this.store.list(ownerId).filter((w) => w.status === 'ACTIVE' || w.status === 'CREATING');
      const isActiveTarget = targetRecord.status === 'ACTIVE' || targetRecord.status === 'CREATING';
      const isRecoverableTarget = targetRecord.status === 'EXPIRED_RECOVERABLE' || targetRecord.status === 'NETWORK_QUARANTINED';
      if (isActiveTarget && activeWorkspaces.length > 1) {
        throw new HarnessError('CONFLICT', 'more than one active workspace exists; pass workspaceId on each call instead of setting a default', 409, true);
      }
      if (isRecoverableTarget && activeWorkspaces.length > 0) {
        throw new HarnessError('CONFLICT', 'an active workspace exists, so a recoverable workspace cannot become the default; pass workspaceId explicitly', 409, true);
      }
      if (!isActiveTarget && !isRecoverableTarget) {
        throw new HarnessError('CONFLICT', `workspace is ${targetRecord.status.toLowerCase()} and cannot be set as the active workspace`, 409, true);
      }
      this.store.setPreferredWorkspace(ownerId, targetId);
      return {
        ok: true,
        message: 'Active workspace set',
        data: { activeWorkspaceId: targetId, workspace: publicRecord(targetRecord) },
        truncated: false
      };
    }
    if (operation === 'git_identity_status') {
      const ws = validated.workspaceId ? this.requireWorkspace(ownerId, validated.workspaceId as string, false, true) : undefined;
      return { ok: true, message: 'Git identity status', data: this.resolveGitIdentity(ownerId, ws), truncated: false };
    }
    if (operation === 'git_identity_set') {
      const name = validated.name as string;
      const email = validated.email as string;
      if (validated.workspaceId) {
        const ws = this.requireWorkspace(ownerId, validated.workspaceId as string, false, true);
        this.store.update(ws.id, { gitAuthorName: name, gitAuthorEmail: email });
      } else {
        this.store.setGitIdentity(ownerId, { name, email });
      }
      return {
        ok: true,
        message: 'Git identity configured',
        data: { name, email },
        truncated: false
      };
    }

    if (operation === 'artifacts_list') {
      try {
        const page = this.requireArtifacts().list(ownerId, {
          limit: validated.limit as number,
          ...(validated.cursor ? { cursor: validated.cursor as string } : {})
        });
        return { ok: true, message: 'Artifacts listed', data: { artifacts: page.artifacts }, truncated: false, ...(page.cursor ? { cursor: page.cursor } : {}) };
      } catch (error) {
        if (error instanceof ArtifactStoreError) {
          const status = error.code === 'NOT_FOUND' ? 404 : (error.code === 'CONFLICT' ? 409 : (error.code === 'LIMIT_EXCEEDED' ? 429 : 400));
          throw new HarnessError(error.code, error.message, status, false);
        }
        throw error;
      }
    }
    if (operation === 'artifacts_read') {
      try {
        const chunk = this.requireArtifacts().read(ownerId, {
          artifactId: validated.artifactId as string,
          ...(validated.offset !== undefined ? { offset: validated.offset as number } : {}),
          ...(validated.limit !== undefined ? { limit: validated.limit as number } : {})
        });
        return { ok: true, message: 'Artifact chunk read', data: chunk, truncated: !chunk.eof, ...(chunk.eof ? {} : { cursor: String(chunk.offset + chunk.bytesReturned) }) };
      } catch (error) {
        if (error instanceof ArtifactStoreError) {
          const status = error.code === 'NOT_FOUND' ? 404 : (error.code === 'CONFLICT' ? 409 : (error.code === 'LIMIT_EXCEEDED' ? 429 : 400));
          throw new HarnessError(error.code, error.message, status, false);
        }
        throw error;
      }
    }
    if (operation === 'artifacts_delete') {
      try {
        const deleted = this.requireArtifacts().delete(
          ownerId,
          validated.artifactId as string,
          (validated.expectedGeneration as number) ?? 1,
          (database, _owner, artifact) => this.metadata?.recordAuditInTransaction(
            database, ownerId, 'artifact.deleted', 'artifact', artifact.artifactId, artifact.generation
          )
        );
        return { ok: true, message: 'Artifact deleted', data: deleted, truncated: false };
      } catch (error) {
        if (error instanceof ArtifactStoreError) {
          const status = error.code === 'NOT_FOUND' ? 404 : (error.code === 'CONFLICT' ? 409 : (error.code === 'LIMIT_EXCEEDED' ? 429 : 400));
          throw new HarnessError(error.code, error.message, status, false);
        }
        throw error;
      }
    }

    const workspaceId = validated.workspaceId as string | undefined;
    if (operation === 'workspace_status') return this.status(ownerId, workspaceId);
    if (operation === 'workspace_capabilities') {
      const githubRepositoryCreate = this.repositoryCreator.capability(ownerId);
      // Without a workspaceId and with no active workspace, only principal-level capabilities exist;
      // an explicit or ambiguous workspace selection keeps its usual errors.
      let rec: WorkspaceRecord;
      try {
        rec = this.requireWorkspace(ownerId, workspaceId, false, true);
      } catch (error) {
        if (workspaceId !== undefined || !(error instanceof HarnessError) || error.code !== 'NOT_FOUND') throw error;
        const projects = this.projectCapabilities(ownerId);
        const data: PrincipalCapabilityResult = { workspaceId: null, repository: null, githubRepositoryCreate, workspaceLifetime: this.workspaceLifetimeCapability(), ...(projects ? { projects } : {}) };
        return { ok: true, message: 'Principal capabilities retrieved (no active workspace)', data, truncated: false };
      }
      const caps = this.computeWorkspaceCapabilities(this.resolveRepositoryView(rec, validated, 'primary', operation).scoped);
      return {
        ok: true,
        message: 'Workspace capabilities retrieved',
        data: { ...caps, githubRepositoryCreate, workspaceLifetime: this.workspaceLifetimeCapability(), ...this.projectCapabilityField(ownerId) },
        truncated: false
      };
    }
    if (operation === 'workspace_repos_list') {
      const rec = this.requireWorkspace(ownerId, workspaceId, false, true);
      const { multiRepository, entries } = this.workspaceRepositoryEntries(rec);
      return {
        ok: true,
        message: 'Workspace repositories listed',
        data: { workspaceId: rec.id, multiRepository, repositories: entries.map((entry) => publicRepositoryEntry(entry, multiRepository)) },
        truncated: false
      };
    }
    if (operation === 'workspace_repo_status') {
      const rec = this.requireWorkspace(ownerId, workspaceId, false, true);
      if (rec.status === 'CLOSED' || rec.status === 'FAILED' || rec.status === 'CREATING' || rec.status === 'REAPING') {
        throw new HarnessError('CONFLICT', `workspace is ${rec.status.toLowerCase()}`, 409, rec.status === 'CREATING' || rec.status === 'REAPING');
      }
      const { multiRepository, entries } = this.workspaceRepositoryEntries(rec);
      const selector = validated.repositoryId as string | undefined;
      const selected = selector === undefined ? entries : [findRepository(entries, selector)];
      if (selected.some((entry) => entry === undefined)) throw unknownRepository(entries, selector!);
      const repositories: Record<string, unknown>[] = [];
      for (const entry of selected as WorkspaceRepositoryRecord[]) {
        const view = multiRepository ? scopedRecordView(rec, entry) : rec;
        const result = await this.runRecoveryWorker(view, 'workspace_recover', { mode: 'status' }, signal).catch((error: unknown) => ({
          ok: false, message: error instanceof Error ? error.message : 'repository status failed', data: undefined
        }));
        const data = result.ok && result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : undefined;
        const statusText = typeof data?.status === 'string' ? data.status : '';
        const branchLine = statusText.split('\n').find((line) => line.startsWith('## '))?.slice(3) ?? null;
        repositories.push({
          ...publicRepositoryEntry(entry, multiRepository),
          ...(data ? {
            branch: branchLine,
            hasUncommitted: data.hasUncommitted === true,
            status: statusText
          } : { error: result.message.slice(0, 2_000) })
        });
      }
      return { ok: true, message: 'Workspace repository status', data: { workspaceId: rec.id, multiRepository, repositories }, truncated: false };
    }
    if (operation === 'workspace_close') {
      const rec = this.requireWorkspace(ownerId, workspaceId, false, true);
      return await this.close(ownerId, rec.id);
    }
    if (operation === 'workspace_lease_renew') {
      const rec = this.requireWorkspace(ownerId, workspaceId, false, true);
      if (rec.status === 'CLOSED' || rec.status === 'FAILED') {
        throw new HarnessError('EXPIRED', `workspace is ${rec.status.toLowerCase()} and cannot be renewed`, 410);
      }
      if (rec.status === 'CREATING' || rec.status === 'REAPING') {
        throw new HarnessError('CONFLICT', `workspace is ${rec.status.toLowerCase()}`, 409, true);
      }
      const now = Date.now();
      if (rec.hardExpiresAt <= now) {
        throw new HarnessError('EXPIRED', 'Workspace hard lease limit reached and cannot be renewed', 410);
      }
      const isRecoverable = rec.status === 'EXPIRED_RECOVERABLE';
      if (isRecoverable) {
        const activeSiblings = this.store.list(ownerId).filter((w) => w.id !== rec.id && countedStatus.has(w.status));
        const limit = this.activeWorkspaceLimit();
        if (activeSiblings.length >= limit) {
          throw this.activeWorkspaceLimitError(activeSiblings.length, limit);
        }
        const holdExpiry = now + 300_000;
        try {
          this.store.acquireRecoverableMutationLease(rec.id, rec.generation, holdExpiry);
        } catch {
          throw new HarnessError('CONFLICT', 'workspace lifecycle changed or was reaped during renewal', 409);
        }
      }
      try {
        const extSec = (validated.extensionSeconds as number) ?? this.idleTtlSecondsFor(rec);
        const requestedExpires = now + extSec * 1000;
        const newExpires = Math.min(rec.hardExpiresAt, requestedExpires);
        let activeRecord = rec;
        if (isRecoverable) {
          activeRecord = await this.ensureActiveExecutor(rec);
        }
        let updated: WorkspaceRecord | undefined;
        try {
          updated = this.store.activateWithLimit(
            activeRecord.id,
            activeRecord.generation,
            ['ACTIVE', 'EXPIRED_RECOVERABLE'],
            { status: 'ACTIVE', lastActivityAt: now, expiresAt: newExpires },
            this.configuredActiveWorkspaceLimit()
          );
        } catch (error) {
          if (error instanceof ActiveWorkspaceLimitReachedError) {
            throw this.activeWorkspaceLimitError(error.active, error.limit);
          }
          throw error;
        }
        if (!updated) {
          throw new HarnessError('CONFLICT', 'workspace lifecycle changed or was reaped during renewal', 409);
        }
        return renewedLeaseResult(updated, rec.expiresAt, requestedExpires);
      } finally {
        if (isRecoverable) {
          this.store.releaseMutationLease(rec.id, rec.generation);
        }
      }
    }
    if (operation === 'workspace_recover') {
      const rec = this.requireWorkspace(ownerId, workspaceId, false, true);
      if (rec.status === 'CLOSED' || rec.status === 'FAILED') {
        throw new HarnessError('EXPIRED', `workspace is ${rec.status.toLowerCase()} and cannot be recovered`, 410);
      }
      if (rec.status === 'CREATING' || rec.status === 'REAPING') {
        throw new HarnessError('CONFLICT', `workspace is ${rec.status.toLowerCase()}`, 409, true);
      }
      const mode = (validated.mode as 'resume' | 'status' | 'patch' | 'export') ?? 'resume';
      if (mode === 'resume') {
        const now = Date.now();
        if (rec.hardExpiresAt <= now) {
          throw new HarnessError('EXPIRED', 'Workspace hard lease limit reached and cannot be recovered to active state; use mode: export to save work', 410);
        }
        const isRecoverable = rec.status === 'EXPIRED_RECOVERABLE';
        if (isRecoverable) {
          const activeSiblings = this.store.list(ownerId).filter((w) => w.id !== rec.id && countedStatus.has(w.status));
          const limit = this.activeWorkspaceLimit();
          if (activeSiblings.length >= limit) {
            throw this.activeWorkspaceLimitError(activeSiblings.length, limit);
          }
          const holdExpiry = now + 300_000;
          try {
            this.store.acquireRecoverableMutationLease(rec.id, rec.generation, holdExpiry);
          } catch {
            throw new HarnessError('CONFLICT', 'workspace lifecycle changed or was reaped during recovery', 409);
          }
        }
        try {
          const activeRecord = await this.ensureActiveExecutor(rec);
          const extSec = this.idleTtlSecondsFor(activeRecord);
          const newExpires = Math.min(activeRecord.hardExpiresAt, now + extSec * 1000);
          let updated: WorkspaceRecord | undefined;
          try {
            updated = this.store.activateWithLimit(
              activeRecord.id,
              activeRecord.generation,
              ['ACTIVE', 'EXPIRED_RECOVERABLE', 'NETWORK_QUARANTINED'],
              { status: 'ACTIVE', lastActivityAt: now, expiresAt: newExpires, error: null },
              this.configuredActiveWorkspaceLimit()
            );
          } catch (error) {
            if (error instanceof ActiveWorkspaceLimitReachedError) {
              throw this.activeWorkspaceLimitError(error.active, error.limit);
            }
            throw error;
          }
          if (!updated) {
            throw new HarnessError('CONFLICT', 'workspace lifecycle changed or was reaped during recovery', 409);
          }
          return {
            ok: true,
            message: 'Workspace recovered to active state',
            data: publicRecord(updated),
            truncated: false
          };
        } finally {
          if (isRecoverable) {
            this.store.releaseMutationLease(rec.id, rec.generation);
          }
        }
      }
      const { multiRepository, entries: repositoryEntries } = this.workspaceRepositoryEntries(rec);
      const view = this.resolveRepositoryView(rec, validated, mode === 'export' ? 'required' : 'optional', 'workspace_recover').scoped;
      if ((mode === 'status' || mode === 'patch') && multiRepository && !view.repositoryScope) {
        // Without a selector a multi-repository workspace reports every checkout, each under its own key.
        const repositories: Record<string, unknown>[] = [];
        for (const entry of repositoryEntries) {
          const result = await this.runRecoveryWorker(scopedRecordView(rec, entry), 'workspace_recover', { mode }, signal);
          repositories.push({
            repositoryId: entry.id,
            alias: entry.alias,
            ...(result.data && typeof result.data === 'object' ? result.data : {}),
            ...(result.ok ? {} : { error: result.error ?? { code: 'INTERNAL_ERROR', message: result.message, retryable: true } })
          });
        }
        return {
          ok: true,
          message: mode === 'status' ? 'Workspace recovery status' : 'Workspace recovery patch',
          data: { workspace: publicRecord(rec), repositories },
          truncated: false
        };
      }
      if (mode === 'status') {
        const recoverRes = await this.runRecoveryWorker(view, 'workspace_recover', { mode: 'status' }, signal);
        return {
          ok: true,
          message: 'Workspace recovery status',
          data: {
            workspace: publicRecord(rec),
            ...(recoverRes.data && typeof recoverRes.data === 'object' ? recoverRes.data : {})
          },
          truncated: false
        };
      }
      if (mode === 'patch') {
        const patchRes = await this.runRecoveryWorker(view, 'workspace_recover', { mode: 'patch' }, signal);
        return {
          ok: true,
          message: 'Workspace recovery patch',
          data: {
            workspace: publicRecord(rec),
            ...(patchRes.data && typeof patchRes.data === 'object' ? patchRes.data : {})
          },
          truncated: false
        };
      }
      if (mode === 'export') {
        assertRepositoryWritable(view, 'workspace_recover export');
        const holdExpiry = Date.now() + 300_000;
        try {
          this.store.acquireRecoverableMutationLease(rec.id, rec.generation, holdExpiry);
        } catch {
          throw new HarnessError('CONFLICT', 'workspace lifecycle changed during export', 409);
        }
        try {
          const targetBranch = (validated.targetBranch as string | undefined) ?? await this.currentBranch(view, signal);
          const snapshotRes = await this.runRecoveryWorker(view, 'workspace_recover', {
            mode: 'snapshot_commit',
            message: `chore(recovery): export snapshot for ${targetBranch}`
          }, signal, true);
          if (!snapshotRes.ok) {
            return {
              ok: false,
              message: `Recovery snapshot failed: ${snapshotRes.message}`,
              data: { step: 'snapshot_commit', error: snapshotRes.message },
              error: { code: 'INTERNAL_ERROR', message: snapshotRes.message, retryable: true },
              truncated: false
            };
          }
          const snapshotData = snapshotRes.data as { headCommitSha?: string; committedChanges?: boolean } | undefined;
          const pushResult = await this.remotePush(view, { refspec: `HEAD:refs/heads/${targetBranch}` }, signal);
          return {
            ok: pushResult.ok,
            message: pushResult.ok ? `Recovered work exported to ${targetBranch}` : 'Workspace export failed',
            data: {
              workspace: publicRecord(rec),
              branch: targetBranch,
              commitSha: snapshotData?.headCommitSha,
              committedChanges: snapshotData?.committedChanges,
              pushResult: pushResult.data
            },
            truncated: false
          };
        } finally {
          this.store.releaseMutationLease(rec.id, rec.generation);
        }
      }
    }
    if (AgentManager.isPublicOperation(operation)) {
      if (!this.agentManager) throw new HarnessError('UNAVAILABLE', 'agent execution is not configured', 503, false);
      if (operation === 'agent_spawn' && validated.projectId !== undefined) {
        return await this.spawnFromProject(ownerId, validated);
      }
      const targetWorkspace = this.requireWorkspace(ownerId, workspaceId, false, true);
      // A workspace opened from a Project keeps that project's narrow-only agent defaults even when
      // the call names only the workspace; one whose project is gone admits no new agent.
      if (operation === 'agent_spawn' && this.metadata?.projectDefaults.hasWorkspaceBinding(ownerId, targetWorkspace.id)) {
        const bound = this.metadata.projectDefaults.projectOfWorkspace(ownerId, targetWorkspace.id);
        if (bound === null) {
          throw new HarnessError('CONFLICT', 'the project this workspace was opened from no longer exists; open a new workspace to start an agent', 409, false);
        }
        return await this.spawnFromProject(ownerId, { ...validated, projectId: bound, workspaceId: targetWorkspace.id });
      }
      if (operation === 'agent_spawn' && validated.recipes !== undefined) {
        throw new HarnessError('INVALID_INPUT', 'recipes select from the task recipes of a project; pass projectId or spawn in a workspace opened from a project', 400, false);
      }
      // A spawn's guidance selector is normalized to the stable id (or dropped for a single repository,
      // keeping its idempotency payload unchanged) and an unknown repository is refused before admission.
      if (operation === 'agent_spawn' && validated.repositoryId !== undefined) {
        this.resolveRepositoryView(targetWorkspace, validated, 'optional', operation);
      }
      return await this.agentManager.dispatch(ownerId, targetWorkspace, operation, validated);
    }
    if (operation === 'workspace_repo_add' || operation === 'workspace_repo_remove') {
      return await this.changeRepositories(ownerId, operation, validated);
    }
    if (operation === 'workspace_repos_finalize') {
      return await this.finalizeRepositories(principal, ownerId, validated as ReposFinalizeInput & { workspaceId?: string }, signal);
    }

    const workspaceRecord = this.touch(this.requireWorkspace(ownerId, workspaceId, true, false));
    await this.enforceActiveLimits(workspaceRecord);
    const record = this.scopeRecordForOperation(workspaceRecord, operation, validated);

    const dispatchAction = async (): Promise<RunnerResponse> => {
    if (operation === 'artifacts_snapshot') {
      const created = await this.snapshotArtifact(principal, validated as {
        workspaceId?: string;
        repositoryId?: string;
        path: string;
        logicalName: string;
        retentionSeconds?: number;
      });
      return { ok: true, message: 'Artifact snapshot created', data: created, truncated: false };
    }
    if (operation === 'artifacts_restore') {
      const restored = await this.restoreArtifact(principal, validated as {
        artifactId: string;
        workspaceId?: string;
        repositoryId?: string;
        path: string;
        overwrite?: boolean;
        expectedSha256?: string;
      }, signal);
      return { ok: true, message: 'Artifact restored to workspace', data: restored, truncated: false };
    }
    if (operation === 'workspace_context') {
      let branch = '';
      try {
        branch = await this.currentBranch(record, signal);
      } catch { /* branch resolution optional */ }
      const gitIdentity = this.resolveGitIdentity(ownerId, record);
      const caps = this.computeWorkspaceCapabilities(record);
      let manifest: unknown = undefined;
      try {
        const scanRes = await this.runWorker(record, 'workspace_context', validated, signal);
        if (scanRes.ok && scanRes.data && typeof scanRes.data === 'object' && 'manifest' in scanRes.data) {
          const rawManifest = scanRes.data.manifest as Record<string, unknown>;
          const rawItems = Array.isArray(rawManifest.items) ? rawManifest.items : [];
          const maxBytes = Math.min(Math.max(Number((validated as { maxBytes?: number }).maxBytes || 32768), 4096), 131072);
          const sanitizedItems: any[] = [];
          let accumulatedBytes = 0;
          let truncated = Boolean(rawManifest.truncated);
          const truncationReasons = Array.isArray(rawManifest.truncationReasons) ? [...rawManifest.truncationReasons] : [];

          // Instruction activity is decided by the same selection agent bootstrap uses, so the
          // manifest and an agent's injected guidance cannot disagree about which files apply.
          const attributedItems = applyGuidanceActivity((rawItems as Record<string, unknown>[]).map((rawItem) => sanitizeAndAttributeProvenance(rawItem, {
            partitionSource: 'repository',
            repositoryRoot: record.workspacePath
          })), (validated as { clientProfile?: GuidanceProfile }).clientProfile ?? 'all');
          for (const item of attributedItems) {
            const itemBytes = Buffer.byteLength(JSON.stringify(item));
            if (accumulatedBytes + itemBytes > maxBytes) {
              truncated = true;
              if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
              break;
            }
            sanitizedItems.push(item);
            accumulatedBytes += itemBytes;
          }

          const precedenceRank: Record<string, number> = {
            'built-in': 4,
            'owner': 3,
            'workspace': 2,
            'repository': 1
          };

          const mergeSkillItem = (sItem: any) => {
            const existingIdx = sanitizedItems.findIndex((it) => it.id === sItem.id);
            if (existingIdx === -1) {
              const sBytes = Buffer.byteLength(JSON.stringify(sItem));
              if (accumulatedBytes + sBytes <= maxBytes) {
                sanitizedItems.push(sItem);
                accumulatedBytes += sBytes;
              } else {
                truncated = true;
                if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
              }
              return;
            }
            const existing = sanitizedItems[existingIdx]!;
            const newRank = precedenceRank[sItem.provenance.source] || 0;
            const existingRank = precedenceRank[existing.provenance.source] || 0;
            if (newRank <= existingRank) return;
            // Replacement is byte-accounted: return the superseded item's serialized size to the
            // budget before admitting the higher-precedence candidate, so returnedBytes is never
            // stale and a replacement can never push the manifest past maxBytes.
            const sBytes = Buffer.byteLength(JSON.stringify(sItem));
            const existingBytes = Buffer.byteLength(JSON.stringify(existing));
            const nextBytes = accumulatedBytes - existingBytes + sBytes;
            if (nextBytes > maxBytes) {
              truncated = true;
              if (!truncationReasons.includes('byte-budget')) truncationReasons.push('byte-budget');
              return;
            }
            sanitizedItems[existingIdx] = sItem;
            accumulatedBytes = nextBytes;
          };

          const include = Array.isArray((validated as any).include) ? (validated as any).include : ['instructions', 'languages', 'test_commands', 'skills'];
          if (include.includes('skills')) {
            // The Runner host trusts only the per-workspace owner toolkit projection it composed and
            // mounted. `/opt/cloud-harness/owner-skills` is the executor mount target; reading it here
            // would attribute host-global content that is not scoped to this workspace or principal.
            const ownerRoot = join(record.workspacePath, 'toolkit-projection', 'owner-skills');
            try {
              const ownerEntries = await readdir(ownerRoot, { withFileTypes: true });
              for (const oe of ownerEntries) {
                if (oe.isDirectory()) {
                  const sFile = join(ownerRoot, oe.name, 'SKILL.md');
                  try {
                    const sRaw = await readFile(sFile);
                    const sHash = createHash('sha256').update(sRaw).digest('hex');
                    const sItem = sanitizeAndAttributeProvenance({
                      id: `ctx_skill_${oe.name}`,
                      kind: 'skill-summary',
                      format: 'skill-md',
                      path: sFile,
                      clients: ['all'],
                      contentSha256: sHash,
                      excerpt: `Skill "${oe.name}" (owner)`
                    }, {
                      partitionSource: 'owner',
                      trustedRoot: ownerRoot
                    });
                    mergeSkillItem(sItem);
                  } catch { /* skip */ }
                }
              }
            } catch { /* owner root absent */ }

            // `/opt/cloud-harness/skills` is likewise an executor mount target, not a Runner host
            // path. `BUILTIN_SKILLS_ROOT` is the single operator-facing name for this tier: it is
            // the directory mounted read-only into every executor and the directory scanned here,
            // so the trusted partition stays identical to the one the executor actually sees.
            // Only an operator-declared Runner catalog may carry the built-in partition.
            const builtinRoot = this.config.builtinSkillsRoot;
            if (builtinRoot) {
              try {
                const builtinEntries = await readdir(builtinRoot, { withFileTypes: true });
                for (const be of builtinEntries) {
                  if (be.isDirectory()) {
                    const sFile = join(builtinRoot, be.name, 'SKILL.md');
                    try {
                      const sRaw = await readFile(sFile);
                      const sHash = createHash('sha256').update(sRaw).digest('hex');
                      const sItem = sanitizeAndAttributeProvenance({
                        id: `ctx_skill_${be.name}`,
                        kind: 'skill-summary',
                        format: 'skill-md',
                        path: sFile,
                        clients: ['all'],
                        contentSha256: sHash,
                        excerpt: `Skill "${be.name}" (built-in)`
                      }, {
                        partitionSource: 'built-in',
                        trustedRoot: builtinRoot
                      });
                      mergeSkillItem(sItem);
                    } catch { /* skip */ }
                  }
                }
              } catch { /* builtin root absent */ }
            }
          }

          manifest = {
            contractVersion: 1,
            returnedBytes: accumulatedBytes,
            scannedFiles: typeof rawManifest.scannedFiles === 'number' ? rawManifest.scannedFiles : sanitizedItems.length,
            scannedSourceBytes: typeof rawManifest.scannedSourceBytes === 'number' ? rawManifest.scannedSourceBytes : accumulatedBytes,
            truncated,
            truncationReasons,
            cursor: typeof rawManifest.cursor === 'string' ? rawManifest.cursor : undefined,
            items: sanitizedItems,
            warnings: Array.isArray(rawManifest.warnings) ? rawManifest.warnings : []
          };
        }
      } catch {
        // manifest scanning is non-blocking
      }
      return {
        ok: true,
        message: 'Workspace context',
        data: {
          workspace: this.publicWorkspaceRecord(record),
          branch,
          gitIdentity,
          capabilities: caps.capabilities,
          permissions: caps.permissions,
          operations: caps.operations,
          ...(manifest ? { manifest } : {})
        },
        truncated: false
      };
    }
    if (operation === 'memories_write') {
      const scope = (validated.scope || 'workspace') as 'owner' | 'repository' | 'workspace';
      const repoKey = scope === 'repository' ? memoryRepositoryKey(record) : null;
      const expectedGen = typeof validated.expectedGeneration === 'number' ? validated.expectedGeneration : 0;
      let mem;
      try {
        const copy = this.memoryCopyOption(ownerId, { scope, workspaceId: scope === 'workspace' ? record.id : null });
        if (expectedGen === 0) {
          mem = this.store.createMemory({
            principalId: ownerId,
            scope,
            repositoryKey: repoKey,
            workspaceId: scope === 'workspace' ? record.id : null,
            name: validated.name as string,
            content: validated.content as string,
            ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
            ...(typeof validated.retentionSeconds === 'number' ? { retentionSeconds: validated.retentionSeconds } : {})
          }, copy);
        } else {
          mem = this.store.updateMemory({
            principalId: ownerId,
            ...(typeof validated.name === 'string' ? { name: validated.name } : {}),
            scope,
            repositoryKey: repoKey,
            workspaceId: scope === 'workspace' ? record.id : null,
            content: validated.content as string,
            ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
            ...(typeof validated.retentionSeconds === 'number' ? { retentionSeconds: validated.retentionSeconds } : {}),
            expectedGeneration: expectedGen
          }, copy);
        }
        this.auditWorkspaceMutation(ownerId, 'memory.written', record, { name: String(validated.name), scope, generation: mem.generation });
      } catch (err: unknown) {
        if (err instanceof Error && (err.message.includes('conflict') || err.message.includes('already exists'))) {
          throw new HarnessError('CONFLICT', err.message, 409, false);
        }
        throw err;
      }
      return { ok: true, message: 'Memory note saved', data: mem, truncated: false };
    }
    if (operation === 'memories_read') {
      const scope = validated.scope as 'owner' | 'repository' | 'workspace' | undefined;
      const repoKey = scope === 'repository' ? memoryRepositoryKey(record) : null;
      const mem = this.store.readMemory({
        principalId: ownerId,
        ...(typeof validated.memoryId === 'string' ? { id: validated.memoryId } : {}),
        ...(typeof validated.name === 'string' ? { name: validated.name } : {}),
        ...(scope ? { scope } : {}),
        repositoryKey: repoKey,
        workspaceId: record.id
      });
      if (!mem) {
        throw new HarnessError('NOT_FOUND', 'memory note not found', 404, false);
      }
      return { ok: true, message: 'Memory note read', data: mem, truncated: false };
    }
    if (operation === 'memories_list') {
      const scope = validated.scope as 'owner' | 'repository' | 'workspace' | undefined;
      const repoKey = scope === 'repository' ? memoryRepositoryKey(record) : null;
      const { memories, nextCursor } = this.store.listMemories({
        principalId: ownerId,
        ...(scope ? { scope } : {}),
        repositoryKey: repoKey,
        workspaceId: record.id,
        ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
        ...(typeof validated.limit === 'number' ? { limit: validated.limit } : {}),
        ...(typeof validated.cursor === 'string' ? { cursor: validated.cursor } : {})
      });
      return {
        ok: true,
        message: `Found ${memories.length} memories`,
        data: { memories: memories.map(m => ({ id: m.id, name: m.name, scope: m.scope, tags: m.tags, generation: m.generation, provenance: m.provenance })) },
        truncated: Boolean(nextCursor),
        ...(nextCursor ? { cursor: nextCursor } : {})
      };
    }
    if (operation === 'memories_search') {
      const scope = validated.scope as 'owner' | 'repository' | 'workspace' | undefined;
      const repoKey = scope === 'repository' ? memoryRepositoryKey(record) : null;
      const { memories, nextCursor } = this.store.searchMemories({
        principalId: ownerId,
        query: validated.query as string,
        ...(scope ? { scope } : {}),
        repositoryKey: repoKey,
        workspaceId: record.id,
        ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
        ...(typeof validated.limit === 'number' ? { limit: validated.limit } : {}),
        ...(typeof validated.cursor === 'string' ? { cursor: validated.cursor } : {})
      });
      return {
        ok: true,
        message: `Found ${memories.length} matching memories`,
        data: { memories },
        truncated: Boolean(nextCursor),
        ...(nextCursor ? { cursor: nextCursor } : {})
      };
    }
    if (operation === 'memories_delete') {
      const scope = validated.scope as 'owner' | 'repository' | 'workspace' | undefined;
      const repoKey = scope === 'repository' ? memoryRepositoryKey(record) : null;
      try {
        this.store.deleteMemory({
          principalId: ownerId,
          ...(typeof validated.memoryId === 'string' ? { id: validated.memoryId } : {}),
          ...(typeof validated.name === 'string' ? { name: validated.name } : {}),
          ...(scope ? { scope } : {}),
          repositoryKey: repoKey,
          workspaceId: record.id,
          expectedGeneration: (validated.expectedGeneration as number) || 1
        });
        this.auditWorkspaceMutation(ownerId, 'memory.deleted', record, {
          ...(typeof validated.memoryId === 'string' ? { memoryId: validated.memoryId } : {}),
          ...(typeof validated.name === 'string' ? { name: validated.name } : {})
        });
      } catch (err: unknown) {
        if (err instanceof Error && err.message.includes('conflict')) {
          throw new HarnessError('CONFLICT', err.message, 409, false);
        }
        if (err instanceof Error && err.message.includes('not found')) {
          throw new HarnessError('NOT_FOUND', err.message, 404, false);
        }
        throw err;
      }
      return { ok: true, message: 'Memory note deleted', data: { deleted: true }, truncated: false };
    }
    if (operation === 'knowledge_create') {
      const scope = (validated.scope || 'workspace') as KnowledgeScope;
      const kind = (validated.kind || 'memory') as KnowledgeKind;
      const item = this.store.knowledge.createItem({
        principalId: ownerId,
        kind,
        scope,
        projectId: scope === 'project' ? (validated.projectId as string ?? null) : null,
        workspaceId: scope === 'workspace' ? record.id : null,
        repositoryKey: scope === 'repository' ? memoryRepositoryKey(record) : null,
        title: validated.title as string,
        content: validated.content as string,
        journalType: validated.journalType as any,
        occurredAt: typeof validated.occurredAt === 'number' ? validated.occurredAt : null,
        tags: Array.isArray(validated.tags) ? validated.tags as string[] : [],
        retentionSeconds: typeof validated.retentionSeconds === 'number' ? validated.retentionSeconds : null,
        expectedGeneration: typeof validated.expectedGeneration === 'number' ? validated.expectedGeneration : 0,
        idempotencyKey: typeof validated.idempotencyKey === 'string' ? validated.idempotencyKey : null
      });
      this.auditWorkspaceMutation(ownerId, 'knowledge.created', record, { id: item.id, kind: item.kind, scope: item.scope, title: item.title });
      return { ok: true, message: 'Knowledge item created', data: item, truncated: false };
    }
    if (operation === 'knowledge_read') {
      this.requireKnowledgeFromRepository(ownerId, record, [validated.id as string]);
      const item = this.store.knowledge.readItem({ principalId: ownerId, id: validated.id as string });
      if (!item) {
        throw new HarnessError('NOT_FOUND', 'knowledge item not found', 404, false);
      }
      return { ok: true, message: 'Knowledge item read', data: item, truncated: false };
    }
    if (operation === 'knowledge_update') {
      this.requireKnowledgeFromRepository(ownerId, record, [validated.id as string]);
      const res = this.store.knowledge.updateItem({
        principalId: ownerId,
        id: validated.id as string,
        expectedGeneration: validated.expectedGeneration as number,
        ...(typeof validated.title === 'string' ? { title: validated.title } : {}),
        ...(typeof validated.content === 'string' ? { content: validated.content } : {}),
        ...(validated.journalType ? { journalType: validated.journalType as any } : {}),
        ...(typeof validated.occurredAt === 'number' ? { occurredAt: validated.occurredAt } : {}),
        ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
        ...(typeof validated.retentionSeconds === 'number' ? { retentionSeconds: validated.retentionSeconds } : {})
      });
      if (!res.success) {
        throw new HarnessError('CONFLICT', 'knowledge item generation conflict', 409, false);
      }
      this.auditWorkspaceMutation(ownerId, 'knowledge.updated', record, { id: res.item.id, generation: res.item.generation });
      return { ok: true, message: 'Knowledge item updated', data: res.item, truncated: false };
    }
    if (operation === 'knowledge_delete') {
      this.requireKnowledgeFromRepository(ownerId, record, [validated.id as string]);
      const res = this.store.knowledge.deleteItem({
        principalId: ownerId,
        id: validated.id as string,
        expectedGeneration: validated.expectedGeneration as number
      });
      if (!res.success) {
        throw new HarnessError('CONFLICT', 'knowledge item generation conflict', 409, false);
      }
      this.auditWorkspaceMutation(ownerId, 'knowledge.deleted', record, { id: validated.id as string });
      return { ok: true, message: 'Knowledge item deleted', data: { deleted: true }, truncated: false };
    }
    if (operation === 'knowledge_list') {
      const scope = validated.scope as KnowledgeScope | undefined;
      const { items, nextCursor } = this.store.knowledge.listItems({
        principalId: ownerId,
        ...(validated.kind ? { kind: validated.kind as any } : {}),
        ...(scope ? { scope } : {}),
        ...(validated.projectId ? { projectId: validated.projectId as string } : {}),
        workspaceId: scope === 'workspace' ? record.id : null,
        // Repository-scoped knowledge of other repositories stays out of a workspace's answers.
        repositoryKey: memoryRepositoryKey(record),
        ...(validated.journalType ? { journalType: validated.journalType as any } : {}),
        ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
        ...(validated.tagMatch ? { tagMatch: validated.tagMatch as any } : {}),
        ...(typeof validated.limit === 'number' ? { limit: validated.limit } : {}),
        ...(typeof validated.cursor === 'string' ? { cursor: validated.cursor } : {})
      });
      return {
        ok: true,
        message: `Found ${items.length} knowledge items`,
        data: { items },
        truncated: Boolean(nextCursor),
        ...(nextCursor ? { cursor: nextCursor } : {})
      };
    }
    if (operation === 'knowledge_search') {
      const scope = validated.scope as KnowledgeScope | undefined;
      const { results, nextCursor } = this.store.knowledge.searchItems({
        principalId: ownerId,
        query: validated.query as string,
        ...(Array.isArray(validated.kinds) ? { kinds: validated.kinds as any } : {}),
        ...(scope ? { scope } : {}),
        ...(validated.projectId ? { projectId: validated.projectId as string } : {}),
        workspaceId: scope === 'workspace' ? record.id : null,
        repositoryKey: memoryRepositoryKey(record),
        ...(validated.journalType ? { journalType: validated.journalType as any } : {}),
        ...(Array.isArray(validated.tags) ? { tags: validated.tags as string[] } : {}),
        ...(validated.tagMatch ? { tagMatch: validated.tagMatch as any } : {}),
        ...(typeof validated.limit === 'number' ? { limit: validated.limit } : {}),
        ...(typeof validated.cursor === 'string' ? { cursor: validated.cursor } : {})
      });
      return {
        ok: true,
        message: `Found ${results.length} matching knowledge items`,
        data: { results },
        truncated: Boolean(nextCursor),
        ...(nextCursor ? { cursor: nextCursor } : {})
      };
    }
    if (operation === 'knowledge_link') {
      this.requireKnowledgeFromRepository(ownerId, record, [validated.sourceId as string, validated.targetId as string]);
      const link = this.store.knowledge.createLink({
        principalId: ownerId,
        sourceId: validated.sourceId as string,
        targetId: validated.targetId as string,
        ...(validated.relation ? { relation: validated.relation as any } : {})
      });
      this.auditWorkspaceMutation(ownerId, 'knowledge.linked', record, { sourceId: link.sourceId, targetId: link.targetId, relation: link.relation });
      return { ok: true, message: 'Knowledge link created', data: link, truncated: false };
    }
    if (operation === 'knowledge_unlink') {
      const endpoints = typeof validated.linkId === 'string' ? this.store.knowledge.linkEndpoints(ownerId, validated.linkId) : undefined;
      this.requireKnowledgeFromRepository(ownerId, record, [
        ...(endpoints ? [endpoints.sourceId, endpoints.targetId] : []),
        ...(typeof validated.sourceId === 'string' ? [validated.sourceId] : []),
        ...(typeof validated.targetId === 'string' ? [validated.targetId] : [])
      ]);
      const unlinked = this.store.knowledge.deleteLink({
        principalId: ownerId,
        ...(typeof validated.linkId === 'string' ? { linkId: validated.linkId } : {}),
        ...(typeof validated.sourceId === 'string' ? { sourceId: validated.sourceId } : {}),
        ...(typeof validated.targetId === 'string' ? { targetId: validated.targetId } : {}),
        ...(validated.relation ? { relation: validated.relation as any } : {})
      });
      this.auditWorkspaceMutation(ownerId, 'knowledge.unlinked', record, { linkId: String(validated.linkId ?? ''), sourceId: String(validated.sourceId ?? ''), targetId: String(validated.targetId ?? '') });
      return { ok: true, message: 'Knowledge link removed', data: { unlinked }, truncated: false };
    }
    if (operation === 'knowledge_graph') {
      const graph = this.store.knowledge.getGraph({
        principalId: ownerId,
        ...(typeof validated.rootId === 'string' ? { rootId: validated.rootId } : {}),
        ...(typeof validated.depth === 'number' ? { depth: validated.depth } : {}),
        ...(typeof validated.maxNodes === 'number' ? { maxNodes: validated.maxNodes } : {}),
        ...(Array.isArray(validated.kinds) ? { kinds: validated.kinds as any } : {}),
        ...(typeof validated.projectId === 'string' ? { projectId: validated.projectId } : {}),
        repositoryKeys: [...this.workspaceRepositoryKeys(record)]
      });
      return {
        ok: true,
        message: `Graph returned with ${graph.nodes.length} nodes and ${graph.edges.length} edges`,
        data: graph,
        truncated: graph.truncated
      };
    }
    if (operation === 'hooks_activate') {
      const events = validated.events as string[];
      const results = [];
      for (const ev of events) {
        const act = this.store.activateHook({
          principalId: ownerId,
          workspaceId: record.id,
          ...(record.repositoryScope ? { repositoryId: record.repositoryScope.id } : {}),
          event: ev,
          manifestSha256: validated.manifestSha256 as string,
          ...(typeof validated.retentionSeconds === 'number' ? { retentionSeconds: validated.retentionSeconds } : {})
        });
        results.push(act);
      }
      this.auditWorkspaceMutation(ownerId, 'hook.activated', record, { events: Array.isArray(validated.events) ? (validated.events as string[]).join(',') : '', manifestSha256: String(validated.manifestSha256) });
      return { ok: true, message: 'Hooks activated', data: { activations: results }, truncated: false };
    }
    if (operation === 'hooks_list') {
      // Every hook is listed so callers can discover what to activate; `active` reports which ones
      // lifecycle events would run now. The internal lifecycle listing calls the worker directly.
      const result = withHookActivationState(
        await this.runWorker(record, 'hooks_list', validated, signal),
        this.store.getActiveHookActivations(ownerId, record.id, record.repositoryScope?.id)
      );
      await this.enforceActiveLimits(record);
      return record.repositoryScope ? withUnboundHookActivations(result, this.store.getActiveHookActivations(ownerId, record.id)) : result;
    }
    if (operation === 'hooks_deactivate') {
      const events = validated.events as string[] | undefined;
      if (events && events.length > 0) {
        for (const ev of events) {
          this.store.deactivateHook({ principalId: ownerId, workspaceId: record.id, ...(record.repositoryScope ? { repositoryId: record.repositoryScope.id } : {}), event: ev });
        }
      } else {
        this.store.deactivateHook({ principalId: ownerId, workspaceId: record.id, ...(record.repositoryScope ? { repositoryId: record.repositoryScope.id } : {}) });
      }
      this.auditWorkspaceMutation(ownerId, 'hook.deactivated', record, { ...(events ? { events: events.join(',') } : { all: true }) });
      return { ok: true, message: 'Hooks deactivated', data: { deactivated: true }, truncated: false };
    }
    if (operation === 'files_write_batch') {
      const idempotencyKey = repositoryIdempotencyKey(record, validated.idempotencyKey as string | undefined);
      if (idempotencyKey) {
        const cached = this.store.getBatchWriteIdempotency(ownerId, record.id, idempotencyKey);
        if (cached) {
          return parseCachedResponse(cached);
        }
      }
      const result = await this.runWorker(record, 'files_write_batch', validated, signal);
      await this.enforceActiveLimits(record);
      if (idempotencyKey && result.ok) {
        this.store.setBatchWriteIdempotency(ownerId, record.id, idempotencyKey, JSON.stringify(result));
      }
      return result;
    }
    if (operation === 'workspace_finalize') {
      if (validated.push !== false) assertRepositoryWritable(record, 'workspace_finalize with push');
      const branch = (validated.branch as string | undefined) ?? await this.currentBranch(record, signal);
      const targetRef = `refs/heads/${branch}`;
      const idempotencyKey = repositoryIdempotencyKey(record, validated.idempotencyKey as string | undefined);
      const requestFingerprint = idempotencyKey
        ? createHash('sha256').update(JSON.stringify(validated)).digest('hex')
        : undefined;

      if (idempotencyKey && requestFingerprint) {
        const claim = this.store.acquireGitOperation({
          ownerId,
          workspaceId: record.id,
          idempotencyKey,
          operation: 'finalize',
          requestFingerprint,
          targetRef,
          expectedRemoteOid: null,
          localCommitSha: null,
          createdAt: Date.now()
        });

        if (claim.action === 'FINGERPRINT_CONFLICT') {
          throw new HarnessError('CONFLICT', 'Idempotency key reused with different finalize parameters', 409, false);
        }
        if (claim.action === 'IN_FLIGHT') {
          throw new HarnessError('CONFLICT', 'Finalize operation with this idempotency key is already in progress', 409, true);
        }
        if (claim.action === 'REPLAY_SUCCEEDED' && claim.existing?.resultJson) {
          const parsed = parseCachedResponse(claim.existing.resultJson);
          return { ...parsed, data: { ...(typeof parsed.data === 'object' && parsed.data ? parsed.data : {}), alreadyFinalized: true } };
        }
        if (claim.action === 'RECONCILE_REQUIRED' && claim.existing) {
          const existingOp = claim.existing;
          if (existingOp.status === 'UNKNOWN_REMOTE_STATE' && existingOp.localCommitSha) {
            const repositoryUrl = await validateRepositoryUrl(record.repositoryUrl, this.config.allowedGitHosts);
            // The probe only reads, but it still runs under the credential policy: a refusal of the GitHub user
            // lane (a revoked authorization, a connection this runner cannot use, a failed owner lookup) stops
            // here, before any helper runs, instead of being reported as an unknown remote state. Only an App
            // mint failure that no other credential covered is passed over: a public remote can still be probed.
            const decision = await this.resolveRepositoryCredential(record.ownerId, repositoryUrl, 'write');
            const remoteOid = await this.probeRemoteRefOid(record, branch, decision.credential, signal);
            if (remoteOid && remoteOid === existingOp.localCommitSha) {
              const successResponse: RunnerResponse = {
                ok: true,
                message: `Workspace finalized and pushed to ${branch} (reconciled from remote state)`,
                data: {
                  commitSha: existingOp.localCommitSha,
                  branch,
                  pushed: true,
                  alreadyFinalized: true
                },
                truncated: false
              };
              this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'SUCCEEDED', JSON.stringify(successResponse), null, existingOp.localCommitSha);
              return successResponse;
            }
          }
          this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'PENDING');
        }
      }

      const runFinalize = async (): Promise<RunnerResponse> => {
        // Step 1: Preflight checks
        const preflight = validated.preflight as { checkDiff?: boolean; forbiddenPatterns?: string[] } | undefined;
        if (preflight?.checkDiff !== false) {
          const diffResult = await this.runWorker(record, 'git_diff', { readAll: true }, signal);
          const diffOutput = (diffResult.data && typeof diffResult.data === 'object' && 'output' in diffResult.data && typeof diffResult.data.output === 'string') ? diffResult.data.output : '';
          if (diffResult.truncated) {
            return {
              ok: false,
              message: 'Preflight check failed: diff output too large to verify cleanly',
              data: { step: 'preflight', error: 'diff output exceeds preflight capacity' },
              error: { code: 'LIMIT_EXCEEDED', message: 'diff exceeds verification limit', retryable: false },
              truncated: false
            };
          }
          if (diffOutput.includes('<<<<<<< ') || diffOutput.includes('=======\n') || diffOutput.includes('>>>>>>> ')) {
            return {
              ok: false,
              message: 'Preflight check failed: unresolved merge conflict markers detected',
              data: { step: 'preflight', errors: ['Merge conflict markers found in working tree'] },
              error: { code: 'CONFLICT', message: 'Merge conflict markers detected', retryable: false },
              truncated: false
            };
          }
          if (preflight?.forbiddenPatterns) {
            for (const pat of preflight.forbiddenPatterns) {
              if (pat && diffOutput.includes(pat)) {
                return {
                  ok: false,
                  message: `Preflight check failed: forbidden pattern "${pat}" detected`,
                  data: { step: 'preflight', errors: [`Forbidden pattern "${pat}" found in diff`] },
                  error: { code: 'INVALID_INPUT', message: `Forbidden pattern "${pat}" detected`, retryable: false },
                  truncated: false
                };
              }
            }
          }
        }

        // Step 2: Check current git status
        const currentStatus = await this.runWorker(record, 'git_status', {}, signal);
        const statusOutput = (currentStatus.data && typeof currentStatus.data === 'object' && 'output' in currentStatus.data && typeof currentStatus.data.output === 'string') ? currentStatus.data.output : '';
        const changedLines = statusOutput.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('##'));
        const branch = (validated.branch as string | undefined) ?? await this.currentBranch(record, signal);

        // If tree is already clean, check if we need to push or if already finalized
        if (changedLines.length === 0) {
          const logResult = await this.runWorker(record, 'git_log', { limit: 1 }, signal);
          const commitSha = (logResult.data && typeof logResult.data === 'object' && 'output' in logResult.data && typeof logResult.data.output === 'string') ? logResult.data.output.split('\t')?.[0] || '' : '';
          let pushed = false;
          let pushResult: RunnerResponse | undefined;
          if (validated.push !== false) {
            try {
              pushResult = await this.remotePush(record, {
                refspec: `HEAD:refs/heads/${branch}`,
                idempotencyKey: idempotencyKey ? `${idempotencyKey}:push` : undefined
              }, signal);
              pushed = Boolean(pushResult.ok);
            } catch (err: unknown) {
              const pushErrMsg = err instanceof Error ? err.message : 'push failed';
              const errorCode = err instanceof HarnessError ? err.code : 'UNAVAILABLE';
              const retryable = err instanceof HarnessError ? err.retryable : true;
              const operationDetail = err instanceof HarnessError ? err.operation : undefined;
              const repositoryDetail = err instanceof HarnessError ? err.repository : undefined;
              const requiredCapDetail = err instanceof HarnessError ? err.requiredCapability : undefined;
              if (idempotencyKey) {
                const isUnknown = errorCode === 'UNKNOWN_REMOTE_STATE';
                this.store.updateGitOperationStatus(
                  ownerId, record.id, idempotencyKey,
                  isUnknown ? 'UNKNOWN_REMOTE_STATE' : 'FAILED',
                  null,
                  JSON.stringify({ message: pushErrMsg, code: errorCode }),
                  commitSha
                );
              }
              return {
                ok: false,
                message: `Working tree clean but push failed: ${pushErrMsg}`,
                data: { step: 'push', commitSha, branch, pushed: false, pushError: pushErrMsg, resumeAction: 'Call git_push or workspace_finalize to retry push' },
                error: {
                  code: errorCode,
                  message: pushErrMsg,
                  retryable,
                  operation: operationDetail,
                  repository: repositoryDetail,
                  requiredCapability: requiredCapDetail
                },
                truncated: false
              };
            }
          }
          return {
            ok: true,
            message: `Workspace already clean and finalized at ${commitSha.slice(0, 7)}`,
            data: { commitSha, branch, pushed, alreadyFinalized: true, finalStatus: currentStatus.data },
            truncated: false
          };
        }

        // Step 3: Stage changes
        const stageResult = await this.runWorker(record, 'git_add', {
          all: validated.all !== false && (!validated.paths || (validated.paths as string[]).length === 0),
          paths: (validated.paths as string[]) ?? []
        }, signal);
        if (!stageResult.ok) {
          return {
            ok: false,
            message: 'Failed to stage changes',
            data: { step: 'stage', error: stageResult.message },
            error: { code: 'CONFLICT', message: stageResult.message, retryable: true },
            truncated: false
          };
        }

        // Step 4: Run pre_commit lifecycle hooks, resolve Git author & Commit
        await this.runLifecycleHooks(record, 'pre_commit', signal);

        const identity = this.resolveGitIdentity(ownerId, record);
        const authorName = (validated.authorName as string | undefined) || identity.name;
        const authorEmail = (validated.authorEmail as string | undefined) || identity.email;

        const commitMsg = validated.commitMessage as string;
        const commitResult = await this.runWorker(record, 'git_commit', {
          message: commitMsg,
          authorName,
          authorEmail,
          all: false
        }, signal);
        if (!commitResult.ok) {
          return {
            ok: false,
            message: `Commit failed: ${commitResult.message}`,
            data: { step: 'commit', error: commitResult.message },
            error: { code: 'CONFLICT', message: commitResult.message, retryable: true },
            truncated: false
          };
        }
        await this.runLifecycleHooks(record, 'post_commit', signal);

        const logResult = await this.runWorker(record, 'git_log', { limit: 1 }, signal);
        const commitSha = (logResult.data && typeof logResult.data === 'object' && 'output' in logResult.data && typeof logResult.data.output === 'string') ? logResult.data.output.split('\t')?.[0] || '' : '';
        if (idempotencyKey && commitSha) {
          this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'PENDING', null, null, commitSha);
        }

        // Step 5: Push if requested
        let pushResult: RunnerResponse | undefined;
        let pushed = false;
        if (validated.push !== false) {
          try {
            pushResult = await this.remotePush(record, {
              refspec: `HEAD:refs/heads/${branch}`,
              idempotencyKey: idempotencyKey ? `${idempotencyKey}:push` : undefined
            }, signal);
            pushed = Boolean(pushResult.ok);
          } catch (pushErr: unknown) {
            const pushErrMsg = pushErr instanceof Error ? pushErr.message : 'push failed';
            const errorCode = pushErr instanceof HarnessError ? pushErr.code : 'UNAVAILABLE';
            const retryable = pushErr instanceof HarnessError ? pushErr.retryable : true;
            const operationDetail = pushErr instanceof HarnessError ? pushErr.operation : undefined;
            const repositoryDetail = pushErr instanceof HarnessError ? pushErr.repository : undefined;
            const requiredCapDetail = pushErr instanceof HarnessError ? pushErr.requiredCapability : undefined;
            if (idempotencyKey) {
              const isUnknown = errorCode === 'UNKNOWN_REMOTE_STATE';
              this.store.updateGitOperationStatus(
                ownerId, record.id, idempotencyKey,
                isUnknown ? 'UNKNOWN_REMOTE_STATE' : 'FAILED',
                null,
                JSON.stringify({ message: pushErrMsg, code: errorCode }),
                commitSha
              );
            }
            return {
              ok: false,
              message: `Commit created (${commitSha.slice(0, 7)}) but push failed: ${pushErrMsg}`,
              data: {
                step: 'push',
                commitSha,
                branch,
                pushed: false,
                pushError: pushErrMsg,
                resumeAction: 'Call git_push or workspace_finalize to retry push'
              },
              error: {
                code: errorCode,
                message: pushErrMsg,
                retryable,
                operation: operationDetail,
                repository: repositoryDetail,
                requiredCapability: requiredCapDetail
              },
              truncated: false
            };
          }
        }

        const finalStatus = await this.runWorker(record, 'git_status', {}, signal);
        await this.enforceActiveLimits(record);

        return {
          ok: true,
          message: pushed ? `Workspace finalized and pushed to ${branch}` : `Workspace finalized (commit ${commitSha.slice(0, 7)})`,
          data: {
            commitSha,
            branch,
            pushed,
            pushResult: pushResult?.data,
            finalStatus: finalStatus.data
          },
          truncated: false
        };
      };

      let response: RunnerResponse;
      try {
        response = await runFinalize();
      } catch (err: unknown) {
        if (idempotencyKey) {
          // Any thrown error must settle the claim, or every later attempt with this key reports IN_FLIGHT.
          // An unexpected error may land after the push, so it is recorded as unknown remote state: the next
          // attempt probes the remote for the recorded commit before running again.
          const known = err instanceof HarnessError;
          const status: GitOperationStatus = known && err.code !== 'UNKNOWN_REMOTE_STATE' ? 'FAILED' : 'UNKNOWN_REMOTE_STATE';
          const message = err instanceof Error ? err.message : 'finalize failed';
          this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, status, null, JSON.stringify({ message, code: known ? err.code : 'INTERNAL_ERROR' }));
        }
        throw err;
      }

      if (idempotencyKey) {
        const commitSha = (response.data && typeof response.data === 'object' && 'commitSha' in response.data && typeof response.data.commitSha === 'string') ? response.data.commitSha : undefined;
        if (response.ok) {
          this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'SUCCEEDED', JSON.stringify(response), null, commitSha);
        } else {
          const isUnknown = response.error?.code === 'UNKNOWN_REMOTE_STATE';
          this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, isUnknown ? 'UNKNOWN_REMOTE_STATE' : 'FAILED', null, JSON.stringify(response.error ?? { message: response.message }), commitSha);
        }
      }
      return response;
    }
    if (operation === 'task_recipe') {
      return await this.handleTaskRecipe(record, validated, signal);
    }
    if (operation === 'exec_run' || operation === 'bash') {
      validated.maxOutputBytes = Math.min(validated.maxOutputBytes as number, this.config.maxOutputBytes);
      const executed = operation === 'bash'
        ? await this.handleExecRun(record, execRunInputFromBash(validated), signal, 'workspace')
        : await this.handleExecRun(record, validated, signal);
      await this.enforceActiveLimits(record);
      const deadline = internal.budgetMs === undefined ? undefined : receivedAt + internal.budgetMs;
      const result = await this.withExecDiagnosis(record, executed, { command: validated.command, cwd: validated.cwd }, signal, deadline);
      return operation === 'bash' ? { ...result, data: dataWithTarget(result.data, 'workspace') } : result;
    }
    if (operation === 'github_action' || operation === 'github_read') {
      const action = validated.action as string;
      if (operation === 'github_read' && requiredGitHubPermissions(action)?.write !== false) {
        throw new HarnessError('INVALID_INPUT', `github_read accepts read-only actions only; use github_action for ${action}`);
      }
      if (requiredGitHubPermissions(action)?.write !== false) assertRepositoryWritable(record, `github_action ${action}`);
      if (isGitHubPagedRead(action)) {
        const { result } = await this.readGitHubPage(workspaceBrokerTarget(record), githubReadCursorScope(record.id, record.repositoryUrl), validated, signal);
        await this.enforceActiveLimits(record);
        return result;
      }
      let fingerprint: string | undefined;
      if (validated.idempotencyKey) {
        fingerprint = createHash('sha256').update(JSON.stringify({ action, workspaceId: record.id, repo: record.repositoryUrl, validated })).digest('hex');
        const cached = this.store.getCommentIdempotency(ownerId, validated.idempotencyKey as string, fingerprint);
        if (cached?.mismatch) {
          throw new HarnessError('CONFLICT', 'idempotency key reused with different request payload', 409);
        }
        if (cached?.resultJson) {
          return parseCachedResponse(cached.resultJson);
        }
      }
      const args = githubActionArgs(action, validated);
      const requirement = requiredGitHubPermissions(action);
      if (!requirement) throw new HarnessError('INVALID_INPUT', `unsupported github_action: ${action}`);
      const { result, credentialSource } = await this.runBrokeredGitHubAction(workspaceBrokerTarget(record), action, args, signal);
      if (requirement.write) {
        const details: Record<string, string | number | boolean> = {
          repository: record.repositoryUrl,
          action,
          success: result.ok,
          credentialSource
        };
        if (typeof validated.prNumber === 'number') details.prNumber = validated.prNumber;
        if (typeof validated.issueNumber === 'number') details.issueNumber = validated.issueNumber;
        if (typeof validated.commentId === 'number') details.commentId = validated.commentId;
        if (typeof validated.draft === 'boolean') details.draft = validated.draft;
        if (typeof validated.event === 'string') details.reviewEvent = validated.event;
        if (typeof validated.method === 'string') details.mergeMethod = validated.method;
        if (typeof validated.threadId === 'string') details.threadId = validated.threadId;
        if (typeof validated.path === 'string' && action === 'pr_review_comment') details.path = validated.path;
        if (Array.isArray(validated.reviewers)) details.reviewerCount = validated.reviewers.length;
        if (Array.isArray(validated.teamReviewers)) details.teamReviewerCount = validated.teamReviewers.length;
        if (typeof validated.state === 'string') details.state = validated.state;
        if (typeof validated.idempotencyKey === 'string') details.idempotencyKey = validated.idempotencyKey;
        if (typeof validated.name === 'string' && action === 'label_create') details.labelName = validated.name;
        if (typeof validated.sha === 'string' && (action === 'commit_status_create' || action === 'check_run_create')) details.sha = validated.sha;
        if (typeof validated.checkRunId === 'number') details.checkRunId = validated.checkRunId;
        if (typeof validated.conclusion === 'string') details.conclusion = validated.conclusion;
        if (typeof validated.context === 'string') details.statusContext = validated.context;
        if (typeof validated.runId === 'number') details.runId = validated.runId;
        if (validated.workflow !== undefined) details.workflow = String(validated.workflow);
        if (typeof validated.ref === 'string' && action === 'workflow_dispatch') details.ref = validated.ref;
        if (result.ok && (action === 'pr_create' || action === 'issue_create')) {
          const match = String((result.data as Record<string, unknown>)?.output ?? '').match(/\/(?:pull|issues)\/(\d+)/);
          if (match && match[1]) {
            if (action === 'pr_create') details.createdPrNumber = Number(match[1]);
            if (action === 'issue_create') details.createdIssueNumber = Number(match[1]);
          }
        }
        if (!result.ok && result.error?.code) {
          details.errorCode = result.error.code;
        }
        this.auditWorkspaceOutcome(ownerId, `github_action.${action}`, record, details);
      }
      if (GITHUB_IDEMPOTENT_ACTIONS.has(action) && validated.idempotencyKey && result.ok) {
        this.store.setCommentIdempotency(ownerId, validated.idempotencyKey as string, JSON.stringify(result), fingerprint);
      }
      await this.enforceActiveLimits(record);
      return result;
    }
    if (operation === 'git_checkout') {
      const result = await this.runWorker(record, 'git_checkout', validated, signal);
      if (result.ok) {
        await this.runLifecycleHooks(record, 'post_checkout', signal).catch(() => undefined);
      }
      await this.enforceActiveLimits(record);
      return result;
    }
    if (operation === 'shell_open') {
      const shell = this.operations.openShell(record.id, record.containerName!, validated.cwd as string, validated.idempotencyKey as string, this.config.maxOutputBytes);
      return { ok: true, message: 'Shell opened', data: this.operations.view(shell), truncated: false };
    }
    if (operation === 'shell_io') {
      const shell = this.operations.shellIo(record.id, validated.shellId as string, validated.input as string | undefined);
      if ((validated.waitMs as number) > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, validated.waitMs as number));
      const page = this.operations.viewSince(shell, validated.cursor as string | undefined);
      return { ok: true, message: 'Shell output', ...page };
    }
    if (operation === 'shell_close') {
      const shell = await this.operations.closeShell(record.id, validated.shellId as string);
      return { ok: true, message: 'Shell closed', data: this.operations.view(shell), truncated: false };
    }
    if (operation === 'sessions_open') {
      const session = this.operations.openSession(
        record.id,
        record.containerName!,
        validated.name as string,
        validated.cwd as string,
        validated.idempotencyKey as string,
        this.config.maxOutputBytes
      );
      return { ok: true, message: 'Coding session opened', data: this.operations.view(session), truncated: false };
    }
    if (operation === 'sessions_io') {
      const session = this.operations.sessionIo(record.id, validated.sessionId as string, validated.input as string | undefined);
      if ((validated.waitMs as number) > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, validated.waitMs as number));
      const page = this.operations.viewSince(session, validated.cursor as string | undefined);
      return { ok: true, message: 'Coding session output', ...page };
    }
    if (operation === 'sessions_close') {
      const session = await this.operations.closeSession(record.id, validated.sessionId as string);
      return { ok: true, message: 'Coding session closed', data: this.operations.view(session), truncated: false };
    }
    if (operation === 'sessions_list') {
      const sessions = this.operations.listSessions(record.id);
      const offset = Number(validated.cursor ?? 0);
      const limit = validated.limit as number;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new HarnessError('INVALID_INPUT', 'invalid session cursor');
      const page = sessions.slice(offset, offset + limit);
      const next = offset + page.length < sessions.length ? String(offset + page.length) : undefined;
      return { ok: true, message: 'Coding sessions listed', data: { sessions: page.map((session) => this.operations.summary(session)) }, truncated: false, ...(next ? { cursor: next } : {}) };
    }
    if (operation === 'tasks_run') {
      const taskTimeout = (validated.timeoutMs as number) || 60_000;
      const mapKey = `task:${record.id}:${validated.idempotencyKey as string}`;
      const isNew = !this.operations.hasTaskKey(mapKey, ownerId, record.id);
      if (isNew) {
        this.store.setMutationLock(record.id, Date.now() + taskTimeout + 10_000, record.generation);
      }
      try {
        const task = this.operations.runTask(
          record.id,
          record.containerName!,
          validated.cwd as string,
          validated.command as string,
          validated.idempotencyKey as string,
          taskTimeout,
          this.config.maxOutputBytes,
          (validated.dependsOn as string[]) ?? [],
          ownerId,
          record.workspacePath,
          validated.name as string | undefined
        );
        return { ok: true, message: task.created ? 'Task started' : 'Idempotent task result', data: this.operations.view(task), truncated: false };
      } catch (error) {
        if (isNew) {
          this.store.clearMutationLock(record.id, record.generation);
        }
        throw error;
      }
    }
    if (operation === 'tasks_list') {
      const tasks = this.operations.listTasks(record.id, ownerId);
      const offset = Number(validated.cursor ?? 0);
      const limit = validated.limit as number;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new HarnessError('INVALID_INPUT', 'invalid task cursor');
      const page = tasks.slice(offset, offset + limit);
      const next = offset + page.length < tasks.length ? String(offset + page.length) : undefined;
      return { ok: true, message: 'Tasks listed', data: { tasks: page.map((task) => this.operations.summary(task)) }, truncated: false, ...(next ? { cursor: next } : {}) };
    }
    if (operation === 'tasks_status') {
      const page = this.operations.viewSince(this.operations.task(record.id, validated.taskId as string, ownerId), validated.cursor as string | undefined);
      return { ok: true, message: 'Task status', ...page };
    }
    if (operation === 'tasks_cancel') return { ok: true, message: 'Task cancelled', data: this.operations.view(await this.operations.cancelTask(record.id, validated.taskId as string, ownerId)), truncated: false };
    if (operation === 'tasks_graph') return { ok: true, message: 'Task dependency graph', data: this.operations.taskGraph(record.id, ownerId), truncated: false };
    if (operation === 'git_fetch') {
      const transfer = await this.remoteFetch(
        record,
        validated.refspec as string | undefined,
        signal,
        fetchHistorySpec(validated.depth as number | undefined, validated.unshallow as boolean | undefined, validated.shallowSince as string | undefined)
      );
      await this.enforceActiveLimits(record);
      return { ok: true, message: 'Git fetch complete', data: { output: transfer.imported.stdout || transfer.imported.stderr }, truncated: transfer.fetched.truncated || transfer.imported.truncated };
    }
    if (operation === 'git_pull') {
      const branch = (validated.branch as string | undefined) ?? await this.currentBranch(record, signal);
      if (!branch) throw new HarnessError('CONFLICT', 'git_pull requires branch when HEAD is detached', 409, false);
      await this.remoteFetch(record, `refs/heads/${branch}`, signal);
      const result = validated.strategy === 'rebase'
        ? await this.runWorker(record, 'git_rebase', this.withGitIdentity(ownerId, record, { workspaceId: record.id, action: 'start', upstream: 'FETCH_HEAD' }), signal)
        : await this.runWorker(record, 'git_merge', this.withGitIdentity(ownerId, record, {
            workspaceId: record.id,
            ref: 'FETCH_HEAD',
            fastForward: validated.strategy === 'ff-only' ? 'only' : 'allow'
          }), signal);
      await this.enforceActiveLimits(record);
      return result.ok ? { ...result, message: 'Git pull complete' } : result;
    }
    if (operation === 'git_push') {
      const result = await this.remotePush(record, validated, signal, internal.pushVerifier);
      await this.enforceActiveLimits(record);
      return result;
    }
    if (operation === 'git_commit') {
      const expectedHeadOid = validated.expectedHeadOid as string | undefined;
      const idempotencyKey = repositoryIdempotencyKey(record, validated.idempotencyKey as string | undefined);
      let requestFingerprint: string | undefined;
      if (idempotencyKey) {
        requestFingerprint = createHash('sha256')
          .update(JSON.stringify({
            message: validated.message,
            authorName: validated.authorName ?? null,
            authorEmail: validated.authorEmail ?? null,
            all: Boolean(validated.all),
            expectedHeadOid: expectedHeadOid ?? null
          }))
          .digest('hex');

        const existing = this.store.getGitOperation(ownerId, record.id, idempotencyKey);
        if (existing) {
          if (existing.requestFingerprint !== requestFingerprint) {
            throw new HarnessError('CONFLICT', 'Idempotency key reused with different commit parameters', 409, false);
          }
          if (existing.status === 'SUCCEEDED' && existing.resultJson) {
            const parsed = parseCachedResponse(existing.resultJson);
            return { ...parsed, data: { ...(typeof parsed.data === 'object' && parsed.data ? parsed.data : {}), alreadyFinalized: true } };
          }
          if (existing.status === 'PENDING') {
            throw new HarnessError('CONFLICT', 'Git commit operation with this idempotency key is already in progress', 409, true);
          }
        }
      }

      const currentHeadOid = await this.currentHead(record, signal);
      if (expectedHeadOid) {
        if (currentHeadOid !== expectedHeadOid) {
          throw new HarnessError('STALE_HEAD', `workspace HEAD is ${currentHeadOid}, expected ${expectedHeadOid}`, 409, false, {
            currentHeadOid,
            expectedHeadOid
          });
        }
      }

      if (idempotencyKey && requestFingerprint) {
        const claim = this.store.acquireGitOperation({
          ownerId,
          workspaceId: record.id,
          idempotencyKey,
          operation: 'commit',
          requestFingerprint,
          targetRef: null,
          expectedRemoteOid: null,
          localCommitSha: currentHeadOid,
          createdAt: Date.now()
        });
        if (claim.action === 'FINGERPRINT_CONFLICT') {
          throw new HarnessError('CONFLICT', 'Idempotency key reused with different commit parameters', 409, false);
        }
        if (claim.action === 'IN_FLIGHT') {
          throw new HarnessError('CONFLICT', 'Git commit operation with this idempotency key is already in progress', 409, true);
        }
        if (claim.action === 'REPLAY_SUCCEEDED' && claim.existing?.resultJson) {
          const parsed = parseCachedResponse(claim.existing.resultJson);
          return { ...parsed, data: { ...(typeof parsed.data === 'object' && parsed.data ? parsed.data : {}), alreadyFinalized: true } };
        }
      }
      let result: RunnerResponse;
      try {
        await this.runLifecycleHooks(record, 'pre_commit', signal);
        result = await this.runWorker(record, 'git_commit', this.withGitIdentity(ownerId, record, validated), signal);
        if (result.ok) {
          await this.runLifecycleHooks(record, 'post_commit', signal);
        }
      } catch (err: unknown) {
        if (idempotencyKey) {
          // Any thrown error must settle the claim, or every later attempt with this key reports IN_FLIGHT.
          const message = err instanceof Error ? err.message : 'commit failed';
          const code = err instanceof HarnessError ? err.code : 'INTERNAL_ERROR';
          this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'FAILED', null, JSON.stringify({ message, code }), currentHeadOid);
        }
        throw err;
      }
      await this.enforceActiveLimits(record);
      if (idempotencyKey && result.ok) {
        const commitSha = result.data && typeof result.data === 'object' && 'commitSha' in result.data && typeof result.data.commitSha === 'string' ? result.data.commitSha : undefined;
        this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'SUCCEEDED', JSON.stringify(result), null, commitSha);
      } else if (idempotencyKey && !result.ok) {
        this.store.updateGitOperationStatus(ownerId, record.id, idempotencyKey, 'FAILED', null, JSON.stringify(result.error ?? { message: result.message }), currentHeadOid);
      }
      return result;
    }
    if (operation === 'git_merge' || operation === 'git_rebase') {
      const result = await this.runWorker(record, operation, this.withGitIdentity(ownerId, record, validated), signal);
      await this.enforceActiveLimits(record);
      return result;
    }
    if (prepareSearchInput(operation, validated)) {
      return await this.searchAllRepositories(record, operation as SearchOperation, validated, signal);
    }
    if (!auditedFileMutations.has(operation)) {
      const result = await this.runWorker(record, operation, validated, signal);
      await this.enforceActiveLimits(record);
      return result;
    }
    this.auditWorkspaceMutation(ownerId, 'workspace.file_mutation.requested', record, { operation });
    try {
      const result = await this.runWorker(record, operation, validated, signal);
      await this.enforceActiveLimits(record);
      this.auditWorkspaceOutcome(
        ownerId,
        result.ok ? 'workspace.file_mutation.succeeded' : 'workspace.file_mutation.failed',
        record,
        { operation }
      );
      return result;
    } catch (error) {
      this.auditWorkspaceOutcome(ownerId, 'workspace.file_mutation.failed', record, { operation });
      throw error;
    }
  };

  if (isMutationOperation(operation, validated)) {
    const opTimeout = typeof validated.timeoutMs === 'number' ? validated.timeoutMs : undefined;
    return withRepositoryProvenance(record, operation, await this.withMutationLease(record, dispatchAction, opTimeout));
  }
  return withRepositoryProvenance(record, operation, await dispatchAction());
}

  /**
   * Resolve a Git credential for one workspace operation, in this order:
   * 1. a GitHub App installation token from the principal's own binding;
   * 2. the principal's GitHub user token, when its authorization is `connected` and the repository's
   *    owner has an installation the user can reach. Once chosen it is final: a refusal is never
   *    retried with an App token or a fallback secret. A connected user whose owner is unreachable
   *    gets no credential at all, so a public repository still clones anonymously;
   * 3. the legacy fallback (the principal's own `GH_TOKEN`/`GITHUB_TOKEN` secret), only while the
   *    principal has no user authorization or disconnected it. A `revoked` authorization never
   *    reaches this step: it throws `GITHUB_USER_AUTHORIZATION_REQUIRED`.
   */
  private async repositoryToken(ownerId: string, repositoryUrl: URL, permission: 'read' | 'write'): Promise<RepositoryCredential | undefined> {
    const decision = await this.resolveRepositoryCredential(ownerId, repositoryUrl, permission);
    if (decision.credential) return decision.credential;
    if (decision.mintError !== undefined) throw decision.mintError;
    return undefined;
  }

  /**
   * The credential decision behind `repositoryToken`, kept apart so a caller can tell the user lane's verdict
   * from the App's. It throws only for the persisted user policy (a revoked authorization, a connection this
   * runner cannot use, a failed owner lookup): those are policy and lifecycle answers, never to be passed over.
   * They are given before any decision that carries no installation credential, so no App configuration, grant,
   * mint or reconcile outcome can route around them. A failure of the App path itself (its mint, or the
   * reconcile that precedes a write mint) is returned as `mintError` for the caller to raise or pass over; it
   * never falls through to the fallback secret. `ownerUnreachable` is the user lane's terminal "nothing applies".
   */
  private async resolveRepositoryCredential(ownerId: string, repositoryUrl: URL, permission: 'read' | 'write'): Promise<RepositoryCredentialDecision> {
    // The fallback decides from the status as it is when it is asked, not as it was when resolution began: a
    // Disconnect or a reconnect can land during the awaits below, and only the current status says whether the
    // legacy lane is open.
    const fallback = (appMintError?: unknown): RepositoryCredential | undefined => {
      const resolved = resolveGitHubFallbackCredential({
        config: this.config,
        principalId: ownerId,
        metadata: this.metadata,
        userAuthorization: this.userAuthorizationStatus(ownerId, repositoryUrl)
      });
      return resolved ? { ...resolved, ...(appMintError === undefined ? {} : { appMintError }) } : undefined;
    };
    const found = (credential: RepositoryCredential | undefined): RepositoryCredentialDecision => credential ? { credential } : {};
    if (!isMultiPrincipal(this.config.authMode)) {
      let appToken: string | undefined;
      try {
        appToken = await mintRepositoryToken(this.config, repositoryUrl);
      } catch (error) {
        return { mintError: error };
      }
      return found(appToken ? { token: appToken, source: 'github-app' } : fallback());
    }

    let mintError: unknown;
    if (this.githubInstallations && this.config.githubApp) {
      let token: string | undefined;
      try {
        token = await mintPrincipalRepositoryToken({
          config: this.config, principalId: ownerId, repositoryUrl,
          installations: this.githubInstallations, requiredPermission: permission
        });
      } catch (error) {
        mintError = error;
      }
      if (token) return { credential: { token, source: 'github-app' } };

      if (permission === 'write' && this.githubBinding) {
        try {
          const refreshed = await this.refreshRepositoryToken(ownerId, repositoryUrl, 'write');
          if (refreshed) return { credential: { token: refreshed, source: 'github-app' } };
        } catch (error) {
          // The App path failed on its own: that ends the resolution rather than falling through to the
          // fallback secret, but never past the persisted user policy, which refuses first.
          this.assertUserPolicyOpen(ownerId, repositoryUrl);
          return { mintError: error };
        }
      }
    }

    // No installation credential applies: no App is configured, nothing is granted, or the mint failed. The
    // persisted user policy decides what stands in, so it is consulted whatever the App configuration is.
    const lane = await this.userLane(ownerId, repositoryUrl);
    if (lane.lane === 'user') {
      return { credential: { token: lane.credential.token, source: 'github-user', userGeneration: lane.credential.generation } };
    }
    // Connected, but no installation of this owner is reachable by the user: nothing applies, and the
    // legacy lane is closed to a connected principal.
    if (lane.lane === 'owner-not-visible') return { ownerUnreachable: true, ...(mintError === undefined ? {} : { mintError }) };

    const fallbackCredential = fallback(mintError);
    if (fallbackCredential) return { credential: fallbackCredential };
    return mintError === undefined ? {} : { mintError };
  }

  /** The login of a repository's owner as the URL spells it. */
  private repositoryOwner(repositoryUrl: URL): string {
    return repositoryUrl.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
  }

  /**
   * The stored (non-secret) GitHub user authorization of a principal for one repository, read straight from
   * the database. The credential policy rests on it, not on the lifecycle service, so it holds whether or not
   * OAuth and the keyring are configured on this runner. It exists only for a GitHub repository in a
   * multi-principal deployment: the token and its status are about GitHub, and single-owner mode has no
   * principals to authorize.
   */
  private userAuthorizationRecord(ownerId: string, repositoryUrl: URL): GitHubUserAuthorizationRecord | undefined {
    if (!isMultiPrincipal(this.config.authMode) || repositoryUrl.hostname.toLowerCase() !== 'github.com') return undefined;
    return readGitHubUserAuthorization(this.store.database, ownerId);
  }

  /** The stored status of the principal's GitHub user authorization, which decides whether the legacy fallback lane is open. */
  private userAuthorizationStatus(ownerId: string, repositoryUrl: URL): GitHubUserAuthorizationStatus | undefined {
    return this.userAuthorizationRecord(ownerId, repositoryUrl)?.status;
  }

  /**
   * The persisted user policy for one repository, read when it is asked. It throws for a revoked authorization
   * (`GITHUB_USER_AUTHORIZATION_REQUIRED`) and for a connected one this runner cannot use (`UNAVAILABLE`):
   * neither lets any other credential stand in. It returns the lifecycle service for a connected
   * authorization, and `undefined` when the legacy lane is open: no authorization, or one the person
   * disconnected.
   */
  private userPolicy(ownerId: string, repositoryUrl: URL): GitHubUserAuthorizationService | undefined {
    const record = this.userAuthorizationRecord(ownerId, repositoryUrl);
    if (record === undefined || record.status === 'disconnected') return undefined;
    if (record.status === 'revoked') throw githubUserAuthorizationRequired(record.reasonCode);
    const service = this.githubBinding?.userAuthorizations;
    if (!service) throw githubUserAuthorizationUnavailable();
    return service;
  }

  /** Throws when the persisted user policy refuses every credential, and returns when some lane may still apply. */
  private assertUserPolicyOpen(ownerId: string, repositoryUrl: URL): void {
    this.userPolicy(ownerId, repositoryUrl);
  }

  /**
   * The user token lane for one repository, decided by the persisted policy (see `userPolicy`): `legacy`
   * means the fallback lane is open, and `user` or `owner-not-visible` come from the lifecycle for a
   * connected principal.
   */
  private async userLane(ownerId: string, repositoryUrl: URL): Promise<GitHubUserLane> {
    const service = this.userPolicy(ownerId, repositoryUrl);
    return service ? await service.credentialFor(ownerId, this.repositoryOwner(repositoryUrl)) : { lane: 'legacy' };
  }

  /**
   * GitHub rejected (401) the user token of `credential`. The user lane answers with its own current
   * token, refreshing first when that is what the rejection means, or throws
   * `GITHUB_USER_AUTHORIZATION_REQUIRED` when GitHub refuses the refresh. A rejection of an older
   * generation revokes nothing.
   */
  private async recoverUserCredential(ownerId: string, credential: RepositoryCredential): Promise<RepositoryCredential> {
    const service = this.githubBinding?.userAuthorizations;
    if (!service || credential.userGeneration === undefined) {
      throw new HarnessError('INTERNAL_ERROR', 'The GitHub user credential lost its authorization context', 500, false);
    }
    const recovered = await service.recoverRejected(ownerId, credential.userGeneration);
    return { token: recovered.token, source: 'github-user', userGeneration: recovered.generation };
  }

  /**
   * Runs one authenticated Git transfer. With the user token, a 401 recovers the token once and runs
   * the transfer once more, and a SAML refusal becomes the per-organization error that names SSO and
   * revokes nothing. Every other failure is final: no other credential is tried.
   */
  private async runWithCredential<T>(
    ownerId: string,
    repositoryUrl: URL,
    credential: RepositoryCredential | undefined,
    attempt: (token: string | undefined, usedTokens: readonly string[]) => Promise<T>
  ): Promise<T> {
    if (credential?.source !== 'github-user') return await attempt(credential?.token, []);
    const owner = this.repositoryOwner(repositoryUrl);
    const refusal = (error: unknown): unknown => error instanceof HarnessError && isGitHubSamlRefusal(error.message) ? githubSamlRefusal(owner) : error;
    try {
      return await attempt(credential.token, []);
    } catch (error) {
      if (!(error instanceof HarnessError && isGitHubCredentialRejection(error.message))) throw refusal(error);
      const recovered = await this.recoverUserCredential(ownerId, credential);
      try {
        // The refused token is passed along so the retry's output is cleaned of it too.
        return await attempt(recovered.token, [credential.token]);
      } catch (retryError) {
        throw refusal(retryError);
      }
    }
  }

  private auditWorkspaceMutation(
    ownerId: string,
    action: string,
    record: WorkspaceRecord,
    details: Record<string, string | number | boolean>
  ): void {
    if (!this.metadata) return;
    try {
      this.metadata.recordAudit(
        ownerId,
        action,
        'workspace',
        record.id,
        record.generation,
        withRepositoryAudit(record, details)
      );
    } catch { /* mutation audit persistence is best-effort */ }
  }

  private auditWorkspaceOutcome(
    ownerId: string,
    action: string,
    record: WorkspaceRecord,
    details: Record<string, string | number | boolean>
  ): void {
    try {
      this.metadata?.recordAudit(ownerId, action, 'workspace', record.id, record.generation, withRepositoryAudit(record, details));
    } catch { /* outcome audit persistence is best-effort */ }
  }

  async readArtifactSource(
    principal: PrincipalSelector,
    input: { workspaceId: string; path: string; repositoryId?: string | undefined }
  ): Promise<{ ownerId: string; content: Buffer; repository?: WorkspaceRepositoryScope | undefined }> {
    const ownerId = this.store.resolvePrincipal(principal);
    const record = this.requireWorkspace(ownerId, input.workspaceId);
    // A selected checkout is the read root, with the same confinement the file tools get from the worker.
    const view = this.resolveRepositoryView(record, { repositoryId: input.repositoryId }, 'optional', 'artifacts_snapshot').scoped;
    const repositoryRoot = await this.verifiedCheckoutPath(view);
    const content = await this.readCheckoutFile(view, repositoryRoot, input.path, this.config.maxArtifactBytes);
    return { ownerId, content, ...(view.repositoryScope ? { repository: view.repositoryScope } : {}) };
  }

  /**
   * Reads one checkout file on the host. A file the runner may not open (the workspace tools write
   * owner-only files as the executor user) is read as that user by the no-network helper instead, under
   * the same link, file-type, size and confinement checks. A file neither can read is FORBIDDEN.
   */
  private async readCheckoutFile(view: WorkspaceRecord, checkoutPath: string, path: string, maxBytes: number): Promise<Buffer> {
    try {
      return await readVerifiedWorkspaceFile(checkoutPath, path, maxBytes);
    } catch (error) {
      if (!isRunnerPermissionDenied(error)) throw error;
    }
    const relativePath = relative(checkoutPath, resolve(checkoutPath, path));
    const [read] = await this.executorFiles().read({ workspaceId: view.id, workspacePath: view.workspacePath, checkoutPath, paths: [relativePath], maxBytes });
    if (read?.status === 'ok' && read.content) return read.content;
    throw executorFileReadError(read && read.status !== 'ok' ? read.status : 'missing');
  }

  private executorFiles(): ExecutorFileReader {
    this.executorFilesReader ??= new ExecutorFileReader({ image: this.config.executorImage, instanceId: this.instanceId });
    return this.executorFilesReader;
  }

  async snapshotArtifact(
    principal: PrincipalSelector | string,
    input: {
      workspaceId?: string | undefined;
      repositoryId?: string | undefined;
      path: string;
      logicalName: string;
      retentionSeconds?: number | undefined;
      projectId?: string | undefined;
      environmentId?: string | undefined;
    }
  ): Promise<ArtifactMetadata> {
    const ownerId = this.store.resolvePrincipal(typeof principal === 'string' ? { kind: 'owner', ownerId: principal } : principal);
    const record = this.requireWorkspace(ownerId, input.workspaceId);
    const provenance = {
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.environmentId ? { environmentId: input.environmentId } : {})
    };
    if (provenance.projectId || provenance.environmentId) {
      if (!this.metadata?.validateArtifactProvenance(ownerId, provenance)) {
        throw new HarnessError('NOT_FOUND', 'artifact provenance is unavailable', 404, false);
      }
    }
    const source = await this.readArtifactSource(typeof principal === 'string' ? { kind: 'owner', ownerId: principal } : principal, {
      workspaceId: record.id, path: input.path, repositoryId: input.repositoryId
    });
    const artifacts = this.requireArtifacts();
    return artifacts.create(ownerId, {
      logicalName: input.logicalName,
      content: source.content,
      workspaceId: record.id,
      // The checkout the file came from is provenance, so a later restore can name the same repository.
      ...(source.repository ? { repositoryId: source.repository.id, repositoryAlias: source.repository.alias } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.environmentId ? { environmentId: input.environmentId } : {}),
      ...(input.retentionSeconds ? { retentionMs: input.retentionSeconds * 1_000 } : {})
    }, (database, _owner, artifact) => {
      if (provenance.projectId || provenance.environmentId) {
        if (!this.metadata?.validateArtifactProvenance(ownerId, provenance)) {
          throw new HarnessError('NOT_FOUND', 'artifact provenance is unavailable', 404, false);
        }
      }
      this.metadata?.recordAuditInTransaction(
        database, ownerId, 'artifact.created', 'artifact', artifact.artifactId,
        artifact.generation, { sizeBytes: artifact.sizeBytes, ...(artifact.repositoryId ? { repositoryId: artifact.repositoryId } : {}) }
      );
    });
  }

  async restoreArtifact(
    principal: PrincipalSelector | string,
    input: {
      artifactId: string;
      workspaceId?: string | undefined;
      repositoryId?: string | undefined;
      path: string;
      overwrite?: boolean | undefined;
      expectedSha256?: string | undefined;
    },
    signal?: AbortSignal
  ): Promise<{ artifactId: string; workspaceId: string; path: string; sizeBytes: number; sha256: string; repositoryId?: string; alias?: string }> {
    const ownerId = this.store.resolvePrincipal(typeof principal === 'string' ? { kind: 'owner', ownerId: principal } : principal);
    const workspaceRecord = this.requireWorkspace(ownerId, input.workspaceId, true, false);
    // Without a selector the path is relative to the workspace root, as for every other file tool; the
    // artifact's recorded repository is never applied implicitly, since it may belong to another workspace.
    const record = this.resolveRepositoryView(workspaceRecord, { repositoryId: input.repositoryId }, 'optional', 'artifacts_restore').scoped;
    const artifacts = this.requireArtifacts();
    let artifactMeta: ArtifactMetadata;
    let content: Buffer;
    try {
      const payload = artifacts.readPayload(ownerId, input.artifactId);
      artifactMeta = payload.metadata;
      content = payload.content;
    } catch (error) {
      if (error instanceof ArtifactStoreError) {
        const status = error.code === 'NOT_FOUND' ? 404 : (error.code === 'CONFLICT' ? 409 : 400);
        throw new HarnessError(error.code, error.message, status, false);
      }
      throw error;
    }
    if (input.expectedSha256 && artifactMeta.sha256 !== input.expectedSha256) {
      throw new HarnessError('CONFLICT', 'artifact hash mismatch', 409, false);
    }
    const workerRes = await this.runWorker(record, 'artifacts_restore', {
      path: input.path,
      contentBase64: content.toString('base64'),
      overwrite: input.overwrite ?? false,
      expectedSha256: input.expectedSha256
    }, signal);
    if (!workerRes.ok) {
      const code = workerRes.error?.code ?? 'INTERNAL_ERROR';
      const msg = workerRes.error?.message ?? workerRes.message ?? 'failed to restore artifact';
      const status = code === 'CONFLICT' ? 409 : (code === 'INVALID_INPUT' ? 400 : (code === 'NOT_FOUND' ? 404 : (code === 'LIMIT_EXCEEDED' ? 429 : 500)));
      const errCode = (code === 'CONFLICT' || code === 'INVALID_INPUT' || code === 'NOT_FOUND' || code === 'LIMIT_EXCEEDED') ? code : 'INTERNAL_ERROR';
      throw new HarnessError(errCode, msg, status, false);
    }
    await this.enforceActiveLimits(record);
    this.metadata?.recordAudit(
      ownerId,
      'artifact.restored',
      'artifact',
      artifactMeta.artifactId,
      artifactMeta.generation,
      {
        sourceWorkspaceId: artifactMeta.workspaceId ?? '',
        destinationWorkspaceId: record.id,
        ...(record.repositoryScope ? { destinationRepositoryId: record.repositoryScope.id } : {}),
        destinationPath: input.path,
        sha256: artifactMeta.sha256,
        sizeBytes: artifactMeta.sizeBytes
      }
    );
    return {
      artifactId: artifactMeta.artifactId,
      workspaceId: record.id,
      path: input.path,
      sizeBytes: artifactMeta.sizeBytes,
      sha256: artifactMeta.sha256,
      ...(record.repositoryScope ? { repositoryId: record.repositoryScope.id, alias: record.repositoryScope.alias } : {})
    };
  }

  async executeInternal(
    principal: PrincipalSelector,
    operation: InternalRunnerOperation,
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    const parsed = InternalRunnerRequestSchema.parse({ version: 2, principal, operation, input });
    const ownerId = this.store.resolvePrincipal(parsed.principal);
    if (parsed.operation === 'toolkits_list') {
      const presets = this.toolkitService.listCatalogPresets();
      return {
        ok: true,
        message: 'Catalog toolkits list',
        data: {
          toolkits: presets,
          licensedKits: this.toolkitService.listLicensedKitCatalog(ownerId)
        },
        truncated: false
      };
    }
    if (parsed.operation === 'toolkits_preview') {
      const fingerprint = this.toolkitService.computeRequestFingerprint(parsed.input.toolkits);
      return {
        ok: true,
        message: 'Toolkits preview',
        data: {
          requestFingerprint: fingerprint,
          toolkitsCount: parsed.input.toolkits.length
        },
        truncated: false
      };
    }
    if (parsed.operation === 'settings_get' || parsed.operation === 'settings_update') {
      if (parsed.operation === 'settings_update' && parsed.input.workspaceLifecycle !== undefined) {
        // Applied first: a lifecycle conflict or validation error then leaves the network default untouched.
        this.updateWorkspaceLifecycle(ownerId, parsed.input.workspaceLifecycle);
      }
      if (parsed.operation === 'settings_update' && parsed.input.defaultNetworkProfile !== undefined) {
        const previous = this.store.getWorkspaceDefaultNetworkProfile();
        this.store.setWorkspaceDefaultNetworkProfile(parsed.input.defaultNetworkProfile, Date.now());
        // An instance-wide security posture change is operator-visible state: record
        // the transition, never a credential or probe value.
        this.metadata?.recordAudit(
          ownerId,
          'settings.default_network_profile.changed',
          'instance',
          'instance_settings',
          1,
          {
            previous: previous ?? 'runner-default',
            next: parsed.input.defaultNetworkProfile ?? 'runner-default'
          }
        );
      }
      const stored = this.store.getWorkspaceDefaultNetworkProfile();
      return {
        ok: true,
        message: 'Instance workspace settings',
        data: {
          defaultNetworkProfile: {
            value: stored ?? this.config.networkProfile,
            source: stored === undefined ? 'environment' : 'setting'
          },
          workspaceLifecycle: this.workspaceLifecycleView(ownerId)
        },
        truncated: false
      };
    }
    if (parsed.operation === 'settings_network_check') {
      const readiness = await this.networkProfileManager.checkAttestation().catch(() => ({ ok: false, reason: 'attestation probe failed' }));
      return {
        ok: true,
        message: 'Dependency egress readiness',
        data: { ready: readiness.ok, reason: readiness.reason ?? null },
        truncated: false
      };
    }
    if (parsed.operation === 'terminal_list') {
      if (parsed.input.workspaceId !== undefined) this.requireWorkspace(ownerId, parsed.input.workspaceId);
      return { ok: true, message: 'Terminals', data: { terminals: this.operations.listTerminals(ownerId, parsed.input.workspaceId) }, truncated: false };
    }
    if (parsed.operation === 'terminal_open') {
      // Mirrors the shell_open path of execute(): an active, owned workspace with a live executor.
      const record = this.touch(this.requireWorkspace(ownerId, parsed.input.workspaceId, true, false));
      await this.enforceActiveLimits(record);
      if (!record.containerName) throw new HarnessError('UNAVAILABLE', 'workspace executor is unavailable', 503, true);
      const terminal = await this.operations.openTerminal({
        ownerId,
        workspaceId: record.id,
        container: record.containerName,
        cwd: parsed.input.cwd,
        cols: parsed.input.cols,
        rows: parsed.input.rows
      });
      this.auditWorkspaceMutation(ownerId, 'terminal.opened', record, {
        terminalId: terminal.terminalId,
        workspaceId: record.id,
        cwd: terminal.cwd,
        cols: terminal.cols,
        rows: terminal.rows
      });
      return { ok: true, message: 'Terminal opened', data: terminal, truncated: false };
    }
    if (parsed.operation === 'terminal_read') {
      const record = this.requireWorkspace(ownerId, parsed.input.workspaceId);
      const page = await this.operations.readTerminal(ownerId, record.id, parsed.input.terminalId, parsed.input.cursor, parsed.input.waitMs, signal);
      return { ok: true, message: 'Terminal output', data: page, truncated: false };
    }
    if (parsed.operation === 'terminal_input') {
      const record = this.requireWorkspace(ownerId, parsed.input.workspaceId);
      const bytes = Buffer.from(parsed.input.data, 'base64');
      if (bytes.length > TERMINAL_MAX_INPUT_BYTES) throw new HarnessError('INVALID_INPUT', 'terminal input is too large', 400, false);
      const terminal = this.operations.writeTerminal(ownerId, record.id, parsed.input.terminalId, bytes);
      return { ok: true, message: 'Terminal input accepted', data: terminal, truncated: false };
    }
    if (parsed.operation === 'terminal_resize') {
      const record = this.requireWorkspace(ownerId, parsed.input.workspaceId);
      const terminal = await this.operations.resizeTerminal(ownerId, record.id, parsed.input.terminalId, parsed.input.cols, parsed.input.rows);
      return { ok: true, message: 'Terminal resized', data: terminal, truncated: false };
    }
    if (parsed.operation === 'terminal_close') {
      const record = this.requireWorkspace(ownerId, parsed.input.workspaceId);
      const terminal = await this.operations.closeTerminal(ownerId, record.id, parsed.input.terminalId);
      return { ok: true, message: 'Terminal closed', data: terminal, truncated: false };
    }
    const workspaceInput = parsed.input as { workspaceId: string; expectedGeneration?: number };
    const record = this.requireWorkspace(ownerId, workspaceInput.workspaceId, false, true);
    if (parsed.operation === 'workspace_detail') {
      return { ok: true, message: 'Workspace detail', data: internalWorkspaceDetail(record), truncated: false };
    }
    return await this.closeFenced(ownerId, workspaceInput.workspaceId, workspaceInput.expectedGeneration!);
  }

  async closeFenced(ownerId: string, workspaceId: string, expectedGeneration: number): Promise<RunnerResponse> {
    const record = this.requireWorkspace(ownerId, workspaceId, false, true);
    if (record.status === 'CLOSED' || (record.status === 'ACTIVE' && record.expiresAt <= Date.now())) {
      throw new HarnessError('EXPIRED', 'workspace expired', 410);
    }
    if (record.generation !== expectedGeneration) {
      throw new HarnessError('CONFLICT', 'workspace lifecycle changed', 409);
    }
    this.auditWorkspaceMutation(ownerId, 'workspace.close.requested', record, {});
    if (!this.store.claimForReaping(record.id, expectedGeneration, true)) {
      const current = this.store.byOwnerAndId(ownerId, workspaceId);
      if (!current || current.status === 'CLOSED' || (current.status === 'ACTIVE' && current.expiresAt <= Date.now())) {
        throw new HarnessError('EXPIRED', 'workspace expired', 410);
      }
      throw new HarnessError('CONFLICT', 'workspace lifecycle changed', 409);
    }
    const claimed = this.store.byOwnerAndId(ownerId, workspaceId)!;
    try {
      await this.closeRecord(claimed, 'closed by operator');
    } catch (error) {
      this.auditWorkspaceOutcome(ownerId, 'workspace.close.failed', claimed, {});
      throw error;
    }
    const closed = this.store.byOwnerAndId(ownerId, workspaceId)!;
    this.auditWorkspaceOutcome(ownerId, 'workspace.close.succeeded', closed, {});
    return {
      ok: true,
      message: 'Workspace closed',
      data: internalWorkspaceDetail(closed),
      truncated: false
    };
  }

  async close(ownerId: string, workspaceId: string): Promise<RunnerResponse> {
    const record = this.requireWorkspace(ownerId, workspaceId, false, true);
    await this.closeRecord(record, 'closed by client');
    this.auditWorkspaceOutcome(ownerId, 'workspace.closed', record, { reason: 'closed by client' });
    const finalRecord = this.store.byId(workspaceId) ?? record;
    if (finalRecord.status !== 'CLOSED') {
      throw new HarnessError('CONFLICT', 'workspace could not be closed', 409);
    }
    return { ok: true, message: 'Workspace closed', data: publicRecord(finalRecord), truncated: false };
  }

  /**
   * A transfer directory is bind-mounted on its own, so it must exist before its helper starts (Docker
   * would otherwise create it as root) and be writable by the helper's UID.
   */
  private async createTransferDirectory(path: string): Promise<void> {
    try {
      await mkdir(path, { mode: 0o700 });
      try {
        await chown(path, 10001, 10001);
      } catch {
        // A runner that is neither root nor UID 10001 cannot hand the directory over, so it opens it the way
        // it opens the workspace directory itself.
        await chmod(path, 0o777);
      }
    } catch (error) {
      throw new HarnessError('UNAVAILABLE', `Git transfer directory could not be created (${(error as Error).message})`.slice(0, 2_000), 503, true);
    }
  }

  private async safeRemovePath(path: string): Promise<void> {
    const root = resolve(this.config.jobsRoot);
    const target = resolve(path);
    if (target === root || !target.startsWith(`${root}${sep}`) || relative(root, target).startsWith('..')) throw new Error('refusing unsafe workspace cleanup path');
    try {
      const actualRoot = await realpath(root);
      const actualTarget = await realpath(target);
      if (!actualTarget.startsWith(`${actualRoot}${sep}`)) throw new Error('workspace cleanup path escaped jobs root');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
      const helperName = `chm-clean-${randomBytes(8).toString('hex')}`;
      const cleaned = await runDocker([
        'run', '--rm', '--pull', 'never', '--name', helperName,
        '--label', 'cloud-harness.role=cleanup-helper', '--label', 'cloud-harness.ephemeral=true',
        '--label', `cloud-harness.instance=${this.instanceId}`, '--network', 'none', '--user', '0:0',
        '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m',
        '--pids-limit', '32', '--memory', '128m', '--memory-swap', '128m', '--cpus', '0.25',
        '--volume', `${target}:/target:rw`, '--entrypoint', '/usr/bin/find', this.config.executorImage,
        '/target', '-mindepth', '1', '-delete'
      ], { timeoutMs: 30_000, maxBytes: 65_536 });
      if (cleaned.exitCode !== 0) throw new HarnessError('UNAVAILABLE', 'workspace permissions could not be normalized for cleanup', 503, true);
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /**
   * Closes a workspace during startup reconciliation. A close that fails only because durable
   * session files could not be removed is deferred: the workspace stays EXPIRED_RECOVERABLE with
   * its lineage records and closed admission, and a later close retries. Any other failure still
   * stops the runner from starting.
   *
   * When startup verified that the executor is gone, a deferred workspace drops its container
   * name: recovery and the auto-close unsaved-work check then use a recovery helper on the
   * checkout instead of exec'ing into a container that no longer exists. A workspace still in
   * creation keeps its name, because its executor may be live.
   */
  private async closeAtStartup(record: WorkspaceRecord, reason: string, executorMissing: boolean): Promise<void> {
    try {
      await this.closeRecord(record, reason);
    } catch (error) {
      if (!(error instanceof DurableCleanupError)) throw error;
      const deferred = this.store.byId(record.id);
      if (executorMissing && deferred?.status === 'EXPIRED_RECOVERABLE' && deferred.containerName !== null && deferred.containerName === record.containerName) {
        this.store.updateFenced(deferred.id, deferred.generation, ['EXPIRED_RECOVERABLE'], { containerName: null });
      }
      process.stderr.write(`${JSON.stringify({ level: 'warn', time: Date.now(), msg: 'workspace close deferred: durable session files could not be removed', workspaceId: record.id, path: error.path, code: error.code })}\n`);
    }
  }

  private async closeRecord(record: WorkspaceRecord, reason: string): Promise<void> {
    let claimed = this.store.byId(record.id) ?? record;
    if (claimed.status !== 'REAPING') {
      if (claimed.status === 'CLOSED') return;
      if (!this.store.claimForReaping(claimed.id, claimed.generation, true)) {
        const reloaded = this.store.byId(record.id);
        if (!reloaded || reloaded.status === 'CLOSED') return;
        if (reloaded.status === 'REAPING') {
          claimed = reloaded;
        } else {
          if (!this.store.claimForReaping(reloaded.id, reloaded.generation, true)) return;
          claimed = this.store.byId(reloaded.id)!;
        }
      } else {
        claimed = this.store.byId(claimed.id)!;
      }
    }
    try {
      await this.agentManager?.stopWorkspace(claimed.ownerId, claimed.id, reason);
      await this.operations.stopWorkspace(claimed.id, claimed.ownerId);
    } catch (stopErr) {
      this.store.updateFenced(claimed.id, claimed.generation, ['REAPING'], {
        status: 'EXPIRED_RECOVERABLE',
        lastActivityAt: Date.now(),
        ...this.failedCloseWindow(claimed, Date.now()),
        error: `Workspace stop failed: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`
      });
      throw stopErr;
    }
    if (this.artifacts) {
      const tasks = this.store.listDurableTasks(claimed.ownerId, claimed.id);
      for (const t of tasks) {
        if (t.logPath && existsSync(t.logPath) && !t.outputArtifactId) {
          const fileSize = statSync(t.logPath).size;
          if (fileSize > 0) {
            const rawContent = readFileSync(t.logPath);
            const content = rawContent.length <= this.config.maxArtifactBytes
              ? rawContent
              : rawContent.subarray(0, this.config.maxArtifactBytes);
            try {
              this.artifacts.create(claimed.ownerId, {
                logicalName: `task-output-${t.id}.log`,
                content,
                workspaceId: claimed.id
              }, (database, _owner, art) => {
                database.prepare(
                  'UPDATE durable_tasks SET output_artifact_id = ?, output_bytes = ? WHERE id = ?'
                ).run(art.artifactId, fileSize, t.id);
                this.metadata?.recordAuditInTransaction(
                  database, claimed.ownerId, 'artifact.created', 'artifact', art.artifactId,
                  art.generation, { sizeBytes: art.sizeBytes, taskId: t.id }
                );
              });
            } catch (spoolErr) {
              this.store.updateFenced(claimed.id, claimed.generation, ['REAPING'], {
                status: 'EXPIRED_RECOVERABLE',
                lastActivityAt: Date.now(),
                ...this.failedCloseWindow(claimed, Date.now()),
                error: `Artifact spool failed: ${spoolErr instanceof Error ? spoolErr.message : String(spoolErr)}`
              });
              throw new HarnessError('UNAVAILABLE', `Failed to archive task output for task ${t.id} during close: ${spoolErr instanceof Error ? spoolErr.message : String(spoolErr)}`, 503, true);
            }
          }
        }
      }
    }
    if (claimed.containerName) await removeContainer(claimed.containerName);
    await this.agentSandboxes.remove(claimed.id);
    await this.safeRemovePath(claimed.workspacePath);
    this.store.deleteSecretSnapshot(claimed.id);
    this.store.reapWorkspaceMemories(claimed.ownerId, claimed.id);
    this.redactorCache.delete(claimed.id);
    this.checkpointed.delete(claimed.id);
    this.guidanceCache.delete(claimed.id);
    for (const key of this.guidanceCache.keys()) {
      if (key.startsWith(`${claimed.id}:`)) this.guidanceCache.delete(key);
    }
    const closed = this.store.updateFenced(claimed.id, claimed.generation, ['REAPING'], { status: 'CLOSED', containerName: null, error: reason, expiresAt: Date.now() });
    if (!closed) {
      const finalState = this.store.byId(claimed.id);
      if (finalState?.status === 'CLOSED') return;
      throw new HarnessError('CONFLICT', 'workspace cleanup lost its lifecycle lease', 409, true);
    }
  }

  /**
   * Why a due recoverable workspace must not be deleted yet, or undefined when nothing would be lost.
   * Running agents and anything not on a remote (uncommitted or untracked files, stashes, local commits)
   * defer the close; a check that cannot run defers it too, because unknown work is never discarded.
   */
  private async autoCloseBlocker(record: WorkspaceRecord): Promise<string | undefined> {
    if (this.agentManager?.hasActiveAgents(record.ownerId, record.id)) return 'agents are still running';
    if (this.agentManager?.hasParkedAgents(record.ownerId, record.id)) return 'an agent is waiting for an owner approval';
    const repositories = this.store.workspaceRepositories(record.id);
    if (repositories.length === 0) return await this.checkoutCloseBlocker(record);
    // Every checkout of a multi-repository workspace is checked; the reasons name each blocked repository.
    const reasons: string[] = [];
    for (const entry of repositories) {
      const blocker = await this.checkoutCloseBlocker(scopedRecordView(record, entry));
      if (blocker) reasons.push(`${entry.alias}: ${blocker}`);
    }
    // Files written beside the checkouts belong to no repository, so no remote holds them.
    // Entries under repos/ that are not a registered checkout directory (scratch files, an extra clone, or a
    // symlink swapped in for a checkout) are equally unprotected.
    try {
      const root = join(record.workspacePath, 'repo');
      const outside = (await readdir(root)).filter((name) => name !== REPOSITORIES_DIRECTORY);
      const aliases = new Set(repositories.map((entry) => entry.alias));
      const repositoryEntries = await readdir(join(root, REPOSITORIES_DIRECTORY), { withFileTypes: true });
      const unregistered = repositoryEntries.filter((entry) => !aliases.has(entry.name) || !entry.isDirectory());
      const count = outside.length + unregistered.length;
      if (count > 0) reasons.push(`${count} path(s) outside the repository checkouts`);
    } catch {
      reasons.push('the workspace tree could not be listed');
    }
    return reasons.length > 0 ? reasons.join('; ') : undefined;
  }

  private async checkoutCloseBlocker(record: WorkspaceRecord, executorPaused = false): Promise<string | undefined> {
    let check: RunnerResponse;
    try {
      check = await this.runRecoveryWorker(record, 'workspace_recover', { mode: 'close_check', cloneRef: record.repositoryRef ?? '' }, undefined, false, executorPaused);
    } catch {
      return 'the unsaved-work check could not run';
    }
    const data = check.data as { uncommittedPaths?: unknown; stashes?: unknown; unpushedCommits?: unknown } | undefined;
    const counts = [data?.uncommittedPaths, data?.stashes, data?.unpushedCommits];
    if (!check.ok || !counts.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0)) {
      return 'the unsaved-work check could not run';
    }
    const [uncommitted, stashes, unpushed] = counts as number[];
    const reasons = [
      uncommitted ? `${uncommitted} uncommitted or untracked path(s)` : '',
      stashes ? `${stashes} stash(es)` : '',
      unpushed ? `${unpushed} commit(s) not on any remote` : ''
    ].filter(Boolean);
    return reasons.length > 0 ? reasons.join(', ') : undefined;
  }

  /**
   * Closes one recoverable workspace whose window passed, unless closing it would lose work. The check
   * holds a recoverable mutation lease so no recovery or export changes the checkout underneath it, and
   * the claim afterwards is fenced on generation, status, lease, and window, so a workspace recovered or
   * deferred meanwhile is never taken.
   */
  private async autoCloseRecoverable(id: string, generation: number): Promise<void> {
    const record = this.store.byId(id);
    if (!record || record.generation !== generation || record.status !== 'EXPIRED_RECOVERABLE') return;
    try {
      this.store.acquireRecoverableMutationLease(id, generation, Date.now() + 120_000);
    } catch {
      return;
    }
    let blocker: string | undefined;
    try {
      blocker = await this.autoCloseBlocker(record);
    } finally {
      this.store.releaseMutationLease(id, generation);
    }
    const now = Date.now();
    if (blocker) {
      const error = `${AUTO_CLOSE_DEFERRED_PREFIX}${blocker}`;
      const deferred = this.store.updateFenced(id, generation, ['EXPIRED_RECOVERABLE'], {
        error,
        recoverableUntil: now + Math.max(this.recoverableGraceSecondsFor(record) * 1_000, AUTO_CLOSE_RETRY_MS)
      });
      // A repeated deferral for the same reason is not new information, so only a change is audited.
      if (deferred && record.error !== error) {
        try {
          this.metadata?.recordAudit(record.ownerId, 'workspace.auto_close_deferred', 'workspace', id, generation, { reason: blocker });
        } catch { /* audit is best-effort; the workspace stays retained either way */ }
      }
      return;
    }
    if (!this.store.claimRecoverableForAutoClose(id, generation, now)) return;
    const claimed = this.store.byId(id);
    if (!claimed) return;
    await this.closeRecord(claimed, 'recoverable grace period expired');
    try {
      this.metadata?.recordAudit(record.ownerId, 'workspace.auto_closed', 'workspace', id, claimed.generation, {
        reason: 'recoverable grace period expired',
        expiredAt: new Date(record.expiredAt ?? record.lastActivityAt).toISOString(),
        graceSeconds: this.recoverableGraceSecondsFor(record)
      });
    } catch { /* the close already happened; audit is best-effort */ }
  }

  /** The Settings view of the lifecycle policy: each effective value, its source, and the caller's usage. */
  private workspaceLifecycleView(ownerId: string): WorkspaceLifecycleSettingsView {
    const overrides = this.store.getWorkspaceLifecycleOverrides();
    const runner = this.runnerLifecycleValues();
    const effective = this.effectiveLifecyclePolicy(overrides);
    const environmentKeys: readonly string[] = this.config.lifecycleEnvironmentKeys ?? [];
    const settings = Object.fromEntries(WORKSPACE_LIFECYCLE_SETTING_NAMES.map((name) => [name, {
      value: effective[name],
      source: overrides[name] !== null ? 'setting' : environmentKeys.includes(name) ? 'environment' : 'default',
      // A cleared ceiling follows the effective default lifetime, so that is what a reset restores.
      runnerValue: name === 'maxWallTtlSeconds' ? Math.max(runner.maxWallTtlSeconds, effective.wallTtlSeconds) : runner[name],
      min: WORKSPACE_LIFECYCLE_BOUNDS[name].min,
      max: WORKSPACE_LIFECYCLE_BOUNDS[name].max
    }])) as WorkspaceLifecycleSettingsView['settings'];
    return {
      revision: overrides.revision,
      updatedAt: overrides.updatedAt === null ? null : new Date(overrides.updatedAt).toISOString(),
      settings,
      reaperIntervalSeconds: this.config.reaperIntervalSeconds,
      usage: { ...this.store.workspaceLifecycleUsage(ownerId), limit: effective.maxActiveWorkspacesPerOwner },
      executorCeilings: { ...EXECUTOR_RESOURCE_CEILINGS }
    };
  }

  /**
   * Saves a field-scoped lifecycle change. The idle-within-lifetime rule is checked on the merged effective
   * values inside the store transaction, and the change is audited with both sides of every field.
   */
  private updateWorkspaceLifecycle(ownerId: string, update: WorkspaceLifecycleSettingsUpdate): void {
    const changes = Object.fromEntries(
      WORKSPACE_LIFECYCLE_SETTING_NAMES.filter((name) => update[name] !== undefined).map((name) => [name, update[name]])
    ) as Partial<Record<WorkspaceLifecycleSettingName, number | null>>;
    let result: { previous: WorkspaceLifecycleOverrides; next: WorkspaceLifecycleOverrides };
    try {
      result = this.store.updateWorkspaceLifecycleOverrides(update.expectedRevision, changes, Date.now(), (next) => {
        const effective = this.effectiveLifecyclePolicy(next);
        if (effective.idleTtlSeconds > effective.wallTtlSeconds) {
          throw new HarnessError(
            'INVALID_INPUT',
            `the idle timeout (${effective.idleTtlSeconds}s) cannot exceed the default workspace lifetime (${effective.wallTtlSeconds}s)`,
            400,
            false
          );
        }
        // An explicit ceiling (Dashboard or environment) below the default lifetime is a contradiction the
        // operator must resolve; an unset ceiling simply follows the default lifetime.
        const ceiling = next.maxWallTtlSeconds ?? this.config.maxWallTtlSeconds;
        if (ceiling !== null && ceiling !== undefined && ceiling < effective.wallTtlSeconds) {
          throw new HarnessError(
            'INVALID_INPUT',
            `the maximum requestable lifetime (${ceiling}s) cannot be below the default workspace lifetime (${effective.wallTtlSeconds}s)`,
            400,
            false
          );
        }
      });
    } catch (error) {
      if (error instanceof SettingsRevisionConflictError) {
        throw new HarnessError('CONFLICT', 'workspace lifecycle settings changed since they were loaded; reload them and try again', 409, true);
      }
      throw error;
    }
    const details: Record<string, string | number | boolean> = { revision: result.next.revision };
    for (const name of WORKSPACE_LIFECYCLE_SETTING_NAMES) {
      if (result.previous[name] === result.next[name]) continue;
      details[`${name}.previous`] = result.previous[name] ?? 'runner-default';
      details[`${name}.next`] = result.next[name] ?? 'runner-default';
    }
    try {
      this.metadata?.recordAudit(ownerId, 'settings.workspace_lifecycle.changed', 'instance', 'instance_settings', result.next.revision, details);
    } catch { /* the change is committed; a failed audit write must not report the save as failed */ }
  }

  /**
   * Records Docker activity that a reaper pass may not observe, a toolbox command that starts and ends
   * between two passes, so the idle sweeps that clean up a container it left behind are owed.
   */
  private noteDockerActivity(now = Date.now()): void {
    this.lastDockerActivityAt = now;
    this.idleDockerSweepsOwed = 2;
  }

  /**
   * Whether this reaper pass may run the toolbox sweep, which lists containers even when nothing is
   * running. Without DOCKER_ON_DEMAND every pass does. With it, a pass sweeps while a workspace is
   * enumerated or a toolbox container is live; after any Docker activity (seen by a pass or recorded by
   * `noteDockerActivity`) it owes a closing sweep and a final one once a container that activity left
   * behind is old enough to be stale, and after them it stops calling Docker, so an idle runner never
   * wakes a suspended remote Docker host. The remaining reaper steps call Docker only when they have work:
   * package GC only for a directory it cannot remove itself, and the workspace steps only for an
   * enumerated workspace or a recoverable one whose auto-close is due (at most hourly while unsaved work
   * defers it), so they need no gate.
   */
  private dockerSweepDue(now: number): boolean {
    if (this.config.dockerOnDemand !== true) return true;
    if (this.store.active().length > 0 || this.liveToolboxContainers.size > 0) {
      this.noteDockerActivity(now);
      return true;
    }
    if (this.idleDockerSweepsOwed >= 2) return true;
    return this.idleDockerSweepsOwed === 1 && now - this.lastDockerActivityAt >= TOOLBOX_STALE_AFTER_MS;
  }

  /**
   * The reaper sweeps that run regardless of workspaces. Package GC runs on every pass: it is limited to
   * once an hour and calls Docker only for a directory it cannot remove itself. The stale toolbox sweep
   * lists containers, so DOCKER_ON_DEMAND gates it.
   */
  private async sweepDocker(now: number): Promise<void> {
    if (this.config.packagesEnabled === true) await this.packages.collectGarbage(now).catch(() => undefined);
    if (!this.dockerSweepDue(now)) return;
    const idle = this.store.active().length === 0 && this.liveToolboxContainers.size === 0;
    const swept = await reapStaleToolboxContainers(this.instanceId, this.liveToolboxContainers, now).then(() => true, () => false);
    // A failed idle sweep stays owed, so the next pass retries it before the runner goes quiet.
    if (idle && swept && this.idleDockerSweepsOwed > 0) this.idleDockerSweepsOwed -= 1;
  }

  /**
   * The firewall verdict the reaper and startup reconciliation quarantine on. An observed violation is returned at once, so real drift is fenced on
   * the first probe. A result that could not observe the host (probe timeout, Docker unavailable) is
   * re-attested once, immediately and through the same serialized attestation queue, and only a second
   * failure fences; its reason then names both attempts. One transient Docker failure therefore never
   * quarantines healthy workspaces, while a persistent one still fails closed within one extra probe.
   */
  private async confirmedFirewallAttestation(now: number): Promise<{ ok: boolean; reason?: string }> {
    const attest = async (): Promise<FirewallAttestationResult> =>
      await this.networkProfileManager.checkAttestation().catch((err: unknown) => ({
        ok: false,
        reason: `attestation probe failed: ${err instanceof Error ? err.message : String(err)}`,
        observed: false
      }));
    const first = await attest();
    if (first.ok || first.observed !== false) return first;
    process.stderr.write(`${JSON.stringify({
      level: 'warn',
      time: now,
      msg: 'host firewall attestation could not observe the host; re-attesting before any quarantine',
      reason: first.reason
    })}\n`);
    const second = await attest();
    if (second.ok) return second;
    return { ok: false, reason: `${second.reason ?? 'verification failed'} (confirmation attestation; first attempt: ${first.reason ?? 'verification failed'})` };
  }

  private async reapExpired(): Promise<void> {
    const now = Date.now();
    await this.sweepDocker(now);
    const hasDependencyWorkspaces = this.store.active().some((r) => r.status === 'ACTIVE' && r.networkProfile === 'dependency-access');
    if (hasDependencyWorkspaces) {
      const attestation = await this.confirmedFirewallAttestation(now);
      if (!attestation.ok) {
        for (const record of this.store.active()) {
          if (record.status === 'ACTIVE' && record.networkProfile === 'dependency-access') {
            // 1. Atomically fence the workspace record to NETWORK_QUARANTINED first so no new execution can start
            const fenced = this.store.updateFenced(record.id, record.generation, ['ACTIVE'], {
              status: 'NETWORK_QUARANTINED',
              lastActivityAt: now,
              error: `host firewall policy drift detected: ${attestation.reason}`
            });
            if (!fenced) continue;
            // The reason decides whether this was real drift, a repair that did not converge, or an
            // attestation that could not observe the host at all, so it has to reach the runner log
            // and not only the workspace record.
            process.stderr.write(`${JSON.stringify({
              level: 'warn',
              time: now,
              msg: 'dependency-access workspace quarantined by the reaper',
              workspaceId: fenced.id,
              networkProfile: record.networkProfile,
              reason: attestation.reason
            })}\n`);
            this.operations.stopWorkspaceTerminals(fenced.id, 'workspace quarantined');

            // 2. Stop and remove all containers carrying this workspace's label, including privileged ephemerals
            const labeled = await runDocker([
              'ps', '-a', '--filter', `label=cloud-harness.workspace=${record.id}`, '--format', '{{.Names}}'
            ], { timeoutMs: 30_000, maxBytes: 1_048_576 }).catch(() => ({ exitCode: 1, stdout: '', stderr: '', truncated: false }));
            const names = new Set<string>(labeled.stdout.split('\n').map((n) => n.trim()).filter(Boolean));
            if (fenced.containerName) names.add(fenced.containerName);
            let allRemoved = true;
            for (const name of names) {
              try {
                await removeContainer(name);
              } catch {
                allRemoved = false;
              }
            }
            if (allRemoved) {
              this.store.update(record.id, { containerName: null });
            }

            // 3. Emit audit event (best-effort; observability failure must not abort security fencing/cleanup)
            try {
              this.metadata?.recordAudit(
                record.ownerId,
                'network_profile.drift_detected',
                'workspace',
                record.id,
                fenced.generation,
                { profile: record.networkProfile, containersRemoved: allRemoved }
              );
            } catch {
              // Ignore audit failure to ensure subsequent workspaces are fenced
            }
          }
        }
      }
    }
    // Retry forced removal for quarantined workspaces whose container removal
    // previously failed, so an unfiltered executor cannot linger.
    for (const record of this.store.active()) {
      if (record.status === 'NETWORK_QUARANTINED') {
        const labeled = await runDocker([
          'ps', '-a', '--filter', `label=cloud-harness.workspace=${record.id}`, '--format', '{{.Names}}'
        ], { timeoutMs: 30_000, maxBytes: 1_048_576 }).catch(() => ({ exitCode: 1, stdout: '', stderr: '', truncated: false }));
        const names = new Set<string>(labeled.stdout.split('\n').map((n) => n.trim()).filter(Boolean));
        if (record.containerName) names.add(record.containerName);
        let allRemoved = true;
        for (const name of names) {
          try {
            await removeContainer(name);
          } catch {
            allRemoved = false;
          }
        }
        if (allRemoved && record.containerName) {
          this.store.update(record.id, { containerName: null });
        }
      }
    }
    this.heartbeatLiveWork(this.store.active());
    // A workspace that is gone (closed or removed) never needs its checkpoint slot again.
    for (const id of this.checkpointed) {
      const status = this.store.byId(id)?.status;
      if (status !== 'ACTIVE' && status !== 'EXPIRED_RECOVERABLE' && status !== 'REAPING') this.checkpointed.delete(id);
    }
    for (const record of this.store.active()) {
      if (record.status === 'ACTIVE' && emergencyCheckpointDue(record.hardExpiresAt, now, this.config.reaperIntervalSeconds * 1_000)) {
        this.startCheckpoint(record, 'pre-expiry');
      }
    }
    for (const record of this.store.active()) {
      if (record.status === 'ACTIVE' && (record.expiresAt <= now || record.hardExpiresAt <= now)) {
        const claimed = this.store.claimForExpiry(record.id, record.generation);
        if (claimed) {
          this.operations.stopWorkspaceTerminals(claimed.id, 'workspace expired');
          if (claimed.containerName) {
            await removeContainer(claimed.containerName).catch(() => undefined);
          }
          this.markExpiredRecoverable(claimed, now);
          if (claimed.hardExpiresAt <= now) this.startCheckpoint({ ...claimed, containerName: null }, 'expiry');
        }
      } else if (record.status === 'ACTIVE') {
        const violation = await this.resourceViolation(record).catch(() => undefined);
        if (violation) await this.closeRecord(record, violation).catch(() => undefined);
      }
    }
    for (const due of this.store.listAutoCloseDue(now)) {
      await this.autoCloseRecoverable(due.id, due.generation).catch(() => undefined);
    }
    if (this.artifacts) {
      try {
        this.artifacts.reapExpired(now, 100, (database, principalId, artifact) => {
          this.metadata?.recordAuditInTransaction(
            database, principalId, 'artifact.expired', 'artifact', artifact.artifactId, artifact.generation
          );
        });
        this.agentCheckpoints?.reapExpired(now);
      } catch { /* ignore sweep error */ }
    }
    try {
      const staleTasks = this.store.listStaleDurableTasks(now - 7 * 86_400_000);
      for (const t of staleTasks) {
        if (t.logPath && existsSync(t.logPath)) {
          try { rmSync(t.logPath, { force: true }); } catch { /* ignore */ }
        }
      }
      await this.repoCacheManager.cleanupStaleCaches(now - 14 * 86_400_000);
    } catch { /* ignore cleanup error */ }
  }
  private secretsList(ownerId: string, input: Record<string, unknown>): RunnerResponse {
    const parsed = TOOL_SCHEMA_BY_NAME.secrets_list.parse(input);
    let environmentId = parsed.environmentId;
    if (parsed.workspaceId) {
      const ws = this.store.byOwnerAndId(ownerId, parsed.workspaceId);
      if (!ws) {
        throw new HarnessError('NOT_FOUND', 'workspace not found', 404, false);
      }
      if (!environmentId && ws.environmentId) environmentId = ws.environmentId;
    }
    if (!environmentId) {
      const activeWorkspaces = this.store.active().filter((w) => w.ownerId === ownerId && w.environmentId);
      const uniqueEnvs = Array.from(new Set(activeWorkspaces.map((w) => w.environmentId)));
      if (uniqueEnvs.length === 1) {
        environmentId = uniqueEnvs[0]!;
      } else if (uniqueEnvs.length > 1) {
        throw new HarnessError('CONFLICT', 'multiple active workspaces exist with different environments; specify an explicit environmentId or workspaceId', 409, false);
      }
    }

    const globalSecrets = (this.metadata?.listGlobalSecrets(ownerId) ?? []).map((s) => ({
      ...s,
      scope: 'global' as const
    }));
    const envSecrets = environmentId
      ? (this.metadata?.listSecretReferences(ownerId, environmentId) ?? []).map((s) => ({
          ...s,
          scope: 'environment' as const
        }))
      : [];

    const merged = new Map<string, (typeof globalSecrets)[0] | (typeof envSecrets)[0]>();
    for (const g of globalSecrets) merged.set(g.name, g);
    for (const e of envSecrets) merged.set(e.name, e);
    let filtered = Array.from(merged.values());

    if (parsed.query) {
      const q = parsed.query.toLowerCase();
      filtered = filtered.filter((s) => s.name.toLowerCase().includes(q) || (s.description && s.description.toLowerCase().includes(q)));
    }
    const offset = parsed.cursor ? Number(parsed.cursor) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new HarnessError('INVALID_INPUT', 'invalid secrets_list cursor', 400, false);
    }
    const limit = parsed.limit ?? 100;
    const page = filtered.slice(offset, offset + limit);
    const hasMore = offset + limit < filtered.length;
    const nextCursor = hasMore ? String(offset + limit) : undefined;
    const secrets = page.map((s) => ({
      name: s.name,
      description: s.description ?? null,
      scope: s.scope,
      environmentId: s.environmentId,
      version: s.version,
      updatedAt: s.updatedAt
    }));
    return {
      ok: true,
      message: `Listed ${secrets.length} secret reference(s)`,
      data: {
        secrets,
        ...(nextCursor ? { cursor: nextCursor } : {})
      },
      truncated: hasMore,
      cursor: nextCursor
    };
  }
  private async executeAgentProxy(request: Parameters<AgentManagerDependencies['toolExecutor']>[0]): Promise<RunnerResponse> {
    const parsed = AgentProxyOperationSchema.parse(request.operation) as AgentProxyOperation;
    if (isMissionProxyOperation(parsed)) {
      throw new HarnessError('FORBIDDEN', `${parsed} runs in the runner and never reaches the executor`, 403, false);
    }
    const operation: Exclude<AgentProxyOperation, MissionProxyOperation> = parsed;
    const validated = TOOL_SCHEMA_BY_NAME[operation].parse(request.toolInput) as Record<string, unknown>;
    if (operation === 'exec_run') {
      // An agent command is always foreground and unprivileged; there is no approval path through the proxy.
      if (validated.privileged === true || validated.async === true || validated.approvalGrantToken !== undefined) {
        throw new HarnessError('FORBIDDEN', 'agent commands cannot be privileged, detached, or carry an approval grant', 403, false);
      }
      validated.maxOutputBytes = Math.min(validated.maxOutputBytes as number, this.config.maxOutputBytes);
    }
    if (operation === 'files_write_batch') {
      // An agent batch lands whole or not at all; the effect ledger, not a stored key, makes it idempotent.
      validated.atomic = true;
      delete validated.idempotencyKey;
    }
    if (operation === 'github_read' && requiredGitHubPermissions(validated.action as string)?.write !== false) {
      throw new HarnessError('FORBIDDEN', 'agent GitHub access is read-only', 403, false);
    }
    // An agent is confined to its workspace's repositories; a repository reference would reach any
    // repository the principal can read.
    if (operation === 'github_read' && validated.repository !== undefined) {
      throw new HarnessError('FORBIDDEN', 'agent GitHub reads are confined to the workspace repository', 403, false);
    }
    const before = this.requireWorkspaceForAgent(request.ownerId, request.workspaceId);
    if (before.generation !== request.workspaceGeneration) {
      throw new HarnessError('EXPIRED', 'agent tool execution lost its workspace fence', 410, false);
    }
    // Agent tools never run in a networked container: a dependency-access workspace's agents use its
    // network-disabled tool sandbox, which holds no runtime secret, instead of the executor.
    const target = before.networkProfile === 'network-none'
      ? before
      : { ...before, containerName: await this.ensureAgentSandbox(before) };
    // A mission worktree member's calls are rooted at its linked worktree, exactly as a repository scope
    // roots a call at its checkout; an agent's repositoryId otherwise confines its call to that checkout.
    const scoped = request.worktree === undefined
      ? this.scopeRecordForOperation(target, operation, validated)
      : this.missionWorktreeView(target, request.worktree, validated);
    // GitHub reads run in the runner with its own brokered credential; nothing reaches the executor.
    const result = operation === 'github_read'
      ? await this.execute({ kind: 'owner', ownerId: request.ownerId }, 'github_read', { ...validated, workspaceId: request.workspaceId }, request.signal)
      : prepareSearchInput(operation, validated)
        ? await this.searchAllRepositories(scoped, operation as SearchOperation, validated, request.signal)
        : await this.runWorker(scoped, operation, validated, request.signal);
    const after = this.requireWorkspaceForAgent(request.ownerId, request.workspaceId);
    if (after.generation !== request.workspaceGeneration || after.networkProfile !== before.networkProfile) {
      throw new HarnessError('EXPIRED', 'agent tool execution lost its workspace fence', 410, false);
    }
    const violation = await this.resourceViolation(after);
    if (violation) {
      void this.closeRecord(after, violation).catch(() => undefined);
      throw new HarnessError('LIMIT_EXCEEDED', `${violation}; workspace cleanup started`, 507, false);
    }
    return result;
  }

  /**
   * The record view a mission worktree member's tool call runs against: the worker is rooted at
   * `.worktrees/<name>`, so paths and symlinks resolve inside that worktree. Repository selection and
   * an all-repository search are refused or narrowed, since either would leave the worktree.
   */
  private missionWorktreeView(record: WorkspaceRecord, worktree: string, validated: Record<string, unknown>): WorkspaceRecord {
    if (!/^mission-[a-z0-9]{8,40}-[a-z0-9]{8,40}$/u.test(worktree)) {
      throw new HarnessError('INVALID_INPUT', 'invalid mission worktree', 400, false);
    }
    if (validated.repositoryId !== undefined) {
      throw new HarnessError('INVALID_INPUT', 'a mission worktree agent works in its worktree; repositoryId is not accepted', 400, false);
    }
    if (validated.scope === 'all') delete validated.scope;
    return { ...record, repositoryScope: { id: worktree, alias: worktree, access: 'read-write', subpath: `.worktrees/${worktree}` } };
  }

  /** The record mission Git and recipe steps run against, fenced by generation; single-repository only. */
  private async missionRecord(target: MissionTarget): Promise<WorkspaceRecord> {
    const record = this.requireWorkspaceForAgent(target.ownerId, target.workspaceId);
    if (record.generation !== target.workspaceGeneration) {
      throw new HarnessError('EXPIRED', 'mission step lost its workspace fence', 410, false);
    }
    if (this.store.workspaceRepositories(record.id).length > 1) {
      throw new HarnessError('NOT_SUPPORTED', 'mission worktrees and verification need a single-repository workspace', 400, false);
    }
    // Like agent tools, mission steps of a dependency-access workspace run in its network-disabled tool
    // sandbox: they run over agent-written files, so they never run where the network is reachable.
    return record.networkProfile === 'network-none' ? record : { ...record, containerName: await this.ensureAgentSandbox(record) };
  }

  private missionGitPort(): MissionGitPort {
    const call = async (target: MissionTarget, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const record = await this.missionRecord(target);
      const result = await this.runWorker(record, 'mission_git', { ...input, timeoutMs: 120_000 });
      if (!result.ok) throw new HarnessError(result.error?.code ?? 'INTERNAL_ERROR', result.error?.message ?? result.message, 409, false);
      return (result.data ?? {}) as Record<string, unknown>;
    };
    const sha = (value: unknown): string => {
      if (typeof value !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)) throw new HarnessError('INTERNAL_ERROR', 'mission Git step returned no commit', 500, false);
      return value;
    };
    const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
    return {
      prepareWorktree: async (target, name, baseSha) => ({ baseSha: sha((await call(target, { action: 'prepare', name, ...(baseSha ? { base: baseSha } : {}) })).baseSha) }),
      commit: async (target, worktree, message) => {
        const data = await call(target, { action: 'commit', worktree, message });
        return { committed: data.committed === true, sha: sha(data.sha) };
      },
      merge: async (target, branch, message) => {
        const data = await call(target, { action: 'merge', branch, message });
        const conflicts = Array.isArray(data.conflicts) ? data.conflicts.filter((path): path is string => typeof path === 'string') : [];
        return { merged: data.merged === true, sha: sha(data.sha), conflicts };
      },
      reset: async (target, commit, mode) => { await call(target, { action: 'reset', sha: sha(commit), mode }); },
      head: async (target) => sha((await call(target, { action: 'head' })).sha),
      changedPaths: async (target, base) => {
        const data = await call(target, { action: 'changed_paths', base: sha(base) });
        return { paths: strings(data.paths), truncated: data.truncated === true };
      },
      pendingPaths: async (target, worktree) => {
        const data = await call(target, { action: 'pending_paths', worktree });
        return { paths: strings(data.paths), truncated: data.truncated === true };
      },
      removeWorktrees: async (target, names) => {
        const data = await call(target, { action: 'remove_worktrees', names });
        return { removed: strings(data.removed), kept: strings(data.kept) };
      }
    };
  }

  /**
   * Runs one Definition of Done recipe exactly as task_recipe does: only an owner pin that still matches
   * the committed manifests runs; anything else is not approved and nothing runs.
   */
  private readonly runMissionRecipe: MissionRecipeRunner = async (target, name, timeoutMs, signal) => {
    const started = Date.now();
    let result: RunnerResponse;
    try {
      const record = await this.missionRecord(target);
      result = await this.handleTaskRecipe(record, { action: 'run', name, timeoutMs: Math.min(timeoutMs, COMMAND_MAX_TIMEOUT_MS), maxOutputBytes: this.config.maxOutputBytes }, signal);
    } catch (error) {
      if (error instanceof HarnessError && (error.code === 'NOT_FOUND' || error.code === 'NOT_SUPPORTED' || error.code === 'UNAVAILABLE')) {
        return { outcome: 'not-approved', exitCode: null, errorCode: error.code, output: error.message, durationMs: Date.now() - started };
      }
      throw error;
    }
    if (!result.ok) {
      return {
        outcome: result.error?.code === 'OWNER_APPROVAL_REQUIRED' ? 'not-approved' : 'failed',
        exitCode: null, errorCode: result.error?.code ?? null, output: result.message, durationMs: Date.now() - started
      };
    }
    const data = (result.data ?? {}) as Record<string, unknown>;
    const exitCode = typeof data.exitCode === 'number' ? data.exitCode : null;
    return {
      outcome: exitCode === 0 ? 'passed' : 'failed',
      exitCode, errorCode: null, output: typeof data.output === 'string' ? data.output : '', durationMs: Date.now() - started
    };
  };

  private requireWorkspaceForAgent(ownerId: string, workspaceId: string): WorkspaceRecord {
    const record = this.store.byId(workspaceId);
    if (!record || record.ownerId !== ownerId) throw new HarnessError('NOT_FOUND', 'workspace was not found', 404, false);
    if (record.status !== 'ACTIVE' || record.expiresAt <= Date.now()) {
      throw new HarnessError('EXPIRED', 'workspace is not active', 410, false);
    }
    return record;
  }
}

/**
 * A committed repository change stands even when the executor could not be resumed afterwards: the result
 * reports it, and the stored replay keeps the committed result. `workspace_recover` with mode `resume`
 * resumes the executor.
 */
function withExecutorLeftPaused(result: RunnerResponse): RunnerResponse {
  return {
    ...result,
    message: `${result.message}; the executor could not be resumed afterwards, so commands fail until workspace_recover with mode "resume" resumes it`,
    data: { ...(result.data as Record<string, unknown>), executorResumed: false }
  };
}

/** Mutations that can duplicate a visible side effect, so an `idempotencyKey` replays the first result. */
const GITHUB_IDEMPOTENT_ACTIONS: ReadonlySet<string> = new Set([
  'pr_create', 'pr_comment', 'issue_comment', 'issue_labels_add', 'issue_publish',
  'pr_review', 'pr_review_comment', 'pr_review_reply', 'pr_reviewers_request', 'pr_merge', 'pr_auto_merge_enable',
  'commit_status_create', 'check_run_create', 'workflow_dispatch', 'workflow_run_rerun_failed'
]);

/** The capability noun each non-contents scope reports in `requiredCapability`, such as `repository.statusesWrite`. */
const GITHUB_SCOPE_CAPABILITY: Record<Exclude<GitHubPermissionScope, 'contents'>, string> = {
  issues: 'issues',
  pull_requests: 'pullRequests',
  statuses: 'statuses',
  checks: 'checks',
  actions: 'actions'
};

function isMutationOperation(operation: RunnerOperation, validated: Record<string, unknown>): boolean {
  if (operation === 'bash') {
    return validated.target === 'workspace' && validated.async !== true;
  }
  if (operation === 'exec_run') {
    if (validated.privileged === true) return true;
    return validated.async !== true;
  }
  if (operation === 'tasks_run') {
    return false;
  }
  if (operation === 'task_recipe') {
    return validated.action === 'run';
  }
  if (['files_write', 'files_write_batch', 'files_apply_patch', 'files_delete', 'files_move', 'files_mkdir',
       'git_checkout', 'git_add', 'git_commit', 'git_fetch', 'git_pull', 'git_merge', 'git_rebase', 'git_push',
       'workspace_finalize', 'worktrees_create', 'worktrees_remove', 'memories_write', 'memories_delete',
       'knowledge_create', 'knowledge_update', 'knowledge_delete', 'knowledge_link', 'knowledge_unlink',
       'skills_run', 'hooks_run', 'deployments_run',
       'artifacts_snapshot', 'artifacts_restore'].includes(operation)) {
    return true;
  }
  if (operation === 'git_branch' && (validated.action === 'create' || validated.action === 'delete')) {
    return true;
  }
  if (operation === 'github_action') {
    const action = validated.action as string;
    return (GITHUB_WRITE_ACTIONS as readonly string[]).includes(action);
  }
  return false;
}

/** The `bash` workspace target is `exec_run` without privilege: it never carries an approval grant. */
function execRunInputFromBash(validated: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(validated.workspaceId === undefined ? {} : { workspaceId: validated.workspaceId }),
    command: validated.command,
    cwd: validated.cwd,
    timeoutMs: validated.timeoutMs,
    maxOutputBytes: validated.maxOutputBytes,
    privileged: false,
    async: validated.async === true
  };
}

/** Every `bash` result, synchronous or read through an operation handle, names the target that ran it. */
function dataWithTarget(data: unknown, target: 'workspace' | 'toolbox'): Record<string, unknown> {
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? { ...(data as Record<string, unknown>), target }
    : { target };
}

function toolboxResponse(result: ToolboxRunResult): RunnerResponse {
  const data = dataWithTarget({ output: result.output, exitCode: result.exitCode, signal: result.signal, truncated: result.truncated }, 'toolbox');
  if (result.timedOut) {
    const message = 'Toolbox command exceeded its timeout and was stopped';
    return { ok: false, message, data, error: { code: 'TIMEOUT', message, retryable: false }, truncated: result.truncated };
  }
  const message = result.exitCode !== null
    ? `Command exited with ${result.exitCode}`
    : `Command was stopped with ${result.signal ?? 'a signal'}${result.truncated ? ' after its output reached maxOutputBytes' : ''}`;
  return { ok: true, message, data, truncated: result.truncated };
}

/**
 * A cached response that cannot be read is reported as an internal error rather than thrown raw, because a
 * corrupt row should surface as a named failure instead of an unhandled parse error.
 */
function parseCachedResponse(value: unknown): RunnerResponse {
  try {
    return JSON.parse(String(value ?? '')) as RunnerResponse;
  } catch {
    throw new HarnessError('INTERNAL_ERROR', 'a cached operation result could not be read', 500, true);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function normalizePushRefspec(refspec: string | undefined, defaultBranch: string | undefined): string {
  if (!refspec) return `${defaultBranch}:refs/heads/${defaultBranch}`;
  // A destination derived from a fully qualified source names the same branch, not refs/heads/refs/heads/<name>.
  const sameBranch = (source: string) => `${source}:refs/heads/${source.replace(/^refs\/heads\//, '')}`;
  if (!refspec.includes(':')) return sameBranch(refspec);
  const [source, destination] = refspec.split(':');
  if (!destination) return sameBranch(source!);
  const normalizedDestination = destination.startsWith('refs/heads/')
    ? destination
    : `refs/heads/${destination}`;
  return `${source}:${normalizedDestination}`;
}

/**
 * The last path segment of a repository URL without `.git`, or '' when there is none or the URL does
 * not parse. Only this leaves the runner for relevance ranking: never the host, owner, query or hash.
 */
export function repositoryNameOf(repositoryUrl: string | null | undefined): string {
  if (!repositoryUrl) return '';
  try {
    return (new URL(repositoryUrl).pathname.split('/').filter(Boolean).pop() ?? '').replace(/\.git$/u, '');
  } catch {
    return '';
  }
}

/** What a brokered GitHub action needs: the principal, the repository, and the workspace when one is bound. */
type GitHubBrokerTarget = { ownerId: string; repositoryUrl: string; workspace?: WorkspaceRecord };

function workspaceBrokerTarget(record: WorkspaceRecord): GitHubBrokerTarget {
  return { ownerId: record.ownerId, repositoryUrl: record.repositoryUrl, workspace: record };
}

/** github_read actions the runner pages and bounds itself, from helper output read through a download cap. */
function isGitHubPagedRead(action: string): boolean {
  return action === 'pr_diff' || action === 'file_read' || action === 'tree_list' || action === 'code_search' || action === 'batch_read';
}

/** The gh helper arguments of one validated GitHub action, shared by workspace and repository-context calls. */
function githubActionArgs(action: string, validated: Record<string, unknown>): string[] {
  let args: string[] = [];
  switch (action) {
    case 'pr_list': args = [String(validated.limit ?? 20), (validated.state as string) ?? 'open']; break;
    case 'pr_view': args = [String(validated.prNumber)]; break;
    case 'pr_create': args = [
      validated.title as string,
      (validated.body as string) ?? '',
      validated.head as string,
      (validated.base as string) ?? 'main',
      String(validated.draft ?? false),
      ((validated.labels as string[]) ?? []).join(',')
    ]; break;
    case 'pr_update': args = [
      String(validated.prNumber),
      (validated.title as string) ?? '',
      (validated.body as string) ?? '',
      (validated.base as string) ?? '',
      (validated.state as string) ?? ''
    ]; break;
    case 'pr_comment': args = [String(validated.prNumber), validated.body as string]; break;
    case 'pr_review_threads': args = [String(validated.prNumber), String(validated.limit ?? 50)]; break;
    case 'pr_review': args = [String(validated.prNumber), validated.event as string, (validated.body as string) ?? '']; break;
    case 'pr_review_comment': args = [
      String(validated.prNumber),
      validated.body as string,
      validated.path as string,
      String(validated.line),
      validated.startLine === undefined ? '' : String(validated.startLine),
      (validated.side as string) ?? 'RIGHT',
      (validated.startSide as string) ?? '',
      (validated.commitId as string) ?? ''
    ]; break;
    case 'pr_review_reply': args = [validated.threadId as string, validated.body as string]; break;
    case 'pr_review_thread_resolve':
    case 'pr_review_thread_unresolve': args = [validated.threadId as string]; break;
    case 'pr_reviewers_request':
    case 'pr_reviewers_remove': args = [
      String(validated.prNumber),
      ((validated.reviewers as string[]) ?? []).join(','),
      ((validated.teamReviewers as string[]) ?? []).join(',')
    ]; break;
    case 'pr_ready':
    case 'pr_convert_to_draft':
    case 'pr_auto_merge_disable': args = [String(validated.prNumber)]; break;
    case 'pr_merge': args = [
      String(validated.prNumber),
      validated.method as string,
      (validated.commitTitle as string) ?? '',
      (validated.commitBody as string) ?? '',
      (validated.matchHeadCommit as string) ?? ''
    ]; break;
    case 'pr_auto_merge_enable': args = [
      String(validated.prNumber),
      validated.method as string,
      (validated.commitTitle as string) ?? '',
      (validated.commitBody as string) ?? ''
    ]; break;
    case 'issue_list': args = [String(validated.limit ?? 20), (validated.state as string) ?? 'open']; break;
    case 'issue_view': args = [String(validated.issueNumber)]; break;
    case 'commit_list': args = [
      String(validated.limit ?? 30),
      (validated.sha as string) ?? '',
      (validated.path as string) ?? '',
      (validated.since as string) ?? '',
      (validated.until as string) ?? ''
    ]; break;
    case 'compare': args = [validated.base as string, validated.head as string, String(validated.limit ?? 100)]; break;
    case 'release_list': args = [String(validated.limit ?? 20)]; break;
    case 'tag_list': args = [String(validated.limit ?? 30)]; break;
    case 'pr_reviews': args = [String(validated.prNumber)]; break;
    case 'ref_get': args = [validated.ref as string]; break;
    case 'repository_info': args = [(validated.sha as string | undefined) ?? '']; break;
    case 'commit_status_get': args = [validated.sha as string, String(validated.limit ?? 100)]; break;
    case 'check_runs_list': args = [validated.sha as string, String(validated.limit ?? 100), (validated.checkName as string) ?? '']; break;
    case 'workflow_runs_list': args = [
      String(validated.limit ?? 20),
      validated.workflow === undefined ? '' : String(validated.workflow),
      (validated.headSha as string) ?? '',
      (validated.branch as string) ?? '',
      (validated.event as string) ?? '',
      (validated.status as string) ?? ''
    ]; break;
    case 'workflow_run_view': args = [String(validated.runId), String(validated.limit ?? 100)]; break;
    case 'commit_status_create': args = [
      validated.sha as string,
      validated.state as string,
      validated.context as string,
      (validated.description as string) ?? '',
      (validated.targetUrl as string) ?? ''
    ]; break;
    case 'check_run_create': args = [
      validated.sha as string,
      validated.name as string,
      validated.status as string,
      (validated.conclusion as string) ?? '',
      (validated.externalId as string) ?? '',
      (validated.title as string) ?? '',
      (validated.summary as string) ?? ''
    ]; break;
    case 'check_run_update': args = [
      String(validated.checkRunId),
      (validated.status as string) ?? '',
      (validated.conclusion as string) ?? '',
      (validated.title as string) ?? '',
      (validated.summary as string) ?? ''
    ]; break;
    case 'workflow_dispatch': args = [
      String(validated.workflow),
      validated.ref as string,
      JSON.stringify(validated.inputs ?? {})
    ]; break;
    case 'workflow_run_rerun_failed': args = [String(validated.runId)]; break;
    case 'issue_create': args = [
      validated.title as string,
      (validated.body as string) ?? '',
      ((validated.labels as string[]) ?? []).join(','),
      ((validated.assignees as string[]) ?? []).join(',')
    ]; break;
    case 'issue_comment': args = [String(validated.issueNumber), validated.body as string]; break;
    case 'issue_comment_update': args = [String(validated.commentId), validated.body as string]; break;
    case 'label_create': args = [validated.name as string, (validated.color as string) ?? '0E8A16', (validated.description as string) ?? '']; break;
    case 'issue_labels_add': args = [String(validated.issueNumber), (validated.labels as string[]).join(','), String(validated.createMissing ?? true)]; break;
    case 'issue_labels_remove': args = [String(validated.issueNumber), validated.label as string]; break;
    case 'issue_update': args = [String(validated.issueNumber), (validated.title as string) ?? '', (validated.body as string) ?? '', (validated.state as string) ?? '', (validated.stateReason as string) ?? '']; break;
    case 'issue_publish': args = [
      String(validated.issueNumber),
      (validated.comment as string) ?? '',
      ((validated.addLabels as string[]) ?? []).join(','),
      ((validated.removeLabels as string[]) ?? []).join(','),
      String(validated.createMissingLabels ?? true)
    ]; break;
  }
  return args;
}
