import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  HarnessError, MetadataRunnerRequestSchema, ModelCatalogRefreshResultSchema, ModelCatalogSearchResultSchema,
  ModelProfileValidateResultSchema, TOOL_SCHEMA_BY_NAME, listModelProviders, qualifiedToolName,
  type AgentModelPricing, type AgentModelProfileInput, type AgentModelProfileMetadata, type AgentModelProfileUpdateInput,
  type GitHubStatusResult,
  type MetadataRunnerRequest, type ModelCatalogPriceRef, type ModelConnectionVerifyInput, type ModelProfileCreateToolInput,
  type ModelProfileEscalation, type ModelProfileUpdateToolInput, type ModelProviderKind, type ModelProfileValidateInput,
  type ModelProfileValidateResult, type ModelSpendSummaryToolResult, type ModelToolOperation, type RunnerConfig,
  type RunnerPrincipalSelector, type RunnerResponse,
  type ProjectKnowledgeSuggestion, type ProjectKnowledgeSuggestionReviewInput
} from '@cloud-harness/contracts';
import { ArtifactStoreError, type ArtifactStore } from './artifact-store.js';
import type { GitHubBindingService } from './github-binding-service.js';
import { CONTENTS_PERMISSION_MISSING_REASON, type GitHubInstallationRecord, type GitHubInstallationStore } from './github-installation-store.js';
import { githubUserAuthorizationView } from './github-user-authorization-service.js';
import type { McpGatewayStoredHeader } from './mcp-gateway-store.js';
import { McpOAuthStoreError } from './mcp-oauth-store.js';
import type { MetadataStore } from './metadata-store.js';
import { readSkillArchive } from './skill-archive.js';
import { SkillExtensionService } from './skill-extension-service.js';
import { SkillRegistryError, skillSlugConflictMessage, type PrivilegeGrantRecord, type StateStore } from './state-store.js';
import { classifySkillPublishFailure, type SkillPublishFailure } from './skill-publish-failure.js';
import { compareSemver, isSemver, parseSkillVersion, trustedSkillVersion } from './skill-version.js';
import { IntegrationCredentialError, IntegrationCredentialRepository } from './integration-credential-repository.js';
import type { SecretKeyring } from './secret-keyring.js';
import { FITS_THRESHOLD, GATE_THRESHOLD, TYPESAFE_DEFAULT_ENDPOINT, TYPESAFE_DEFAULT_MODEL } from './typesafe-questions.js';

type SkillImportJobRecord = NonNullable<ReturnType<StateStore['getSkillImportJob']>>;

function parseJobJson(value: string | null): unknown {
  if (value === null) return null;
  try { return JSON.parse(value) as unknown; } catch { return null; }
}

/**
 * The row keeps progress and result as JSON text; callers read them as objects under the names the
 * dashboard projection allows, so a stored column name never decides what the operator can see. Only a
 * succeeded job exposes its result: a failed job's result holds the raw error text, and the operator gets
 * the error code instead, as every other runner failure reaches the browser.
 */
function skillImportJobView(job: SkillImportJobRecord): Record<string, unknown> {
  const { progressJson, resultJson, ...rest } = job;
  return { ...rest, progress: parseJobJson(progressJson), result: job.state === 'succeeded' ? parseJobJson(resultJson) : null };
}

/**
 * The version a revision should carry. An explicit contract value wins because the operator chose it
 * deliberately; otherwise the document's own declaration is used. A malformed declaration is refused
 * rather than stored, because a version that cannot be parsed could never be compared for drift.
 */
function resolveSkillVersion(instructions: string, explicit?: string): string | null {
  const declared = parseSkillVersion(instructions);
  if (declared !== undefined && !isSemver(declared)) {
    throw new HarnessError('INVALID_INPUT', `metadata.version "${declared}" is not a semantic version`, 400, false);
  }
  return explicit ?? declared ?? null;
}

/**
 * Advisory text when a revision does not advance the declared version. This is deliberately not a
 * rejection: keeping a version is a legitimate operator choice, so drift only ever warns.
 */
/** An installation without Contents is listed with the reason its repositories carry no grant. */
function withContentsReason(record: GitHubInstallationRecord) {
  return record.contents === 'none' ? { ...record, contentsReason: CONTENTS_PERMISSION_MISSING_REASON } : record;
}

function skillVersionDriftWarning(previous: string | null, next: string | null): string | undefined {
  if (previous === null || next === null || compareSemver(next, previous) > 0) return undefined;
  return `declared version ${next} does not advance the current revision's ${previous}`;
}
import { TypesafeSkillSuggester, type RosterEntry } from './typesafe-skill-suggester.js';
import type { DecisionPlane } from './decision-plane/decision-plane.js';
import { providerCredentialSecrets } from './decision-plane/runner-decision-plane.js';
import { rerankTools } from './decision-plane/tool-router.js';
import { selectTests } from './decision-plane/test-selection.js';
import { TOOLKIT_CATALOG } from './toolkit-service.js';
import { diffRevisionText, formatRevisionDiff } from './revision-diff.js';
import { fetchRegistrySearch } from './adapters/registry-search.js';
import { parseSkillsShSearchResults } from './adapters/skills-sh-adapter.js';
import { parseSkillXSearchResults } from './adapters/skillx-adapter.js';

/** A revision's content is prose, so the read is bounded rather than trusting the file size. */
const MAX_REVISION_BYTES = 262_144;
import { resolveWorkspaceSkills, type SkillCandidate, type SkillTier } from './skill-resolver.js';
import type { WorkspaceService } from './workspace-service.js';
import type {
  ModelProfileStateRepository, ProfileChangeRecorder, DefaultProfileChangeRecorder, ProfileRevisionOptions, ProfileRevisionPlan
} from './model-profile-state-repository.js';
import {
  customUpstreamBound, profileAuditDetails, profileChangeRefusedDetails, profileEscalations, type ModelChangeActor
} from './model-profile-guard.js';
import { ModelToolIdempotencyStore, modelToolFingerprint } from './model-tool-idempotency.js';
import { ProfileChangeRefusal, modelToolResult, ownerApprovalRequired } from './model-tool-operations.js';
import type { RuntimeAccountService } from './runtime-account-service.js';
import { ModelCatalogService, type CachedModelCapabilities } from './model-catalog/model-catalog-service.js';
import { reviewPricing, savedPriceProvenance } from './model-catalog/pricing-review.js';
import { createProviderHttpClient, type ProviderHttpClient } from './model-provider-http.js';
import { ModelConnectionVerifier } from './model-verification/model-connection-verifier.js';
import type { AgentGatewayControl } from './agent-gateway-control.js';
import { ModelSpendLedger, type ModelSpendPolicyHooks } from './model-spend-ledger.js';
import { packageApprovalUnavailable } from './config.js';
import {
  PACKAGE_HISTORY_DEPTH, PackageStore, packageApplyView, packagePlanSummary,
  type PackageApplyRecord, type PackagePlanRecord, type PackageReleaseRecord
} from './package-store.js';
import { recordActivationRequest, resolveActivationRequests } from './approval-feed/activation-requests.js';

export class DashboardControlService {
  private connectionVerifier?: ModelConnectionVerifier;
  private diagnosticLog?: (record: Record<string, unknown>) => void;

  constructor(
    private readonly config: RunnerConfig,
    private readonly principals: StateStore,
    private readonly metadata: MetadataStore,
    private readonly artifacts: ArtifactStore,
    private readonly workspaces: WorkspaceService,
    private readonly githubInstallations?: GitHubInstallationStore,
    private readonly githubBinding?: GitHubBindingService,
    private readonly modelProfiles?: ModelProfileStateRepository,
    private readonly gatewayControl?: AgentGatewayControl,
    private readonly keyring?: SecretKeyring,
    private readonly decisionPlane?: DecisionPlane,
    private readonly providerHttp?: ProviderHttpClient,
    private spendLedger?: ModelSpendLedger
  ) {}

  private runtimeAccounts?: RuntimeAccountService;

  /** Binds the runtime account surface; absent (no agents or no model credential store) answers UNAVAILABLE. */
  useRuntimeAccounts(service: RuntimeAccountService): void {
    this.runtimeAccounts = service;
  }

  private accounts(): RuntimeAccountService {
    if (!this.runtimeAccounts) throw new HarnessError('UNAVAILABLE', 'runtime accounts need agents and the model credential store (SECRET_KEYRING or SECRET_KEYRING_FILE) on this runner', 503, false);
    return this.runtimeAccounts;
  }

  /** Receives failures the service reports as a result rather than throws, so they still reach the runner log. */
  useDiagnosticLog(log: (record: Record<string, unknown>) => void): void {
    this.diagnosticLog = log;
  }

  /**
   * Runs one import to completion and records every transition on the job row, because that row is what
   * survives a restart. An import of a skill that is already present adds a revision rather than
   * replacing the source, so a launch that pinned the previous revision keeps resolving to the bytes it
   * verified. A failure is recorded rather than thrown: the caller already holds the job id and there is
   * no request left for the error to answer.
   */
  /**
   * A job row outlives the process that wrote it, which is the point of the table, but a job left in
   * `running` when the runner stopped would never reach a terminal state on its own. Startup turns those
   * into failures, so the dashboard reports an interrupted import instead of a spinner that never ends.
   */
  reconcileInterruptedImports(): number {
    const interrupted = this.principals.listInterruptedSkillImportJobs();
    for (const job of interrupted) {
      this.principals.advanceSkillImportJob({
        ownerId: job.ownerId,
        id: job.id,
        state: 'failed',
        errorCode: 'INTERRUPTED',
        resultJson: JSON.stringify({ message: 'the runner restarted while this import was in flight' })
      });
    }
    return interrupted.length;
  }

  private async runSkillImport(
    ownerId: string,
    jobId: string,
    input: { sourceKind: 'skills-sh' | 'skillx' | 'git'; sourceRef: string; ref?: string | undefined; subdirectory?: string | undefined }
  ): Promise<void> {
    try {
      // Each step is written only while the job is still active, so a cancel stops the work at the next
      // step instead of leaving the worker to publish a skill and then trip over the terminal row.
      if (!this.principals.advanceSkillImportJob({
        ownerId, id: jobId, state: 'running', progressJson: JSON.stringify({ phase: 'acquiring' }), whileActive: true
      })) return;
      if (input.sourceKind === 'git') {
        throw new HarnessError('INVALID_INPUT', 'this path acquires from a registry, so a git source is not supported here', 400, false);
      }
      const acquired = await this.workspaces.toolkitService.importSkillPackage(ownerId, {
        sourceKind: input.sourceKind,
        sourceRef: input.sourceRef,
        ...(input.ref ? { ref: input.ref } : {}),
        ...(input.subdirectory ? { subdirectory: input.subdirectory } : {})
      });
      const first = acquired.skills[0];
      if (!first) {
        throw new HarnessError('NOT_FOUND', `${input.sourceRef} resolved to no skills`, 404, false);
      }
      if (!this.principals.advanceSkillImportJob({
        ownerId, id: jobId, state: 'running', whileActive: true,
        progressJson: JSON.stringify({ phase: 'publishing', skills: acquired.skills.length, resolvedRevision: acquired.resolvedRevision })
      })) return;
      const slug = first.name.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120) || 'imported-skill';
      const existing = this.principals.listSkillSources(ownerId, { limit: 200 })
        .find((skill) => skill !== undefined && skill.slug === slug);
      const revisionId = existing
        ? this.principals.addSkillRevision({
          ownerId,
          skillSourceId: existing.id,
          bundleSha256: acquired.bundleSha256,
          contentSha256: first.contentSha256,
          hasExecutableAssets: acquired.hasExecutableAssets,
          origin: 'import'
        })
        : this.principals.createSkillSource({
          ownerId,
          slug,
          displayName: first.name,
          kind: 'owner',
          provider: input.sourceKind,
          description: '',
          revision: {
            bundleSha256: acquired.bundleSha256,
            contentSha256: first.contentSha256,
            hasExecutableAssets: acquired.hasExecutableAssets,
            origin: 'import'
          }
        }).revisionId;
      this.principals.advanceSkillImportJob({
        ownerId, id: jobId, state: 'succeeded', skillRevisionId: revisionId, whileActive: true,
        resultJson: JSON.stringify({
          slug,
          resolvedRevision: acquired.resolvedRevision,
          skills: acquired.skills.map((skill) => skill.name)
        })
      });
    } catch (error) {
      this.principals.advanceSkillImportJob({
        ownerId, id: jobId, state: 'failed', whileActive: true,
        errorCode: error instanceof HarnessError ? error.code : 'INTERNAL_ERROR',
        resultJson: JSON.stringify({ message: error instanceof Error ? error.message : 'import failed' })
      });
    }
  }

  /**
   * A provider that fails is reported as a warning rather than as zero results, because an empty list is
   * a claim about a catalogue while a failure is a claim about the request. Each lookup is isolated so
   * that one unreachable provider cannot hide the local results or the other provider's hits.
   */
  private async searchRemoteRegistries(
    requested: Array<'local' | 'skills-sh' | 'skillx'>,
    query: string,
    limit: number
  ): Promise<Array<{ provider: string; status: string; warning?: string; count: number; results: unknown[] }>> {
    return await Promise.all(requested.filter((provider) => provider !== 'local').map(async (provider) => {
      const base = provider === 'skills-sh' ? 'https://skills.sh' : 'https://skillx.sh';
      try {
        const payload = await fetchRegistrySearch(`${base}/api/search?q=${encodeURIComponent(query)}`, globalThis.fetch);
        const results = provider === 'skills-sh'
          ? parseSkillsShSearchResults(payload, limit)
          : parseSkillXSearchResults(payload, limit);
        return { provider, status: 'ok', count: results.length, results };
      } catch (error) {
        return {
          provider,
          status: 'unavailable',
          warning: error instanceof Error ? error.message : String(error),
          count: 0,
          results: []
        };
      }
    }));
  }

  /**
   * from the secret snapshot, while a provider credential lives in the model credential tables and would
   * otherwise never be redacted. The enumeration is deliberately not wrapped in a catch: if it cannot be
   * read, redaction cannot be complete, and the engine must fail closed rather than send.
   */
  private suggester(ownerId: string, workspaceId: string, apiKey: string): TypesafeSkillSuggester {
    return new TypesafeSkillSuggester({
      apiKey: () => apiKey,
      enabled: () => this.config.typesafeEgress !== 'off',
      secrets: () => ({
        ...this.workspaces.redactionSecrets(workspaceId),
        ...this.providerCredentialSecrets(ownerId)
      })
    });
  }

  private providerCredentialSecrets(ownerId: string): Record<string, string> {
    return providerCredentialSecrets(this.modelProfiles, ownerId);
  }

  /**
   * The content a revision pinned, read from the bundle it names in the cache.
   *
   * A bundle holds its skills under `skills/<name>`, so the known layouts are tried in order. The check
   * is `isFile()` rather than existence on purpose: a Docker mount point can leave a directory where a
   * file is expected, and reading it would raise rather than fall through to the next layout.
   */
  private readRevisionText(ownerId: string, bundleSha256: string, slug: string | undefined): string | undefined {
    const bundlePath = this.workspaces.toolkitCacheManager.bundlePath(ownerId, bundleSha256);
    const candidates = [
      ...(slug ? [join(bundlePath, 'skills', slug, 'SKILL.md'), join(bundlePath, slug, 'SKILL.md')] : []),
      join(bundlePath, 'SKILL.md')
    ];
    for (const candidate of candidates) {
      try {
        const stats = statSync(candidate);
        if (stats.isFile() && stats.size <= MAX_REVISION_BYTES) return readFileSync(candidate, 'utf8');
      } catch { /* try the next known layout */ }
    }
    return undefined;
  }

  private integrationCredentialRepository?: IntegrationCredentialRepository;
  private skillExtensionService?: SkillExtensionService;

  /**
   * Serves built-in skills and the calling principal's own owner skills through the skills extension,
   * plus, for a request bound to one of the principal's open workspaces, that workspace's workspace and
   * repository skills read from its checkout.
   */
  private skillExtension(): SkillExtensionService {
    this.skillExtensionService ??= new SkillExtensionService({
      builtinSkillsRoot: this.config.builtinSkillsRoot,
      store: this.principals,
      bundlePath: (ownerId, bundleSha256) => this.workspaces.toolkitCacheManager.bundlePath(ownerId, bundleSha256),
      checkoutRoot: (ownerId, workspaceId) => this.workspaces.readableCheckoutRoot(ownerId, workspaceId)
    });
    return this.skillExtensionService;
  }

  /**
   * Integration credentials are stored with the same keyring the provider credentials use, so a runner
   * without a keyring cannot store or read one, and says so rather than failing at the call site.
   */
  private integrationCredentials(): IntegrationCredentialRepository {
    if (!this.keyring) {
      throw new HarnessError('UNAVAILABLE', 'the secret keyring is unavailable, so integration credentials cannot be read or written', 503, true);
    }
    this.integrationCredentialRepository ??= new IntegrationCredentialRepository(this.metadata.database, this.keyring);
    return this.integrationCredentialRepository;
  }
  /**
   * The owner's decision on a post-run knowledge suggestion. Accepting stores it as a
   * project-scoped, owner-controlled knowledge item (optionally edited first), of kind `note` unless
   * the owner picks another, so it stays apart from hand-written runbooks; later agents of
   * the project receive it; dismissing only closes it. A decided suggestion cannot be decided again.
   */
  private reviewKnowledgeSuggestion(principalId: string, input: ProjectKnowledgeSuggestionReviewInput): ProjectKnowledgeSuggestion {
    const suggestion = this.metadata.projectDefaults.suggestion(principalId, input.suggestionId);
    if (!suggestion) throw new HarnessError('NOT_FOUND', 'knowledge suggestion not found', 404, false);
    if (suggestion.status !== 'pending') throw new HarnessError('CONFLICT', `knowledge suggestion is already ${suggestion.status}`, 409, false);
    if (input.decision === 'dismiss') {
      const dismissed = this.metadata.projectDefaults.decideSuggestion(principalId, suggestion.suggestionId, 'dismissed', null);
      if (!dismissed) throw new HarnessError('CONFLICT', 'knowledge suggestion was decided concurrently', 409, false);
      this.metadata.recordAudit(principalId, 'project.knowledge_suggestion_dismissed', 'project', suggestion.projectId, 1, { trigger: suggestion.trigger });
      return dismissed;
    }
    const content = input.content ?? suggestion.content;
    const item = this.principals.knowledge.createItem({
      principalId,
      kind: input.kind ?? 'note',
      scope: 'project',
      projectId: suggestion.projectId,
      title: input.title ?? suggestion.title,
      content,
      tags: ['runbook', 'agent-trace', `trigger/${suggestion.trigger}`],
      provenance: {
        source: 'owner',
        trust: 'owner-controlled',
        mutableBy: 'owner',
        contentSha256: createHash('sha256').update(content).digest('hex'),
        discoveredAt: new Date().toISOString()
      }
    });
    const accepted = this.metadata.projectDefaults.decideSuggestion(principalId, suggestion.suggestionId, 'accepted', item.id);
    if (!accepted) {
      this.principals.knowledge.deleteItem({ principalId, id: item.id, expectedGeneration: item.generation });
      throw new HarnessError('CONFLICT', 'knowledge suggestion was decided concurrently', 409, false);
    }
    this.metadata.recordAudit(principalId, 'project.knowledge_suggestion_accepted', 'project', suggestion.projectId, 1, { trigger: suggestion.trigger, knowledgeItemId: item.id });
    return accepted;
  }

  async execute(request: MetadataRunnerRequest, options: { budgetMs?: number | undefined } = {}): Promise<RunnerResponse> {
    const parsed = MetadataRunnerRequestSchema.parse(request);
    const principalId = this.principals.resolvePrincipal(parsed.principal);
    try {
      switch (parsed.operation) {
        case 'project_list': return ok('Projects listed', { projects: this.metadata.listProjects(principalId) });
        case 'project_create': return mutation('Project created', this.metadata.createProject(principalId, parsed.input.name, 0));
        case 'project_update': return mutation('Project updated', this.metadata.updateProject(principalId, parsed.input.projectId, parsed.input.expectedGeneration, parsed.input.name));
        case 'project_delete': return mutation('Project deleted', this.metadata.deleteProject(principalId, parsed.input.projectId, parsed.input.expectedGeneration));
        case 'project_defaults_get': return ok('Project defaults read', required(this.metadata.projectDefaults.get(principalId, parsed.input.projectId), 'project not found'));
        case 'project_defaults_set': {
          // A project may offer only a recipe the owner approved, pinned to the digest of that approval.
          for (const recipe of parsed.input.defaults?.recipes ?? []) {
            if (!this.workspaces.taskRecipeApproved(principalId, recipe.repository, recipe.name, recipe.manifestDigest)) {
              throw new HarnessError('INVALID_INPUT', `the ${recipe.name} recipe of ${recipe.repository} is not approved for that manifest digest; approve it under Agent policies, then pick it again`, 400, false);
            }
          }
          const result = this.metadata.setProjectDefaults(
            principalId, parsed.input.projectId, parsed.input.expectedGeneration, parsed.input.defaults, parsed.input.confirmEnvironmentInjection === true
          );
          if (result === 'environment_confirmation_required') {
            throw new HarnessError('INVALID_INPUT', 'pinning an environment injects its secrets into every workspace opened from this project; confirm it with confirmEnvironmentInjection', 400, false);
          }
          if (result === 'not_found') throw new HarnessError('NOT_FOUND', 'project not found', 404, false);
          if (result === 'environment_not_in_project') throw new HarnessError('INVALID_INPUT', 'the pinned environment must be an active environment of this project', 400, false);
          return mutation('Project defaults saved', result);
        }
        case 'project_knowledge_suggestion_list': return ok('Knowledge suggestions listed', {
          suggestions: required(this.metadata.projectDefaults.listSuggestions(principalId, parsed.input.projectId, parsed.input.status), 'project not found')
        });
        case 'project_knowledge_suggestion_review': return ok('Knowledge suggestion reviewed', this.reviewKnowledgeSuggestion(principalId, parsed.input));
        case 'environment_list': return ok('Environments listed', { environments: this.metadata.listEnvironments(principalId, parsed.input.projectId) });
        case 'environment_create': return mutation('Environment created', this.metadata.createEnvironment(principalId, parsed.input.projectId, parsed.input.name, 0));
        case 'environment_update': return mutation('Environment updated', this.metadata.updateEnvironment(principalId, parsed.input.environmentId, parsed.input.expectedGeneration, parsed.input.name));
        case 'environment_delete': return mutation('Environment deleted', this.metadata.deleteEnvironment(principalId, parsed.input.environmentId, parsed.input.expectedGeneration));
        case 'secret_list': return ok('Secret references listed', {
          secrets: this.metadata.listSecretReferences(principalId, parsed.input.environmentId),
          readiness: this.metadata.secretReadiness()
        });
        case 'secret_create': return mutation('Secret reference created', this.secrets().create(principalId, parsed.input.environmentId, parsed.input.name, parsed.input.value, 0, parsed.input.description ?? null, parsed.input.purpose ?? 'runtime'));
        case 'secret_rotate': return mutation('Secret reference rotated', this.secrets().rotate(principalId, parsed.input.environmentId, parsed.input.name, parsed.input.value, parsed.input.expectedGeneration, parsed.input.description));
        case 'secret_update': return mutation('Secret reference updated', this.secrets().updateMetadata(principalId, parsed.input.environmentId, parsed.input.name, parsed.input.description ?? null, parsed.input.expectedGeneration));
        case 'secret_delete': return mutation('Secret reference deleted', this.secrets().delete(principalId, parsed.input.environmentId, parsed.input.name, parsed.input.expectedGeneration));
        case 'secret_bulk_apply': return ok('Secrets bulk applied', { secrets: this.secrets().bulkApply(principalId, parsed.input.environmentId, parsed.input.items) });
        case 'global_secret_list': return ok('Global secrets listed', {
          secrets: this.metadata.listGlobalSecrets(principalId),
          readiness: this.metadata.secretReadiness()
        });
        case 'global_secret_create': return mutation('Global secret created', this.secrets().globalCreate(principalId, parsed.input.name, parsed.input.value, 0, parsed.input.description ?? null, parsed.input.purpose ?? 'runtime'));
        case 'global_secret_rotate': return mutation('Global secret rotated', this.secrets().globalRotate(principalId, parsed.input.name, parsed.input.value, parsed.input.expectedGeneration, parsed.input.description));
        case 'global_secret_update': return mutation('Global secret updated', this.secrets().globalUpdateMetadata(principalId, parsed.input.name, parsed.input.description ?? null, parsed.input.expectedGeneration));
        case 'global_secret_delete': return mutation('Global secret deleted', this.secrets().globalDelete(principalId, parsed.input.name, parsed.input.expectedGeneration));
        case 'global_secret_bulk_apply': return ok('Global secrets bulk applied', { secrets: this.secrets().globalBulkApply(principalId, parsed.input.items) });
        case 'audit_list': {
          const events = this.metadata.listAudit(principalId, parsed.input.limit, parsed.input.cursor);
          return ok('Audit events listed', { events }, events.length === parsed.input.limit ? events.at(-1)?.id : undefined);
        }
        case 'artifact_list': {
          const page = this.artifacts.list(principalId, {
            limit: parsed.input.limit, ...(parsed.input.cursor ? { cursor: parsed.input.cursor } : {})
          });
          return ok('Artifacts listed', { artifacts: page.artifacts }, page.cursor);
        }
        case 'artifact_snapshot': {
          const provenance = {
            ...(parsed.input.projectId ? { projectId: parsed.input.projectId } : {}),
            ...(parsed.input.environmentId ? { environmentId: parsed.input.environmentId } : {})
          };
          if (!this.metadata.validateArtifactProvenance(principalId, provenance)) {
            throw new HarnessError('NOT_FOUND', 'artifact provenance is unavailable', 404, false);
          }
          const source = await this.workspaces.readArtifactSource(parsed.principal, parsed.input);
          const created = this.artifacts.create(source.ownerId, {
            logicalName: parsed.input.logicalName, content: source.content, workspaceId: parsed.input.workspaceId,
            ...(parsed.input.projectId ? { projectId: parsed.input.projectId } : {}),
            ...(parsed.input.environmentId ? { environmentId: parsed.input.environmentId } : {}),
            ...(parsed.input.retentionSeconds ? { retentionMs: parsed.input.retentionSeconds * 1_000 } : {})
          }, (database, _owner, artifact) => {
            if (!this.metadata.validateArtifactProvenance(principalId, provenance)) {
              throw new HarnessError('NOT_FOUND', 'artifact provenance is unavailable', 404, false);
            }
            this.metadata.recordAuditInTransaction(
              database, principalId, 'artifact.created', 'artifact', artifact.artifactId,
              artifact.generation, { sizeBytes: artifact.sizeBytes }
            );
          });
          return ok('Artifact snapshot created', created);
        }
        case 'artifact_read': {
          const chunk = this.artifacts.read(principalId, parsed.input);
          return ok('Artifact read', chunk, chunk.eof ? undefined : String(chunk.offset + chunk.bytesReturned));
        }
        case 'artifact_restore': {
          const restored = await this.workspaces.restoreArtifact(parsed.principal, parsed.input);
          return ok('Artifact restored to workspace', restored);
        }
        case 'artifact_delete': {
          const deleted = this.artifacts.delete(
            principalId, parsed.input.artifactId, parsed.input.expectedGeneration,
            (database, _owner, artifact) => this.metadata.recordAuditInTransaction(
              database, principalId, 'artifact.deleted', 'artifact', artifact.artifactId, artifact.generation
            )
          );
          return ok('Artifact deleted', deleted);
        }
        case 'github_status': return ok('GitHub authorization status', this.githubStatus(principalId));
        case 'github_setup_begin': return ok('GitHub setup started', this.beginGitHubSetup(principalId, parsed.input.expectedAccountId));
        case 'github_authorize_begin': {
          const github = this.config.githubApp;
          if (!github) throw new HarnessError('UNAVAILABLE', 'GitHub App setup is not configured', 503, false);
          const binding = this.requireGitHubBinding();
          const authorize = parsed.input;
          if (authorize.purpose === 'user') {
            return ok('GitHub user authorization started', binding.beginUserAuthorization({
              principalId, expectedAppId: github.appId, redirectUri: authorize.redirectUri, browserBinding: authorize.browserBinding
            }));
          }
          return ok('GitHub authorization started', binding.beginAuthorization({
            principalId, expectedAppId: github.appId, installationId: authorize.installationId,
            redirectUri: authorize.redirectUri, browserBinding: authorize.browserBinding,
            ...(authorize.setupState === undefined ? {} : { setupState: authorize.setupState })
          }));
        }
        case 'github_setup_complete': {
          const completion = await this.requireGitHubBinding().completeAuthorization(
            { principalId, ...parsed.input },
            (record, proof, replacedPrincipalId) => {
              this.metadata.recordAuditInTransaction(
                this.principals.database, principalId,
                replacedPrincipalId === undefined ? 'github.bound' : 'github.rebound', 'github_installation',
                record.installationId, record.generation,
                {
                  accountLogin: record.accountLogin, githubUser: proof.userLogin, relation: proof.relation,
                  ...(replacedPrincipalId === undefined ? {} : { replacedPrincipalId })
                }
              );
              // The previous holder lost the installation and its grants, so its own audit must say so
              // without naming the principal that took it over.
              if (replacedPrincipalId !== undefined) {
                this.metadata.recordAuditInTransaction(
                  this.principals.database, replacedPrincipalId, 'github.unbound', 'github_installation',
                  record.installationId, record.generation, { reason: 'rebound', accountLogin: record.accountLogin }
                );
              }
            },
            // The attempt is recorded with the installation and the error code only: the reason text
            // can name the GitHub account, and no token, code, or state reaches this entry. A refused
            // state has no trusted installation, so it records the stage instead and never the state.
            (installationId, error) => this.metadata.recordAudit(
              principalId, 'github.bind_refused', 'github_installation', installationId ?? 'state', 0,
              installationId === undefined ? { code: error.code, stage: 'state' } : { installationId, code: error.code }
            )
          );
          // `user` records `github.user_authorized` inside the store's own transaction, so the token pair
          // and its audit entry commit together; only a `bind` carries the hooks above.
          return ok(completion.purpose === 'user' ? 'GitHub user connected' : 'GitHub installation connected', this.githubStatus(principalId));
        }
        case 'github_reconcile': {
          await this.requireGitHubBinding().reconcile(
            principalId,
            (record) => this.metadata.recordAuditInTransaction(
              this.principals.database, principalId,
              record.status === 'uninstalled' ? 'github.uninstalled' : 'github.reconciled',
              'github_installation', record.installationId, record.generation, { status: record.status }
            ),
            parsed.input.installationId
          );
          return ok('GitHub authorization reconciled', this.githubStatus(principalId));
        }
        case 'github_disconnect': {
          this.requireGitHubBinding().disconnect(
            principalId,
            parsed.input.installationId,
            (record) => this.metadata.recordAuditInTransaction(
              this.principals.database, principalId, 'github.disconnected', 'github_installation',
              record.installationId, record.generation, { accountLogin: record.accountLogin }
            )
          );
          return ok('GitHub installation disconnected', this.githubStatus(principalId));
        }
        case 'github_user_disconnect': {
          // The store audits `github.user_disconnected` atomically with the state change.
          await this.requireGitHubBinding().disconnectUser(principalId);
          return ok('GitHub user disconnected', this.githubStatus(principalId));
        }
        case 'github_repository_list':
          return ok('GitHub repositories listed', await this.workspaces.repositoryLister.listing(principalId, { ...parsed.input, budgetMs: options.budgetMs }));
        case 'privilege_grant_list': {
          return ok('Privilege grants listed', {
            grants: this.principals.listPrivilegeGrants(principalId, parsed.input.workspaceId)
          });
        }
        case 'privilege_grant_approve': {
          const approvedGrant = this.decidePrivilegeGrant(principalId, parsed.input.grantId, 'approve');
          if (!approvedGrant) {
            throw new HarnessError('NOT_FOUND', 'privilege grant not found, expired, or already approved/consumed', 404, false);
          }
          return ok('Privilege grant approved', { grant: approvedGrant });
        }
        case 'privilege_grant_reject': {
          const rejectedGrant = this.decidePrivilegeGrant(principalId, parsed.input.grantId, 'deny');
          if (!rejectedGrant) {
            throw new HarnessError('NOT_FOUND', 'privilege grant not found or not in pending state', 404, false);
          }
          return ok('Privilege grant rejected', { grant: rejectedGrant });
        }
        case 'package_overview': return ok('Managed packages listed', this.packageOverview(principalId, await this.currentPackageImageId()));
        case 'package_plan_list': return ok('Package plans listed', this.packagePlanList(principalId));
        case 'package_plan_approve': {
          const plan = this.decidePackagePlan(principalId, parsed.input.planId, 'approve', parsed.input.planDigest);
          return ok('Package plan approved', { plan: this.packagePlanView(principalId, plan, Date.now()) });
        }
        case 'package_plan_reject': {
          const plan = this.decidePackagePlan(principalId, parsed.input.planId, 'deny');
          return ok('Package plan rejected', { plan: this.packagePlanView(principalId, plan, Date.now()) });
        }
        case 'package_rollback': {
          const { binding, replayed } = this.requirePackages().rollback({
            ownerId: principalId, bindingId: parsed.input.bindingId, releaseId: parsed.input.releaseId,
            expectedGeneration: parsed.input.expectedGeneration, actor: 'dashboard', now: Date.now(),
            releasePresent: (release) => this.packageReleasePresent(release)
          });
          return ok(replayed ? 'Package rollback already applied' : 'Package rolled back', {
            binding: {
              bindingId: binding.id, scope: binding.scope, ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
              ecosystem: binding.ecosystem, name: binding.packageName, generation: binding.generation, releaseId: binding.releaseId
            },
            replayed
          });
        }
        case 'package_remove': {
          this.requirePackages();
          const removed = await this.workspaces.packages.removeBinding(principalId, {
            bindingId: parsed.input.bindingId, expectedGeneration: parsed.input.expectedGeneration
          }, 'dashboard');
          return ok('Package uninstalled', removed);
        }
        case 'model_credential_list': return ok('Model provider credentials listed', { credentials: this.models().listCredentials(principalId) });
        case 'runtime_account_list': return ok('Runtime accounts listed', this.accounts().dashboardList(principalId));
        case 'runtime_account_create': return ok('Runtime account created', { account: this.accounts().create(principalId, parsed.input) });
        case 'runtime_account_revoke': return ok('Runtime account revoked', this.accounts().revoke(principalId, parsed.input));
        case 'runtime_account_delete': return ok('Runtime account deleted', this.accounts().delete(principalId, parsed.input));
        case 'runtime_account_signin_start': return ok('Native sign-in started', { signIn: await this.accounts().startSignIn(principalId, parsed.input) });
        case 'runtime_account_signin_status': return ok('Native sign-in read', { signIn: this.accounts().signInStatus(principalId, parsed.input) });
        case 'runtime_account_signin_cancel': return ok('Native sign-in cancelled', { signIn: this.accounts().cancelSignIn(principalId, parsed.input) });
        // Instance capabilities, not a principal's data: the same engines and switches for every caller.
        case 'agent_launch_options': return ok('Agent launch options read', await this.workspaces.agentLaunchOptions());
        case 'model_credential_create': {
          const created = this.models().createCredential(principalId, parsed.input);
          await this.syncGateway();
          return mutation('Model provider credential created', created);
        }
        case 'model_credential_rotate': {
          const rotated = this.models().rotateCredential(principalId, parsed.input.credentialId, parsed.input);
          await this.syncGateway();
          return mutation('Model provider credential rotated', rotated);
        }
        case 'model_credential_delete': {
          this.models().deleteCredential(principalId, parsed.input.credentialId, parsed.input.expectedGeneration);
          await this.syncGateway();
          return ok('Model provider credential deleted', { deleted: true });
        }
        case 'model_profile_list': return ok('Agent model profiles listed', { profiles: this.reviewedProfiles(principalId) });
        case 'model_profile_create': {
          const { input } = parsed;
          const created = this.verifier().attachDraftVerification(principalId, input.verificationRef, this.models().createProfile(principalId, input, {
            ...this.createRevisionOptions(principalId, input), record: this.profileRecorder(principalId, 'created', 'dashboard')
          }));
          await this.syncGateway();
          return mutation('Agent model profile created', created);
        }
        case 'model_profile_update': {
          const { input } = parsed;
          const updated = this.verifier().attachDraftVerification(principalId, input.verificationRef, this.models().updateProfile(principalId, input.profileId, input, {
            ...this.updateRevisionOptions(principalId, input), record: this.profileRecorder(principalId, 'updated', 'dashboard')
          }));
          await this.syncGateway();
          return mutation('Agent model profile updated', updated);
        }
        case 'model_profile_validate': return ok('Agent model profile validated', this.validateProfile(principalId, parsed.input));
        case 'model_default_profile_get': return ok('Default model profile read', this.models().getDefaultProfile(principalId));
        case 'model_default_profile_set': {
          const updated = this.models().setDefaultProfile(
            principalId, parsed.input.profileId, parsed.input.expectedGeneration, this.recordDefaultProfileChange(principalId)
          );
          return mutation(updated.profileId === null ? 'Default model profile cleared' : 'Default model profile set', updated);
        }
        case 'model_profile_activate': {
          const activated = this.models().activateProfile(
            principalId, parsed.input.profileId, parsed.input.expectedGeneration, this.profileRecorder(principalId, 'activated', 'dashboard')
          );
          await this.syncGateway();
          return mutation('Agent model profile activated', activated);
        }
        case 'model_profile_disable': {
          const disabled = this.models().disableProfile(
            principalId, parsed.input.profileId, parsed.input.expectedGeneration, this.profileRecorder(principalId, 'disabled', 'dashboard')
          );
          await this.syncGateway();
          return mutation('Agent model profile disabled', disabled);
        }
        case 'model_profile_delete': {
          this.models().deleteProfile(
            principalId, parsed.input.profileId, parsed.input.expectedGeneration, this.profileRecorder(principalId, 'deleted', 'dashboard'),
            this.recordDefaultProfileChange(principalId)
          );
          await this.syncGateway();
          return ok('Agent model profile deleted', { deleted: true });
        }
        case 'model_provider_list': return ok('Model providers listed', { providers: listModelProviders() });
        case 'model_catalog_search': return ok('Model catalog searched', ModelCatalogSearchResultSchema.parse(await this.catalog().search(principalId, parsed.input)));
        case 'model_catalog_refresh': return ok('Model catalog refreshed', ModelCatalogRefreshResultSchema.parse(await this.catalog().refresh(principalId, parsed.input)));
        case 'model_connection_verify': return ok('Model connection checked', await this.verifier().verify(principalId, parsed.input, 'dashboard'));
        case 'model_spend_summary': return ok('Model spend summarized', this.spendSummary(principalId));
        case 'model_spend_policy_list': return ok('Model spend policies listed', { policies: this.spend().listPolicies(principalId) });
        case 'model_spend_policy_set': return mutation('Model spend policy saved', this.spend().setPolicy(principalId, parsed.input, Date.now(), {
          // A policy can name only one of the principal's saved profiles when it is created.
          profileExists: (profileId) => this.modelProfiles?.getProfileRoute(principalId, profileId) !== undefined,
          record: this.recordSpendPolicyChange(principalId)
        }));
        case 'model_spend_policy_delete': return mutation('Model spend policy deleted', this.spend().deletePolicy(principalId, parsed.input, {
          record: this.recordSpendPolicyChange(principalId)
        }));
        case 'model_config_status': {
          let gatewaySynced = false;
          let gatewayBootId: string | null = null;
          let gatewayError: string | null = null;
          const control = this.gatewayControl;
          const models = this.models();
          if (control) {
            try {
              // One serialized section: query the gateway, build the whole-instance snapshot the
              // runner pushes, and repair a mismatch with one push. The expected digest comes from
              // a snapshot built after any earlier push landed, and a repair never overwrites a newer push.
              const sync = await control.syncSnapshot(() => models.getExportSnapshot(), {
                onlyIfMismatch: true,
                onQueried: (digest) => { gatewayBootId = digest.gatewayBootId; }
              });
              gatewayBootId = sync.gatewayBootId;
              gatewaySynced = sync.gatewayDigest === sync.expectedDigest;
            } catch (err) {
              gatewayError = err instanceof Error ? err.message : 'gateway unreachable';
            }
          }
          // Every push, from this service or the agent manager, is recorded on the shared control.
          const push = control?.snapshotPushState?.() ?? { lastSuccessAt: null, lastError: null };
          // Counted after the sync, so they describe the same state the expected digest does.
          const activeProfiles = models.listProfiles(principalId).filter((p) => p.status === 'ACTIVE').length;
          const activeCreds = models.listCredentials(principalId).filter((c) => c.status === 'ACTIVE').length;
          return ok('Model configuration status', {
            status: {
              gatewaySynced,
              gatewayBootId,
              lastSyncTime: push.lastSuccessAt,
              activeProfileCount: activeProfiles,
              activeCredentialCount: activeCreds,
              // Once the gateway's last applied snapshot matches, an earlier failed push is moot.
              error: gatewayError ?? (gatewaySynced ? null : push.lastError)
            }
          });
        }
        case 'knowledge_dashboard_list': {
          const { items, nextCursor } = this.principals.knowledge.listItems({
            principalId,
            ...(parsed.input.kind ? { kind: parsed.input.kind } : {}),
            ...(parsed.input.scope ? { scope: parsed.input.scope } : {}),
            ...(parsed.input.projectId ? { projectId: parsed.input.projectId } : {}),
            ...(parsed.input.journalType ? { journalType: parsed.input.journalType } : {}),
            ...(parsed.input.tags ? { tags: parsed.input.tags } : {}),
            ...(parsed.input.tagMatch ? { tagMatch: parsed.input.tagMatch } : {}),
            ...(parsed.input.limit ? { limit: parsed.input.limit } : {}),
            ...(parsed.input.cursor ? { cursor: parsed.input.cursor } : {})
          });
          return ok('Knowledge items listed', { items }, nextCursor);
        }
        case 'knowledge_dashboard_get': {
          const item = this.principals.knowledge.readItem({ principalId, id: parsed.input.id });
          if (!item) throw new HarnessError('NOT_FOUND', 'Knowledge item not found', 404, false);
          return ok('Knowledge item retrieved', item);
        }
        case 'knowledge_dashboard_create': {
          const item = this.principals.knowledge.createItem({
            principalId,
            kind: parsed.input.kind,
            scope: parsed.input.scope,
            projectId: parsed.input.projectId ?? null,
            workspaceId: parsed.input.workspaceId ?? null,
            title: parsed.input.title,
            content: parsed.input.content,
            journalType: parsed.input.journalType ?? null,
            occurredAt: parsed.input.occurredAt ?? null,
            tags: parsed.input.tags,
            retentionSeconds: parsed.input.retentionSeconds ?? null,
            expectedGeneration: parsed.input.expectedGeneration
          });
          return mutation('Knowledge item created', item);
        }
        case 'knowledge_dashboard_update': {
          const res = this.principals.knowledge.updateItem({
            principalId,
            id: parsed.input.id,
            expectedGeneration: parsed.input.expectedGeneration,
            ...(parsed.input.title ? { title: parsed.input.title } : {}),
            ...(parsed.input.content !== undefined ? { content: parsed.input.content } : {}),
            ...(parsed.input.journalType ? { journalType: parsed.input.journalType } : {}),
            ...(parsed.input.occurredAt !== undefined ? { occurredAt: parsed.input.occurredAt } : {}),
            ...(parsed.input.tags ? { tags: parsed.input.tags } : {}),
            ...(parsed.input.retentionSeconds !== undefined ? { retentionSeconds: parsed.input.retentionSeconds } : {})
          });
          if (!res.success) {
            throw new HarnessError('CONFLICT', 'Knowledge item generation conflict', 409, false);
          }
          return mutation('Knowledge item updated', res.item);
        }
        case 'knowledge_dashboard_delete': {
          const res = this.principals.knowledge.deleteItem({
            principalId,
            id: parsed.input.id,
            expectedGeneration: parsed.input.expectedGeneration
          });
          if (!res.success) {
            throw new HarnessError('CONFLICT', 'Knowledge item generation conflict', 409, false);
          }
          return ok('Knowledge item deleted', { deleted: true });
        }
        case 'knowledge_dashboard_search': {
          const { results, nextCursor } = this.principals.knowledge.searchItems({
            principalId,
            query: parsed.input.query,
            ...(parsed.input.kinds ? { kinds: parsed.input.kinds } : {}),
            ...(parsed.input.scope ? { scope: parsed.input.scope } : {}),
            ...(parsed.input.projectId ? { projectId: parsed.input.projectId } : {}),
            ...(parsed.input.journalType ? { journalType: parsed.input.journalType } : {}),
            ...(parsed.input.tags ? { tags: parsed.input.tags } : {}),
            ...(parsed.input.tagMatch ? { tagMatch: parsed.input.tagMatch } : {}),
            ...(parsed.input.limit ? { limit: parsed.input.limit } : {}),
            ...(parsed.input.cursor ? { cursor: parsed.input.cursor } : {})
          });
          return ok('Knowledge search results', { results }, nextCursor);
        }
        case 'knowledge_dashboard_graph': {
          const graph = this.principals.knowledge.getGraph({
            principalId,
            ...(parsed.input.rootId ? { rootId: parsed.input.rootId } : {}),
            ...(parsed.input.depth ? { depth: parsed.input.depth } : {}),
            ...(parsed.input.maxNodes ? { maxNodes: parsed.input.maxNodes } : {}),
            ...(parsed.input.kinds ? { kinds: parsed.input.kinds } : {}),
            ...(parsed.input.projectId ? { projectId: parsed.input.projectId } : {})
          });
          return ok('Knowledge graph retrieved', graph);
        }
        case 'knowledge_dashboard_link_create': {
          const link = this.principals.knowledge.createLink({
            principalId,
            sourceId: parsed.input.sourceId,
            targetId: parsed.input.targetId,
            relation: parsed.input.relation,
            expectedGeneration: parsed.input.expectedGeneration
          });
          return mutation('Knowledge link created', link);
        }
        case 'knowledge_dashboard_link_delete': {
          const unlinked = this.principals.knowledge.deleteLink({
            principalId,
            ...(parsed.input.linkId ? { linkId: parsed.input.linkId } : {}),
            ...(parsed.input.sourceId ? { sourceId: parsed.input.sourceId } : {}),
            ...(parsed.input.targetId ? { targetId: parsed.input.targetId } : {}),
            ...(parsed.input.relation ? { relation: parsed.input.relation } : {}),
            ...(parsed.input.expectedGeneration ? { expectedGeneration: parsed.input.expectedGeneration } : {})
          });
          return ok('Knowledge link deleted', { unlinked });
        }
        case 'knowledge_dashboard_migrate_memories': {
          const result = this.workspaces.migrateMemoriesToKnowledge(principalId, parsed.input);
          if (!result.dryRun) {
            this.metadata.recordAudit(principalId, 'knowledge.memories_migrated', 'principal', principalId, 1, {
              scanned: result.scanned, copied: result.copied, updated: result.updated, conflicts: result.conflicts.length
            });
          }
          return result.dryRun ? ok('Memory migration previewed', result) : mutation('Memories copied to knowledge', result);
        }
        case 'mcp_server_list': return ok('MCP servers listed', { servers: this.mcp().listServers(principalId) });
        case 'mcp_server_get': {
          const server = this.mcp().getServer(principalId, parsed.input.serverId);
          if (!server) throw new HarnessError('NOT_FOUND', 'MCP server not found', 404, false);
          return ok('MCP server retrieved', { server, tools: this.mcp().getServerTools(principalId, server.id) });
        }
        case 'mcp_server_create': return mutation('MCP server created', this.mcp().createServer(principalId, {
          name: parsed.input.name,
          description: parsed.input.description,
          transport: parsed.input.transport,
          endpoint: parsed.input.endpoint,
          headers: storedMcpHeaders(parsed.input.headers),
          ...(parsed.input.oauth ? { oauth: parsed.input.oauth } : {}),
          permissionDefault: parsed.input.permissionDefault,
          enabled: parsed.input.enabled
        }, 0));
        case 'mcp_server_update': return mutation('MCP server updated', this.mcp().updateServer(
          principalId, parsed.input.serverId, parsed.input.expectedGeneration, {
            ...(parsed.input.name !== undefined ? { name: parsed.input.name } : {}),
            ...(parsed.input.description !== undefined ? { description: parsed.input.description } : {}),
            ...(parsed.input.transport !== undefined ? { transport: parsed.input.transport } : {}),
            ...(parsed.input.endpoint !== undefined ? { endpoint: parsed.input.endpoint } : {}),
            ...(parsed.input.headers !== undefined ? { headers: storedMcpHeaders(parsed.input.headers) } : {}),
            ...(parsed.input.oauth !== undefined ? { oauth: parsed.input.oauth } : {}),
            ...(parsed.input.permissionDefault !== undefined ? { permissionDefault: parsed.input.permissionDefault } : {})
          }
        ));
        case 'mcp_server_delete': return mutation('MCP server deleted', this.mcp().deleteServer(
          principalId, parsed.input.serverId, parsed.input.expectedGeneration
        ));
        case 'mcp_server_set_enabled': return mutation(
          parsed.input.enabled ? 'MCP server enabled' : 'MCP server disabled',
          this.mcp().setEnabled(principalId, parsed.input.serverId, parsed.input.enabled, parsed.input.expectedGeneration)
        );
        case 'mcp_server_set_permissions': return mutation('MCP permissions updated', this.mcp().setPermissions(principalId, {
          serverId: parsed.input.serverId,
          permissionDefault: parsed.input.permissionDefault,
          tools: parsed.input.tools,
          expectedGeneration: parsed.input.expectedGeneration
        }));
        case 'mcp_server_replace_tools': {
          const tools = this.mcp().replaceTools(
            principalId, parsed.input.serverId, parsed.input.tools, parsed.input.cap, parsed.input.status
          );
          const server = this.mcp().getServer(principalId, parsed.input.serverId);
          if (!server) throw new HarnessError('NOT_FOUND', 'MCP server not found', 404, false);
          return ok('MCP tools replaced', { server, tools });
        }
        case 'mcp_server_connection_result': return mutation('MCP connection result recorded', this.mcp().recordConnectionResult(
          principalId, parsed.input.serverId, parsed.input.status, parsed.input.error
        ));
        case 'mcp_server_get_credentials': return this.mcpCredentials(principalId, parsed.input);
        case 'mcp_oauth_status': return ok('MCP OAuth status', { status: this.mcpOAuthStatus(principalId, parsed.input.serverId) });
        case 'mcp_oauth_flow_begin': {
          this.requireMcpOAuthServer(principalId, parsed.input.serverId);
          const begun = this.mcpOAuthCall(() => this.oauthStore().beginFlow(principalId, parsed.input.serverId, {
            stateHash: parsed.input.stateHash,
            expectedIssuer: parsed.input.expectedIssuer,
            scopes: parsed.input.scopes,
            blob: parsed.input.blob
          }));
          return ok('MCP OAuth flow started', begun);
        }
        case 'mcp_oauth_flow_consume': {
          const flow = this.mcpOAuthCall(() => this.oauthStore().consumeFlow(principalId, parsed.input.stateHash));
          // The server may have been deleted or OAuth disabled while the browser was away.
          this.requireMcpOAuthServer(principalId, flow.serverId);
          return ok('MCP OAuth flow consumed', flow);
        }
        case 'mcp_oauth_grant_load': {
          this.requireMcpOAuthServer(principalId, parsed.input.serverId);
          return ok('MCP OAuth grant', { grant: this.oauthStore().loadGrant(principalId, parsed.input.serverId) ?? null });
        }
        case 'mcp_oauth_grant_save': {
          this.requireMcpOAuthServer(principalId, parsed.input.serverId);
          const { serverId, ...grant } = parsed.input;
          const generation = this.mcpOAuthCall(() => this.oauthStore().saveGrant(principalId, serverId, grant));
          return ok('MCP OAuth grant saved', { generation });
        }
        case 'mcp_oauth_grant_mark': {
          this.requireMcpOAuthServer(principalId, parsed.input.serverId);
          const marked = this.oauthStore().markGrant(principalId, parsed.input.serverId, parsed.input.state, parsed.input.error);
          if (!marked) this.oauthStore().recordFailure(principalId, parsed.input.serverId, parsed.input.error ?? parsed.input.state);
          return ok('MCP OAuth state recorded', { marked });
        }
        case 'mcp_oauth_disconnect': {
          this.requireMcpOAuthServer(principalId, parsed.input.serverId);
          const grant = this.oauthStore().loadGrantIssuer(principalId, parsed.input.serverId);
          if (grant && parsed.input.revocation) this.oauthStore().recordRevocationAttempt(principalId, parsed.input.serverId, grant, parsed.input.revocation);
          return ok('MCP OAuth disconnected', { disconnected: this.oauthStore().disconnect(principalId, parsed.input.serverId) });
        }
        case 'mcp_gateway_catalog': return ok('MCP gateway catalog', this.mcp().catalog(principalId, {
          ...(parsed.input.serverId ? { serverId: parsed.input.serverId } : {}),
          ...(parsed.input.qualifiedName ? { qualifiedName: parsed.input.qualifiedName } : {})
        }));
        case 'mcp_gateway_trace_append': {
          const trace = this.mcp().appendTrace(principalId, {
            serverId: parsed.input.serverId,
            serverName: parsed.input.serverName,
            tool: parsed.input.tool,
            operation: parsed.input.operation,
            clientId: parsed.input.clientId,
            durationMs: parsed.input.durationMs,
            status: parsed.input.status,
            errorCode: parsed.input.errorCode,
            errorMessage: parsed.input.errorMessage,
            requestBytes: parsed.input.requestBytes,
            responseBytes: parsed.input.responseBytes,
            secrets: parsed.input.secrets
          }, parsed.input.maxRows);
          return ok('MCP trace recorded', { trace });
        }
        case 'mcp_gateway_trace_list': {
          const page = this.mcp().listTraces(principalId, {
            ...(parsed.input.serverId ? { serverId: parsed.input.serverId } : {}),
            limit: parsed.input.limit,
            ...(parsed.input.cursor ? { cursor: parsed.input.cursor } : {})
          });
          return ok('MCP traces listed', { traces: page.traces }, page.cursor);
        }
        case 'skill_list': return ok('Skills listed', { skills: this.principals.listSkillSources(principalId) });
        case 'skills_ext_list': {
          const page = await this.skillExtension().list(principalId, parsed.input);
          return ok('Skills listed', { skills: page.skills }, page.nextCursor);
        }
        case 'skills_ext_get': return ok('Skill read', await this.skillExtension().get(principalId, parsed.input));
        case 'skills_ext_read': return ok('Skill resource read', await this.skillExtension().read(principalId, parsed.input));
        case 'skill_get': return ok('Skill read', required(this.principals.getSkillSource(principalId, parsed.input.skillId), `Skill ${parsed.input.skillId} was not found`));
        case 'skill_revision_list': return ok('Skill revisions listed', { revisions: this.principals.listSkillRevisions(principalId, parsed.input.skillId, parsed.input.limit) });
        case 'skill_revision_get': return ok('Skill revision read', required(
          this.principals.getSkillRevision(principalId, parsed.input.skillId, parsed.input.revisionId),
          `Revision ${parsed.input.revisionId} was not found for this skill`
        ));
        case 'skill_usage': return ok('Skill usage listed', this.principals.listSkillUsage(principalId, parsed.input.skillId));
        case 'skill_search': {
          const needle = parsed.input.query.toLowerCase();
          const local = this.principals.listSkillSources(principalId, { limit: 200 })
            .filter((skill): skill is NonNullable<ReturnType<StateStore['getSkillSource']>> => skill !== undefined
              && (skill.slug.toLowerCase().includes(needle) || skill.displayName.toLowerCase().includes(needle)))
            .slice(0, parsed.input.limit);
          const providers = await this.searchRemoteRegistries(parsed.input.providers, parsed.input.query, parsed.input.limit);
          return ok('Skills searched', {
            local,
            // The per-provider summary deliberately carries no hits of its own, so the dashboard reads the
            // counts here and the hits from the flat list below without having to join the two.
            providers: providers.map((entry) => ({
              provider: entry.provider,
              status: entry.status,
              count: entry.count,
              ...(entry.warning ? { warning: entry.warning } : {})
            })),
            results: providers.flatMap((entry) => entry.results)
          });
        }
        case 'skill_set_list': return ok('Skill sets listed', { sets: this.principals.listSkillSets(principalId) });
        case 'skill_set_get': return ok('Skill set read', required(this.principals.getSkillSet(principalId, parsed.input.skillSetId), `Skill set ${parsed.input.skillSetId} was not found`));
        case 'skill_import_status': return ok('Import job read', skillImportJobView(required(this.principals.getSkillImportJob(principalId, parsed.input.jobId), `Import job ${parsed.input.jobId} was not found`)));
        case 'skill_import_start': {
          const jobId = this.principals.createSkillImportJob({
            ownerId: principalId,
            sourceKind: parsed.input.sourceKind,
            sourceRef: parsed.input.sourceRef
          });
          // The row is written before any work starts, so the caller gets an id it can poll and a restart
          // reports the job instead of losing it. The acquisition therefore runs detached: there is no
          // request left to fail, and every outcome is recorded as a state on that row.
          void this.runSkillImport(principalId, jobId, parsed.input);
          return mutation('Skill import started', skillImportJobView(required(
            this.principals.getSkillImportJob(principalId, jobId),
            `Import job ${jobId} was not found`
          )));
        }
        case 'skill_import_cancel': {
          const { jobId, expectedGeneration } = parsed.input;
          const cancelled = this.principals.cancelSkillImportJob(principalId, jobId, expectedGeneration);
          const job = required(this.principals.getSkillImportJob(principalId, jobId), `Import job ${jobId} was not found`);
          if (!cancelled) {
            // A finished job is reported as finished rather than rewritten into a state it never had; a job
            // that moved past the generation the operator read is stale, so they reload before deciding again.
            if (job.state !== 'queued' && job.state !== 'running') {
              throw new HarnessError('CONFLICT', `Import job ${job.id} is ${job.state} and cannot be cancelled`, 409, false);
            }
            throw new HarnessError('CONFLICT', `Import job ${job.id} is at generation ${job.generation}, not ${expectedGeneration}`, 409, false);
          }
          return mutation('Import job cancelled', skillImportJobView(job));
        }
        case 'skill_update': return mutation('Skill updated', this.principals.updateSkillMetadata({
          ownerId: principalId,
          id: parsed.input.skillId,
          expectedGeneration: parsed.input.expectedGeneration,
          ...(parsed.input.displayName === undefined ? {} : { displayName: parsed.input.displayName }),
          ...(parsed.input.description === undefined ? {} : { description: parsed.input.description }),
          ...(parsed.input.tags === undefined ? {} : { tags: parsed.input.tags })
        }));
        case 'skill_archive': return mutation('Skill archived', {
          skillId: parsed.input.skillId,
          ...this.principals.setSkillState(principalId, parsed.input.skillId, 'archived', parsed.input.expectedGeneration)
        });
        case 'skill_set_create': return mutation('Skill set created', {
          skillSetId: this.principals.createSkillSet({
            ownerId: principalId,
            name: parsed.input.name,
            description: parsed.input.description,
            items: parsed.input.items
          })
        });
        case 'skill_set_update': return mutation('Skill set updated', {
          skillSetId: parsed.input.skillSetId,
          ...this.principals.updateSkillSet({
            ownerId: principalId,
            id: parsed.input.skillSetId,
            expectedGeneration: parsed.input.expectedGeneration,
            ...(parsed.input.name === undefined ? {} : { name: parsed.input.name }),
            ...(parsed.input.description === undefined ? {} : { description: parsed.input.description }),
            ...(parsed.input.items === undefined ? {} : { items: parsed.input.items })
          })
        });
        case 'skill_set_delete':
          this.principals.deleteSkillSet(principalId, parsed.input.skillSetId, parsed.input.expectedGeneration);
          return ok('Skill set deleted', { skillSetId: parsed.input.skillSetId, deleted: true });
        case 'skill_bulk': {
          const state = parsed.input.action === 'enable' ? 'enabled' : parsed.input.action === 'disable' ? 'disabled' : 'archived';
          // Each skill is applied on its own so one stale or locked item reports a per-item failure
          // instead of discarding the work already done for the rest of the batch.
          const results = parsed.input.skillIds.map((skillId) => {
            try {
              this.principals.setSkillState(principalId, skillId, state, parsed.input.expectedGeneration);
              return { skillId, ok: true };
            } catch (error) {
              return { skillId, ok: false, error: error instanceof SkillRegistryError ? error.code : 'INTERNAL_ERROR' };
            }
          });
          return ok('Skills updated in bulk', { results });
        }
        case 'skill_create_custom': {
          try {
            const created = await this.createLibrarySkill(principalId, parsed.input.slug, {
              [`skills/${parsed.input.slug}/SKILL.md`]: parsed.input.instructions
            }, {
              displayName: parsed.input.displayName,
              description: parsed.input.description,
              tags: parsed.input.tags,
              // The bundle digest covers the whole tree; this digest is the authored instructions.
              contentSha256: createHash('sha256').update(parsed.input.instructions).digest('hex'),
              hasExecutableAssets: parsed.input.hasExecutableAssets,
              version: resolveSkillVersion(parsed.input.instructions, parsed.input.version)
            });
            return mutation('Custom skill created', created);
          } catch (error) {
            const failure = this.skillFailure('skill_create_custom', parsed.input.slug, error);
            throw new HarnessError(failure.code, failure.message, failure.status, false);
          }
        }
        case 'skill_archive_import': {
          // The whole archive is validated before anything is written, so a malformed archive cannot
          // leave a half-created library.
          const skills = readSkillArchive(Buffer.from(parsed.input.archiveBase64, 'base64'));

          const results: { slug: string; ok: boolean; skillId?: string; error?: string; message?: string }[] = [];
          for (const entry of skills) {
            // A skill over a per-skill bound is refused on its own rather than published without the
            // files that did not fit, and the message says which bound so the operator can fix it.
            if (entry.rejection !== undefined) {
              results.push({ slug: entry.slug, ok: false, error: 'LIMIT_EXCEEDED', message: entry.rejection });
              continue;
            }
            try {
              // The whole skill directory is published, so references, scripts, and assets survive the import.
              const created = await this.createLibrarySkill(principalId, entry.slug, Object.fromEntries(
                Object.entries(entry.files).map(([relative, bytes]) => [`skills/${entry.slug}/${relative}`, bytes])
              ), {
                displayName: entry.displayName,
                description: '',
                tags: [],
                contentSha256: createHash('sha256').update(entry.instructions).digest('hex'),
                hasExecutableAssets: entry.hasExecutableAssets,
                version: trustedSkillVersion(entry.instructions) ?? null
              });
              results.push({ slug: entry.slug, ok: true, skillId: created.sourceId });
            } catch (error) {
              // A failed entry is reported on its own row, so the entries that could be created stay created.
              const failure = this.skillFailure('skill_archive_import', entry.slug, error);
              results.push({ slug: entry.slug, ok: false, error: failure.code, message: failure.message });
            }
          }
          return mutation('Skills imported from the archive', { results });
        }
        case 'skill_set_preview': {
          const sources = this.principals.listSkillSources(principalId, { limit: 200 })
            .filter((skill): skill is NonNullable<ReturnType<StateStore['getSkillSource']>> => skill !== undefined);
          const byId = new Map(sources.map((skill) => [skill.id, skill]));
          const candidates: SkillCandidate[] = [];
          let generation = 0;

          for (const requested of parsed.input.skillSets) {
            const set = this.principals.getSkillSet(principalId, requested.skillSetId);
            if (!set) throw new HarnessError('NOT_FOUND', `Skill set ${requested.skillSetId} was not found`, 404, false);
            // A preview the operator never saw must not be acted on, so a set that moved since the
            // preview request is refused rather than resolved against the newer contents.
            if (set.generation !== requested.expectedGeneration) {
              throw new HarnessError('STALE_GENERATION', `Skill set ${requested.skillSetId} is at generation ${set.generation} but the preview expected ${requested.expectedGeneration}`, 409, false);
            }
            generation = Math.max(generation, set.generation);
            for (const item of set.items) {
              const source = byId.get(item.skillSourceId);
              // Launch refuses a member that is not enabled, so the preview says so instead of
              // presenting a selection the launch would then reject.
              if (source !== undefined && source.state !== 'enabled') {
                throw new HarnessError('CONFLICT', `Skill ${item.name} in skill set ${set.id} is ${source.state}; enable it or remove it from the set`, 409, false);
              }
              // A registry skill is installed into the owner tier, so its source kind is not its tier.
              const kind = source?.kind ?? 'owner';
              const tier: SkillTier = kind === 'registry' ? 'owner' : kind;
              const revision = this.principals.getSkillRevision(principalId, item.skillSourceId, item.revisionId);
              candidates.push({
                name: item.name,
                tier,
                sourceId: item.skillSourceId,
                revisionId: item.revisionId,
                // Two members agree when their pinned bytes do, as at launch; a revision whose row is
                // gone falls back to its id, so it still collides with any other revision.
                contentSha256: revision?.bundleSha256 ?? item.revisionId,
                ...(source?.state === undefined ? {} : { state: source.state })
              });
            }
          }

          const resolution = resolveWorkspaceSkills({ candidates, overrides: parsed.input.skillOverrides });
          return ok('Skill set preview', {
            generation,
            resolved: resolution.resolved,
            excluded: resolution.excluded,
            conflicts: resolution.conflicts
          });
        }
        case 'toolkit_registry_list':
          // The four fields this tab exists to show come from the records that actually hold them: cache state
          // and pinned commit from the cache entry, skill count from the lock item a workspace resolved, and
          // lock state from whether any live workspace still pins those bytes. Reading the catalogue table
          // instead, which holds none of the four, is what made every row a placeholder.
          return ok('Registry catalog listed', {
            entries: this.principals.listToolkitCacheEntries(principalId)
              .filter((entry) => parsed.input.provider === undefined || entry.sourceIdentity.includes(`:${parsed.input.provider}:`))
              .map((entry) => {
                const pins = this.principals.listOwnerToolkitPins(principalId)
                  .filter((pin) => pin.bundleSha256 === entry.bundleSha256);
                let skillCount = 0;
                for (const pin of pins) {
                  try {
                    const resolved = JSON.parse(pin.resolvedJson) as { skillsCount?: unknown };
                    if (typeof resolved.skillsCount === 'number') {
                      skillCount = resolved.skillsCount;
                      break;
                    }
                  } catch {
                    // A lock row that cannot be read contributes no count rather than failing the listing.
                  }
                }
                const [, provider = 'toolkit', ...rest] = entry.sourceIdentity.split(':');
                const slug = rest.join(':') || entry.sourceIdentity;
                return {
                  id: entry.cacheKey,
                  provider,
                  slug,
                  displayName: slug,
                  description: '',
                  fetchedAt: entry.lastUsedAt,
                  cacheState: entry.status,
                  pinnedCommit: entry.resolvedRevision,
                  skillCount,
                  lockState: pins.length > 0 ? 'locked' : 'unlocked'
                };
              }),
            // A preset is offered as something a launch could install, not as something the workspace can
            // already resolve. Listing it beside cached entries without that distinction would let a row
            // read as an available skill, which is the reading this field exists to prevent.
            presets: Object.values(TOOLKIT_CATALOG).map((preset) => ({
              id: preset.id,
              name: preset.name,
              description: preset.description,
              sourceUrl: preset.sourceUrl,
              license: preset.license,
              defaultRevision: preset.defaultRevision,
              supportedScopes: preset.supportedScopes,
              installable: true
            }))
          });
        case 'toolkit_registry_update': {
          // The catalogue entry is what the dashboard reads back, so an action is recorded on that entry
          // rather than returned as a claim about a store that was never written.
          this.principals.upsertSkillCatalogEntry({
            ownerId: principalId,
            provider: parsed.input.provider,
            slug: parsed.input.slug,
            displayName: parsed.input.slug,
            metadataJson: JSON.stringify({
              action: parsed.input.action,
              ...(parsed.input.revisionId ? { revisionId: parsed.input.revisionId } : {})
            })
          });
          return mutation('Registry entry updated', {
            provider: parsed.input.provider,
            slug: parsed.input.slug,
            action: parsed.input.action,
            ...(parsed.input.revisionId ? { revisionId: parsed.input.revisionId } : {})
          });
        }
        case 'toolkit_registry_refresh':
          // The catalogue this owner has recorded is what the dashboard shows, so a refresh reports that
          // set. Fetching a provider's whole catalogue is the import path's job, and returning entries this
          // operation did not fetch would be a claim it cannot back.
          return ok('Registry catalogue read', {
            entries: this.principals.listSkillCatalogEntries(principalId, parsed.input.provider)
          });
        case 'skill_restore': {
          const revision = required(
            this.principals.getSkillRevision(principalId, parsed.input.skillId, parsed.input.revisionId),
            `Revision ${parsed.input.revisionId} was not found for this skill`
          );
          // The bytes that revision pinned already exist, so a restore publishes a new immutable row
          // that points back at them instead of rewriting the revision it came from.
          const revisionId = this.principals.addSkillRevision({
            ownerId: principalId,
            skillSourceId: parsed.input.skillId,
            bundleSha256: revision.bundleSha256,
            contentSha256: revision.contentSha256,
            hasExecutableAssets: revision.hasExecutableAssets,
            origin: 'restore',
            parentRevisionId: revision.id,
            expectedGeneration: parsed.input.expectedGeneration
          });
          return mutation('Skill restored', { skillId: parsed.input.skillId, revisionId });
        }
        case 'skill_revision_fork': {
          const revision = required(
            this.principals.getSkillRevision(principalId, parsed.input.skillId, parsed.input.revisionId),
            `Revision ${parsed.input.revisionId} was not found for this skill`
          );
          const source = required(
            this.principals.getSkillSource(principalId, parsed.input.skillId),
            `Skill ${parsed.input.skillId} was not found`
          );
          // A fork is a new source that starts from the bytes the chosen revision pinned, so the two can
          // then diverge without either one rewriting the other's history.
          const created = this.principals.createSkillSource({
            ownerId: principalId,
            slug: parsed.input.slug,
            displayName: parsed.input.displayName,
            kind: 'owner',
            provider: 'custom',
            description: source.description,
            tags: source.tags,
            revision: {
              bundleSha256: revision.bundleSha256,
              contentSha256: revision.contentSha256,
              hasExecutableAssets: revision.hasExecutableAssets,
              origin: 'fork'
            }
          });
          return mutation('Skill forked', { ...created, forkedFrom: { skillId: source.id, revisionId: revision.id } });
        }
        case 'skill_revision_create': {
          const source = required(
            this.principals.getSkillSource(principalId, parsed.input.skillId),
            `Skill ${parsed.input.skillId} was not found`
          );
          const version = resolveSkillVersion(parsed.input.instructions, parsed.input.version);
          // The package is published before the revision row is written, for the same reason a created
          // skill publishes first: a revision that pointed at missing bytes would resolve and then fail.
          let published: { bundleSha256: string };
          try {
            published = await this.workspaces.toolkitCacheManager.publishLocalBundle(principalId, {
              [`skills/${source.slug}/SKILL.md`]: parsed.input.instructions
            });
          } catch (error) {
            const failure = this.skillFailure('skill_revision_create', source.slug, error);
            throw new HarnessError(failure.code, failure.message, failure.status, false);
          }
          const revisionId = this.principals.addSkillRevision({
            ownerId: principalId,
            skillSourceId: source.id,
            bundleSha256: published.bundleSha256,
            // The bundle digest covers the whole tree; this digest is the authored instructions.
            contentSha256: createHash('sha256').update(parsed.input.instructions).digest('hex'),
            // Edited instructions carry no scripts, so the new revision reports that it has nothing to
            // execute rather than inheriting the previous revision's claim about executable assets.
            hasExecutableAssets: false,
            origin: 'edit',
            expectedGeneration: parsed.input.expectedGeneration,
            version
          });
          const previousVersion = source.currentRevisionId
            ? this.principals.getSkillRevision(principalId, source.id, source.currentRevisionId)?.version ?? null
            : null;
          const warning = skillVersionDriftWarning(previousVersion, version);
          return mutation('Skill revision created', { sourceId: source.id, revisionId, ...(warning ? { warning } : {}) });
        }
        case 'integration_credential_list':
          return ok('Integration credentials listed', { credentials: this.integrationCredentials().list(principalId) });
        case 'integration_credential_create': return mutation('Integration credential created', this.integrationCredentials().create({
          principalId,
          integration: parsed.input.integration,
          label: parsed.input.label,
          value: parsed.input.value
        }));
        case 'integration_credential_rotate': return mutation('Integration credential rotated', this.integrationCredentials().rotate({
          principalId,
          id: parsed.input.credentialId,
          value: parsed.input.value,
          expectedGeneration: parsed.input.expectedGeneration
        }));
        case 'integration_credential_delete':
          this.integrationCredentials().delete({ principalId, id: parsed.input.credentialId, expectedGeneration: parsed.input.expectedGeneration });
          return ok('Integration credential deleted', { id: parsed.input.credentialId, deleted: true });
        case 'typesafe_status': {
          // Status never carries the key; it reports whether one exists, which is all a caller needs.
          const credentials = this.keyring ? this.integrationCredentials().list(principalId) : [];
          return ok('TypeSafe status', {
            configured: credentials.some((credential) => credential.integration === 'typesafe' && credential.status === 'ACTIVE'),
            enabled: this.config.typesafeEgress !== 'off',
            endpoint: TYPESAFE_DEFAULT_ENDPOINT,
            model: TYPESAFE_DEFAULT_MODEL
          });
        }
        case 'decision_rerank_tools': {
          // The plane can only reorder the candidates it was given; the gateway validates that the
          // ordering is a permutation of its own pool before it uses any of it.
          if (!this.decisionPlane) {
            return ok('Lexical ranking kept', { applied: false, decisionId: null, ordering: [], relevance: {}, reason: 'purpose_disabled' });
          }
          const reranked = await rerankTools(this.decisionPlane, principalId, parsed.input);
          return ok(reranked.applied ? 'Semantic ranking applied' : 'Lexical ranking kept', reranked);
        }
        case 'decision_select_tests': {
          // The plane can only order the tests it was given; every fallback keeps the caller's order,
          // and the ranking never replaces running the full test gate.
          const candidates = parsed.input.candidates;
          if (!this.decisionPlane) {
            return ok('Caller test order kept', { applied: false, decisionId: null, ordering: [...candidates], likelyAffected: [], relevance: {}, reason: 'purpose_disabled' });
          }
          const selected = await selectTests(this.decisionPlane, principalId, parsed.input);
          return ok(selected.applied ? 'Test ranking applied' : 'Caller test order kept', selected);
        }
        case 'decision_plane_status': {
          // Counters and latency only: no state text, answer, or credential is ever part of status.
          const status = this.decisionPlane?.status() ?? { purposes: [], metrics: {} };
          const credentials = this.keyring ? this.integrationCredentials().list(principalId) : [];
          return ok('Decision Plane status', {
            enabled: status.purposes.length > 0,
            purposes: status.purposes,
            provider: 'typesafe-jev',
            configured: credentials.some((credential) => credential.integration === 'typesafe' && credential.status === 'ACTIVE'),
            metrics: status.metrics
          });
        }
        case 'skill_suggest': {
          // A missing key is not an error and costs nothing: the engine is never constructed and no
          // request is made, which is the behaviour the phase requires of an unconfigured owner.
          const apiKey = this.keyring ? this.integrationCredentials().decryptValue(principalId, 'typesafe') : undefined;
          const workspaceId = parsed.input.workspaceId;
          if (!apiKey || !workspaceId) {
            return ok('No suggestion', {
              suggested: null,
              reason: apiKey ? 'empty_roster' : 'not_configured',
              cached: false, latencyMs: 0, outboundCalls: 0, redactionCount: 0
            });
          }
          const roster = await this.workspaces.skillRoster(parsed.principal, workspaceId, parsed.input.repositoryId);
          const outcome = await this.suggester(principalId, workspaceId, apiKey).suggest({
            ownerId: principalId,
            workspaceId,
            prompt: parsed.input.prompt,
            roster: roster.entries as RosterEntry[],
            rosterDigest: roster.rosterDigest
          });
          // One audit row per suggestion, carrying only scalars: the audit surface is flat, and neither
          // the prompt nor the model's answer text may appear here or anywhere else.
          this.metadata?.recordAudit(
            principalId,
            'skill.suggested',
            'skill_suggestion',
            outcome.suggested ? outcome.suggested.name : 'none',
            0,
            {
              rosterDigest: roster.rosterDigest,
              gateThreshold: GATE_THRESHOLD,
              fitsThreshold: FITS_THRESHOLD,
              skill: outcome.suggested ? outcome.suggested.name : '',
              gate: outcome.suggested ? outcome.suggested.gate : 0,
              fit: outcome.suggested ? outcome.suggested.fit : 0,
              confidence: outcome.suggested ? outcome.suggested.confidence : 0,
              reason: outcome.reason ?? 'suggested',
              cached: outcome.cached,
              latencyMs: outcome.latencyMs,
              outboundCalls: outcome.outboundCalls,
              redactionCount: outcome.redactionCount
            }
          );
          return ok(outcome.suggested ? `Suggested ${outcome.suggested.name}` : 'No suggestion', outcome);
        }
        case 'skill_revision_diff': {
          const from = required(
            this.principals.getSkillRevision(principalId, parsed.input.skillId, parsed.input.fromRevisionId),
            `Revision ${parsed.input.fromRevisionId} was not found for this skill`
          );
          const to = required(
            this.principals.getSkillRevision(principalId, parsed.input.skillId, parsed.input.toRevisionId),
            `Revision ${parsed.input.toRevisionId} was not found for this skill`
          );
          const slug = this.principals.getSkillSource(principalId, parsed.input.skillId)?.slug;
          const before = this.readRevisionText(principalId, from.bundleSha256, slug);
          const after = this.readRevisionText(principalId, to.bundleSha256, slug);
          // A revision whose bundle is gone cannot be compared. Reporting that is better than an empty
          // diff, which a reader would take to mean nothing changed.
          if (before === undefined || after === undefined) {
            throw new HarnessError('NOT_FOUND', 'one of these revisions has no readable content in the cache', 404, false);
          }
          const diff = diffRevisionText(before, after);
          return ok('Revision diff', {
            diff: formatRevisionDiff(diff),
            changed: diff.added > 0 || diff.removed > 0,
            added: diff.added,
            removed: diff.removed,
            truncated: diff.truncated,
            fromRevisionId: from.id,
            toRevisionId: to.id
          });
        }
        default:
          // The cases above now cover every metadata operation, which is why the narrowing reports this
          // branch as unreachable. It stays as a guard for a future operation added to the schema without a
          // handler: an internal operation must fail loudly rather than return an empty success that makes a
          // control-plane route look implemented while doing nothing.
          throw new HarnessError('NOT_FOUND', 'this operation has no runner handler yet', 404, false);
      }
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      if (error instanceof ArtifactStoreError) throw new HarnessError(error.code, error.message, statusFor(error.code), false);
      // The skill registry raises its own error type so the store stays free of HTTP concerns; the
      // service is where it becomes a status the control plane and the dashboard mapper understand.
      if (error instanceof SkillRegistryError) throw new HarnessError(error.code, error.message, statusFor(error.code), false);
      // A stale generation or a second create is a conflict the dashboard recovers from, not a 500.
      if (error instanceof IntegrationCredentialError) throw new HarnessError(error.code, error.message, statusFor(error.code), false);
      throw error;
    }
  }

  /**
   * Creates one owner-tier library skill. A taken slug is refused before any byte is written; otherwise
   * the package is published before the source row, because a row naming bytes that do not exist would
   * resolve and then fail at launch. When the row cannot be written (a concurrent create took the slug),
   * the bundle this call published is removed, so a refused create leaves nothing behind.
   */
  private async createLibrarySkill(
    principalId: string,
    slug: string,
    files: Record<string, string | Buffer>,
    source: { displayName: string; description: string; tags: string[]; contentSha256: string; hasExecutableAssets: boolean; version: string | null }
  ): Promise<{ sourceId: string; revisionId: string; bundleSha256: string }> {
    if (this.principals.findSkillSourceIdBySlug(principalId, slug) !== undefined) {
      throw new SkillRegistryError('CONFLICT', skillSlugConflictMessage(slug));
    }
    const cache = this.workspaces.toolkitCacheManager;
    const published = await cache.publishLocalBundle(principalId, files);
    try {
      const created = this.principals.createSkillSource({
        ownerId: principalId,
        slug,
        displayName: source.displayName,
        kind: 'owner',
        provider: 'custom',
        description: source.description,
        tags: source.tags,
        revision: {
          bundleSha256: published.bundleSha256,
          contentSha256: source.contentSha256,
          hasExecutableAssets: source.hasExecutableAssets,
          origin: 'edit',
          version: source.version
        }
      });
      return { ...created, bundleSha256: published.bundleSha256 };
    } catch (error) {
      if (published.created) {
        await cache.discardLocalBundle(principalId, published.bundleSha256).catch((discardError: unknown) => {
          this.diagnosticLog?.({ operation: 'skill_bundle_discard', slug, name: discardError instanceof Error ? discardError.name : 'unknown' });
        });
      }
      throw error;
    }
  }

  /** Classifies a skill create failure and records the ones the request did not cause. */
  private skillFailure(operation: string, slug: string, error: unknown): SkillPublishFailure {
    const failure = classifySkillPublishFailure(error);
    if (failure.diagnostic) this.diagnosticLog?.({ operation, slug, ...failure.diagnostic });
    return failure;
  }

  private githubStatus(principalId: string): GitHubStatusResult {
    const installations = this.githubInstallations?.listInstallations(principalId) ?? [];
    const record = this.githubInstallations?.getInstallation(principalId);
    const authorization = this.metadata.githubUserAuthorization(principalId);
    return {
      configured: Boolean(this.config.githubApp?.appSlug),
      userAuthorizationConfigured: this.githubBinding?.userAuthorizationConfigured === true,
      installations: installations.map(withContentsReason),
      installation: record ? withContentsReason(record) : null,
      repositories: this.githubInstallations?.listRepositoryGrants(principalId) ?? [],
      // Status only: no token, ciphertext, or generation. `null` until the principal first connects. It is read
      // from the stored row, not through the lifecycle service, so it is true whatever the OAuth configuration is.
      userAuthorization: authorization ? githubUserAuthorizationView(authorization) : null
    };
  }
  private secrets() {
    if (!this.metadata.secretReadiness().ready) {
      throw new HarnessError('UNAVAILABLE', 'Secret operations are temporarily unavailable', 503, false);
    }
    return this.metadata.secrets;
  }
  private mcp() {
    return this.metadata.mcpGateway;
  }
  private oauthStore() {
    if (!this.metadata.secretReadiness().ready) {
      throw new HarnessError('UNAVAILABLE', 'MCP OAuth storage is temporarily unavailable', 503, false);
    }
    return this.metadata.mcpOAuth;
  }
  private requireMcpOAuthServer(principalId: string, serverId: string) {
    const server = this.mcp().getServer(principalId, serverId);
    if (!server) throw new HarnessError('NOT_FOUND', 'MCP server is unavailable', 404, false);
    if (!server.oauth) throw new HarnessError('INVALID_INPUT', 'OAuth is not enabled for this MCP server', 400, false);
    return server;
  }
  private mcpOAuthStatus(principalId: string, serverId: string) {
    const server = this.mcp().getServer(principalId, serverId);
    if (!server) throw new HarnessError('NOT_FOUND', 'MCP server is unavailable', 404, false);
    return this.oauthStore().status(principalId, serverId, {
      configured: server.oauth !== null,
      redirectUrl: null,
      requestedScopes: server.oauth?.scopes ?? null
    });
  }
  private mcpOAuthCall<T>(action: () => T): T {
    try {
      return action();
    } catch (error) {
      if (!(error instanceof McpOAuthStoreError)) throw error;
      if (error.code === 'CONFLICT') throw new HarnessError('CONFLICT', error.message, 409, false);
      if (error.code === 'EXPIRED') throw new HarnessError('EXPIRED', error.message, 410, false);
      throw new HarnessError('NOT_FOUND', error.message, 404, false);
    }
  }
  /**
   * Resolve one server's referenced credentials for an explicit purpose. `execute` is
   * gated by the cached tool's effective permission; `connect` is the audited
   * server-level grant that keeps a deny-by-default server testable. No value ever
   * reaches the audit trail or a disabled server.
   */
  private mcpCredentials(
    principalId: string,
    input: { serverId: string; toolName?: string | undefined; purpose: 'execute' | 'connect' }
  ): RunnerResponse {
    const server = this.mcp().getServer(principalId, input.serverId);
    if (!server) throw new HarnessError('NOT_FOUND', 'MCP server is unavailable', 404, false);
    if (!server.enabled) return ok('MCP server is disabled', { allowed: false, reason: 'server_disabled' });
    if (input.purpose === 'execute') {
      const tool = input.toolName
        ? this.mcp().getTool(principalId, qualifiedToolName(server.name, input.toolName))
        : undefined;
      if (!tool || tool.permission !== 'allow') {
        return ok('MCP tool access denied', { allowed: false, reason: 'tool_denied' });
      }
    }
    const headers: Record<string, string> = {};
    for (const header of server.headers) {
      if (header.kind === 'secret') {
        const reference = header.secretRef;
        const value = reference ? this.metadata.globalSecretValue(principalId, reference) : undefined;
        if (value === undefined) {
          // Name the reference, never a value: the missing grant must be actionable.
          throw new HarnessError('NOT_FOUND', `referenced secret ${reference ?? header.name} is unavailable`, 404, false);
        }
        headers[header.name] = value;
      } else if (header.value !== undefined) {
        headers[header.name] = header.value;
      }
    }
    let oauth: { scopes: string | null; clientId: string | null; clientSecret: string | null } | undefined;
    if (server.oauth) {
      const reference = server.oauth.clientSecretRef;
      const clientSecret = reference ? this.metadata.globalSecretValue(principalId, reference) : undefined;
      if (reference && clientSecret === undefined) {
        throw new HarnessError('NOT_FOUND', `referenced secret ${reference} is unavailable`, 404, false);
      }
      oauth = { scopes: server.oauth.scopes ?? null, clientId: server.oauth.clientId ?? null, clientSecret: clientSecret ?? null };
    }
    this.metadata.recordAudit(principalId, 'mcp_gateway.credentials_resolved', 'mcp_server', server.id, server.generation, {
      serverId: server.id,
      purpose: input.purpose,
      toolName: input.toolName ?? '',
      headerCount: Object.keys(headers).length
    });
    return ok('MCP credentials resolved', {
      allowed: true, transport: server.transport, endpoint: server.endpoint, headers, ...(oauth ? { oauth } : {})
    });
  }
  private beginGitHubSetup(principalId: string, expectedAccountId?: string) {
    const binding = this.requireGitHubBinding(); const github = this.config.githubApp;
    if (!github?.appSlug) throw new HarnessError('UNAVAILABLE', 'GitHub App setup is not configured', 503, false);
    if (!binding.userAuthorizationConfigured) {
      throw new HarnessError('UNAVAILABLE', 'GitHub App setup is not configured: set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET', 503, false);
    }
    const created = binding.beginSetup({ principalId, expectedAppId: github.appId, ...(expectedAccountId ? { expectedAccountId } : {}) });
    return { ...created, url: `https://github.com/apps/${github.appSlug}/installations/new?state=${encodeURIComponent(created.state)}` };
  }
  private requireGitHubBinding(): GitHubBindingService {
    if (!this.githubBinding) throw new HarnessError('UNAVAILABLE', 'GitHub App setup is not configured', 503, false);
    return this.githubBinding;
  }
  private models(): ModelProfileStateRepository {
    if (!this.modelProfiles) {
      throw new HarnessError('UNAVAILABLE', 'Model profile operations are temporarily unavailable', 503, false);
    }
    return this.modelProfiles;
  }
  /**
   * Profiles with each active revision's prices reviewed against the cached
   * catalog price of the model it routes to. The cache is peeked once per list, so
   * listing never makes a provider request, and the review is never stored.
   */
  private reviewedProfiles(principalId: string): AgentModelProfileMetadata[] {
    const providers = new Map(this.models().listCredentials(principalId).map((credential) => [credential.id, credential.provider]));
    const cachedPrice = this.catalog().cachedPrices();
    return this.models().listProfiles(principalId).map((profile) => {
      const revision = profile.activeRevision;
      if (!revision) return profile;
      const provider = providers.get(revision.credentialId);
      const catalogPrice = provider ? cachedPrice(provider, revision.model) : undefined;
      return { ...profile, pricingReview: reviewPricing(revision, catalogPrice) };
    });
  }

  /**
   * Provenance for submitted prices that name a catalog model. The runner looks up
   * its own cached price for the model the revision routes to and accepts the
   * reference only when it names that model; without a reference, or for a
   * credential it cannot find, the repository records the operator's override.
   */
  private submittedPriceProvenance(
    principalId: string,
    credentialId: string,
    model: string,
    pricing: AgentModelPricing | undefined,
    ref: ModelCatalogPriceRef | undefined
  ): ProfileRevisionOptions {
    if (!pricing || !ref) return {};
    const credential = this.models().getCredential(principalId, credentialId);
    if (!credential) return {};
    return { priceProvenance: savedPriceProvenance(pricing, ref, this.catalog().cachedPrice(credential.provider, model)) };
  }

  /** Price provenance for a create: the submitted catalog reference is checked against the route's model. */
  private createRevisionOptions(principalId: string, input: AgentModelProfileInput): ProfileRevisionOptions {
    return this.submittedPriceProvenance(principalId, input.credentialId, input.model, input.pricing, input.catalogPriceRef);
  }

  /** Price provenance for an update, checked against the model the updated revision will route to. */
  private updateRevisionOptions(principalId: string, input: AgentModelProfileUpdateInput & { profileId: string }): ProfileRevisionOptions {
    const current = input.pricing && input.catalogPriceRef ? this.models().getProfileRoute(principalId, input.profileId) : undefined;
    // An unknown profile gets no provenance here; the repository reports it as not found.
    return current
      ? this.submittedPriceProvenance(
        principalId, input.credentialId ?? current.credentialId, input.model ?? current.model ?? 'default', input.pricing, input.catalogPriceRef
      )
      : {};
  }

  /**
   * A dry run of a profile save. It runs the same plan as the save, so it refuses
   * what the save refuses and reports the revision the save would write, then adds
   * what a caller needs before saving: the pricing review against the cached
   * catalog, whether the draft check would attach, and the changes that need the
   * owner's approval outside the Dashboard. It writes nothing, spends no draft
   * reference, makes no provider request, and records no audit entry.
   */
  private validateProfile(principalId: string, input: ModelProfileValidateInput): ModelProfileValidateResult {
    const statusAfterSaveOverMcp = input.action === 'create' ? 'DISABLED' as const : 'unchanged' as const;
    const refused = (code: 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFLICT', message: string): ModelProfileValidateResult => ({
      valid: false, action: input.action, profileId: input.profileId,
      issues: [{ code, message: message.slice(0, 1000) }],
      revision: null, pricingReview: null, verificationAttachable: false,
      escalations: [], ownerApprovalRequiredOverMcp: false, statusAfterSaveOverMcp, currentGeneration: null
    });

    let plan: ProfileRevisionPlan;
    try {
      plan = input.action === 'create'
        ? this.models().planCreateRevision(principalId, input, this.createRevisionOptions(principalId, input))
        : this.models().planUpdateRevision(principalId, input.profileId, input, this.updateRevisionOptions(principalId, input));
    } catch (error) {
      if (error instanceof HarnessError && (error.code === 'INVALID_INPUT' || error.code === 'NOT_FOUND' || error.code === 'CONFLICT')) {
        return refused(error.code, error.message);
      }
      throw error;
    }

    const { revision, provider, current } = plan;
    const escalations = this.planEscalations(principalId, input.action, plan);
    return ModelProfileValidateResultSchema.parse({
      valid: true,
      action: input.action,
      profileId: input.profileId,
      issues: [],
      revision: {
        credentialId: revision.credentialId,
        provider,
        model: revision.model,
        apiMode: revision.apiMode,
        upstreamUrl: revision.upstreamUrl,
        pricing: revision.pricing,
        priceProvenance: revision.priceProvenance,
        limits: revision.limits,
        maxProxyOperations: revision.maxProxyOperations,
        ...(revision.thinkingLevel ? { thinkingLevel: revision.thinkingLevel } : {}),
        ...(revision.imageInput ? { imageInput: revision.imageInput } : {})
      },
      pricingReview: reviewPricing(revision, this.catalog().cachedPrice(provider, revision.model)),
      verificationAttachable: this.verifier().draftVerificationAttachable(principalId, input.verificationRef, revision),
      escalations,
      ownerApprovalRequiredOverMcp: escalations.length > 0,
      statusAfterSaveOverMcp,
      currentGeneration: current?.generation ?? null
    });
  }

  /**
   * The changes in a planned save that need the owner's approval outside the
   * Dashboard. Reads go through the repository's handle, so a guard running inside
   * the save's transaction classifies the state the save commits against.
   */
  private planEscalations(principalId: string, action: 'create' | 'update', plan: ProfileRevisionPlan): ModelProfileEscalation[] {
    const { revision, provider, current } = plan;
    const currentRevision = current?.activeRevision ?? null;
    const currentProvider = currentRevision ? this.models().getCredentialProvider(principalId, currentRevision.credentialId) : undefined;
    return profileEscalations({
      action,
      current: currentRevision,
      next: revision,
      provider,
      ...(currentProvider ? { currentProvider } : {}),
      boundCustomUrls: this.models().listBoundCustomUpstreams(principalId, revision.credentialId)
    });
  }

  /**
   * Records a profile change in the transaction that commits it. Details name the
   * actor, route, limits, and price source, never prices, URL paths, or keys.
   */
  private profileRecorder(
    principalId: string,
    action: 'created' | 'updated' | 'activated' | 'disabled' | 'deleted',
    actor: ModelChangeActor
  ): ProfileChangeRecorder {
    return (database, profile) => {
      this.auditProfile(database, principalId, action, profile, actor);
      // Enabling or deleting a profile answers an MCP client's request to enable it, in the same transaction.
      if (action === 'activated' || action === 'deleted') {
        resolveActivationRequests(database, { principalId, subjectType: 'model_profile', subjectId: profile.id }, Date.now());
      }
    };
  }

  private auditProfile(
    database: DatabaseSync,
    principalId: string,
    action: 'created' | 'updated' | 'activated' | 'disabled' | 'deleted',
    profile: AgentModelProfileMetadata,
    actor: ModelChangeActor
  ): void {
    const provider = this.models().getCredentialProvider(principalId, profile.activeRevision?.credentialId ?? profile.credentialId);
    this.metadata.recordAuditInTransaction(
      database, principalId, `model_profile.${action}`, 'model_profile', profile.id, profile.generation,
      profileAuditDetails(profile, provider, actor)
    );
  }

  /**
   * Records a profile change the guard refused. Nothing was written, so the entry
   * carries the generation the caller saw: 0 for a create.
   */
  private auditProfileChangeRefused(
    principalId: string,
    profileId: string,
    generation: number,
    actor: ModelChangeActor,
    attempted: 'create' | 'update',
    escalations: readonly ModelProfileEscalation[]
  ): void {
    this.metadata.recordAudit(
      principalId, 'model_profile.change_refused', 'model_profile', profileId, generation,
      profileChangeRefusedDetails(actor, attempted, escalations)
    );
  }

  /* Public MCP model tools. They reuse the Dashboard's helpers on this one instance, so the
   * plan, prices, catalog cache, verification rate limit, and gateway sync are shared; only
   * the actor and the owner-approval guard differ. */

  /**
   * Runs one public model tool for a principal. Reads are not audited. A create is
   * saved DISABLED, an update keeps the profile's status, and either is refused with
   * OWNER_APPROVAL_REQUIRED, writing nothing but the refusal's audit entry, when it
   * would raise spend capacity, widen agent permissions, or send a key to a new host.
   */
  async executeModelTool(principal: RunnerPrincipalSelector, operation: ModelToolOperation, input: Record<string, unknown>): Promise<RunnerResponse> {
    const principalId = this.principals.resolvePrincipal(principal);
    switch (operation) {
      case 'model_provider_list': {
        const { provider } = TOOL_SCHEMA_BY_NAME.model_provider_list.parse(input);
        return modelToolResult(operation, 'Model providers listed', {
          providers: listModelProviders().filter((definition) => provider === undefined || definition.id === provider),
          credentials: this.models().listCredentials(principalId).filter((credential) => provider === undefined || credential.provider === provider)
        });
      }
      case 'model_catalog_search':
        return modelToolResult(operation, 'Model catalog searched', await this.catalog().search(principalId, TOOL_SCHEMA_BY_NAME.model_catalog_search.parse(input)));
      case 'model_connection_verify': {
        const parsed = TOOL_SCHEMA_BY_NAME.model_connection_verify.parse(input);
        this.assertDraftUpstreamBound(principalId, parsed);
        return modelToolResult(operation, 'Model connection checked', await this.verifier().verify(principalId, parsed, 'mcp'));
      }
      case 'model_profile_list': {
        const { profileId } = TOOL_SCHEMA_BY_NAME.model_profile_list.parse(input);
        return modelToolResult(operation, 'Agent model profiles listed', {
          profiles: this.reviewedProfiles(principalId).filter((profile) => profileId === undefined || profile.id === profileId),
          defaultProfileId: this.models().getDefaultProfile(principalId).profileId
        });
      }
      case 'model_profile_validate':
        return modelToolResult(operation, 'Agent model profile validated', this.validateProfile(principalId, TOOL_SCHEMA_BY_NAME.model_profile_validate.parse(input)));
      case 'model_profile_create':
        return this.createProfileOverMcp(principalId, TOOL_SCHEMA_BY_NAME.model_profile_create.parse(input));
      case 'model_profile_update':
        return await this.updateProfileOverMcp(principalId, TOOL_SCHEMA_BY_NAME.model_profile_update.parse(input));
      case 'runtime_account_list':
        return modelToolResult(operation, 'Runtime accounts listed', this.accounts().list(principalId, TOOL_SCHEMA_BY_NAME.runtime_account_list.parse(input)));
      case 'model_spend_summary': {
        const { period } = TOOL_SCHEMA_BY_NAME.model_spend_summary.parse(input);
        const { summary, policies } = this.spendSummary(principalId);
        return modelToolResult(operation, 'Model spend summarized', period === undefined
          ? { summary, policies }
          : {
            summary: { ...summary, windows: summary.windows.filter((window) => window.period === period) },
            policies: policies.filter((policy) => policy.period === period)
          });
      }
      default: {
        // Reached only by a caller that bypassed the operation type: no other operation runs here.
        const unknown: never = operation;
        throw new HarnessError('INVALID_INPUT', `${String(unknown)} is not a model tool`, 400, false);
      }
    }
  }

  /**
   * Creates a DISABLED profile. The lookup, plan, guard, write, audit, and idempotency
   * record all run synchronously, with the last three in one transaction, so two
   * identical calls cannot both write and a crash cannot keep a change without its
   * record.
   */
  private createProfileOverMcp(principalId: string, input: ModelProfileCreateToolInput): RunnerResponse {
    const operation = 'model_profile_create';
    const { idempotencyKey, ...profileInput } = input;
    const fingerprint = modelToolFingerprint(input);
    const idempotency = this.modelToolIdempotency();
    const replayed = idempotency.lookup(principalId, operation, idempotencyKey, fingerprint);
    if (replayed !== undefined) return modelToolResult(operation, 'Agent model profile already created', { ...(replayed as object), replayed: true });

    let created: AgentModelProfileMetadata;
    try {
      created = this.models().createProfile(principalId, profileInput, {
        ...this.createRevisionOptions(principalId, profileInput),
        initialStatus: 'DISABLED',
        guard: (plan) => {
          const escalations = this.planEscalations(principalId, 'create', plan);
          if (escalations.length > 0) throw new ProfileChangeRefusal(escalations);
        },
        record: (database, profile) => {
          this.auditProfile(database, principalId, 'created', profile, 'mcp');
          // The owner sees the disabled profile as an open activation request until it is enabled or deleted.
          recordActivationRequest(database, { principalId, subjectType: 'model_profile', subjectId: profile.id, subjectName: profile.displayName }, Date.now());
          idempotency.record(database, principalId, operation, idempotencyKey, fingerprint, { profile, activation: 'dashboard_required' });
        }
      });
    } catch (error) {
      if (!(error instanceof ProfileChangeRefusal)) throw error;
      // The save's transaction rolled back, so the refusal is recorded on its own.
      this.auditProfileChangeRefused(principalId, profileInput.profileId, 0, 'mcp', 'create', error.escalations);
      throw ownerApprovalRequired('create', error.escalations);
    }

    const data = { profile: this.attachDraftVerificationOverMcp(principalId, operation, idempotencyKey, profileInput.verificationRef, created), activation: 'dashboard_required' };
    // A DISABLED profile is not in the gateway snapshot, so there is nothing to sync.
    return modelToolResult(operation, 'Agent model profile created disabled; the owner activates it on the Dashboard', { ...data, replayed: false });
  }

  /** Writes a new revision, keeping the profile's status. Ordered as a create; see createProfileOverMcp. */
  private async updateProfileOverMcp(principalId: string, input: ModelProfileUpdateToolInput): Promise<RunnerResponse> {
    const operation = 'model_profile_update';
    const { idempotencyKey, profileId, ...change } = input;
    const fingerprint = modelToolFingerprint(input);
    const idempotency = this.modelToolIdempotency();
    const replayed = idempotency.lookup(principalId, operation, idempotencyKey, fingerprint) as UpdateResultRecord | undefined;
    if (replayed !== undefined) {
      // A crash between the commit and the sync leaves the gateway behind; the retry heals it.
      if (replayed.profile.status === 'ACTIVE') await this.syncGateway({ onlyIfMismatch: true });
      return modelToolResult(operation, 'Agent model profile already updated', { ...replayed, replayed: true });
    }

    let refusedGeneration = change.expectedGeneration;
    let updated: AgentModelProfileMetadata;
    try {
      updated = this.models().updateProfile(principalId, profileId, change, {
        ...this.updateRevisionOptions(principalId, { ...change, profileId }),
        guard: (plan) => {
          const escalations = this.planEscalations(principalId, 'update', plan);
          if (escalations.length === 0) return;
          refusedGeneration = plan.current?.generation ?? refusedGeneration;
          throw new ProfileChangeRefusal(escalations);
        },
        record: (database, profile) => {
          this.auditProfile(database, principalId, 'updated', profile, 'mcp');
          idempotency.record(database, principalId, operation, idempotencyKey, fingerprint, { profile });
        }
      });
    } catch (error) {
      if (error instanceof ProfileChangeRefusal) {
        this.auditProfileChangeRefused(principalId, profileId, refusedGeneration, 'mcp', 'update', error.escalations);
        throw ownerApprovalRequired('update', error.escalations);
      }
      if (error instanceof HarnessError && error.code === 'CONFLICT') {
        throw new HarnessError('CONFLICT', 'profile generation conflict: the profile changed since you read it; re-read it with model_profile_list and retry with its generation', 409, false);
      }
      throw error;
    }

    const data = { profile: this.attachDraftVerificationOverMcp(principalId, operation, idempotencyKey, change.verificationRef, updated) };
    // The gateway serves only ACTIVE profiles. A failed sync keeps the saved state and is
    // reported by model_config_status, as it is for the Dashboard.
    if (updated.status === 'ACTIVE') await this.syncGateway();
    return modelToolResult(operation, 'Agent model profile updated', { ...data, replayed: false });
  }

  /**
   * Keeps a matching draft check on the saved revision and on the replayable result.
   * The save has already committed, so a failure here never fails the call: it
   * returns the committed profile without `lastVerification`, which is also what a
   * replay returns, since the recorded result was not replaced. The check itself may
   * still have been attached to the revision, and model_profile_list then shows it.
   */
  private attachDraftVerificationOverMcp(
    principalId: string,
    operation: 'model_profile_create' | 'model_profile_update',
    idempotencyKey: string,
    verificationRef: string | undefined,
    profile: AgentModelProfileMetadata
  ): AgentModelProfileMetadata {
    try {
      const attached = this.verifier().attachDraftVerification(principalId, verificationRef, profile);
      if (attached !== profile) {
        this.modelToolIdempotency().replace(principalId, operation, idempotencyKey, operation === 'model_profile_create'
          ? { profile: attached, activation: 'dashboard_required' }
          : { profile: attached });
      }
      return attached;
    } catch (error) {
      // Only the error class: the message can carry the draft ref.
      console.warn('[runner] attaching a draft check after a model tool save failed', error instanceof Error ? error.name : 'unknown');
      return profile;
    }
  }

  /**
   * Over MCP a draft check may send a Custom key only to an upstream URL one of the
   * principal's profiles on that credential already uses. A saved profile is checked
   * at its saved URL, which is bound by definition. An unknown credential, and a URL
   * on a provider with fixed endpoints, are left to the verifier to refuse.
   */
  private assertDraftUpstreamBound(principalId: string, input: ModelConnectionVerifyInput): void {
    if ('profileId' in input || input.customUpstreamUrl === undefined) return;
    if (this.models().getCredentialProvider(principalId, input.credentialId) !== 'custom') return;
    if (customUpstreamBound(input.customUpstreamUrl, this.models().listBoundCustomUpstreams(principalId, input.credentialId))) return;
    const details: Record<string, string> = {
      actor: 'mcp', target: 'draft', credentialId: input.credentialId, provider: 'custom', escalations: 'custom_upstream_unbound'
    };
    try {
      details.upstreamHost = new URL(input.customUpstreamUrl).hostname;
    } catch {
      // The schema accepted the URL; an unreadable one is simply not named.
    }
    // Nothing was sent or written. Like a refused create, the entry carries generation 0.
    this.metadata.recordAudit(principalId, 'model_connection.refused', 'model_credential', input.credentialId, 0, details);
    throw ownerApprovalRequired('verify', ['custom_upstream_unbound']);
  }

  private modelToolIdempotencyStore?: ModelToolIdempotencyStore;
  /** The records share the state database with the profiles, so they commit in the save's transaction. */
  private modelToolIdempotency(): ModelToolIdempotencyStore {
    this.modelToolIdempotencyStore ??= new ModelToolIdempotencyStore(this.principals.database);
    return this.modelToolIdempotencyStore;
  }

  /**
   * The principal's spend windows and the policies that bound them. Every policy has
   * a window, so the list is built from the same read as the windows and can never
   * disagree with them.
   */
  private spendSummary(principalId: string): ModelSpendSummaryToolResult {
    const summary = this.spend().summary(principalId, Date.now());
    return { summary, policies: summary.windows.flatMap((window) => (window.policy ? [window.policy] : [])) };
  }

  /** The ledger shares the state database, so it is created on first use rather than wired by the caller. */
  private spend(): ModelSpendLedger {
    this.spendLedger ??= new ModelSpendLedger(this.principals.database);
    return this.spendLedger;
  }

  /** Audits a default model profile change in the transaction that makes it; it names profile ids only. */
  private recordDefaultProfileChange(principalId: string): DefaultProfileChangeRecorder {
    return (database, change, previousProfileId) => this.metadata.recordAuditInTransaction(
      database, principalId, change.profileId === null ? 'model_default_profile.cleared' : 'model_default_profile.set',
      'model_default_profile', change.profileId ?? previousProfileId ?? 'none', change.generation,
      { actor: 'dashboard', ...(change.profileId === null ? {} : { profileId: change.profileId }), ...(previousProfileId === null ? {} : { previousProfileId }) }
    );
  }

  /** Audits a policy change in the same transaction as the change, with ids, the period, and the limit only. */
  private recordSpendPolicyChange(principalId: string): NonNullable<ModelSpendPolicyHooks['record']> {
    return (action, policy) => this.metadata.recordAuditInTransaction(
      this.principals.database, principalId, `model_spend_policy.${action}`, 'model_spend_policy', policy.id, policy.generation,
      {
        ...(policy.profileId === null ? {} : { profileId: policy.profileId }),
        period: policy.period,
        limitMicros: policy.limitMicros,
        warnPercent: policy.warnPercent
      }
    );
  }

  /**
   * The cached catalog limits and capabilities of a saved profile's model, for sizing an agent's
   * model window. Never makes a provider request; unknown or unavailable means undefined.
   */
  cachedModelCapabilities(provider: ModelProviderKind, model: string): CachedModelCapabilities | undefined {
    if (!this.modelProfiles) return undefined;
    try {
      return this.catalog().cachedModelCapabilities()(provider, model);
    } catch {
      return undefined;
    }
  }

  private catalogService?: ModelCatalogService;
  private catalog(): ModelCatalogService {
    this.catalogService ??= new ModelCatalogService({
      database: this.principals.database, credentials: this.models(), http: this.providerHttp ?? createProviderHttpClient()
    });
    return this.catalogService;
  }

  private verifier(): ModelConnectionVerifier {
    this.connectionVerifier ??= new ModelConnectionVerifier({
      repository: this.models(),
      http: this.providerHttp ?? createProviderHttpClient(),
      audit: (principalId, action, subjectType, subjectId, generation, details) =>
        this.metadata.recordAudit(principalId, action, subjectType, subjectId, generation, details)
    });
    return this.connectionVerifier;
  }

  private async syncGateway({ onlyIfMismatch = false }: { onlyIfMismatch?: boolean } = {}): Promise<void> {
    const control = this.gatewayControl;
    const modelProfiles = this.modelProfiles;
    if (!modelProfiles || !control) return;
    try {
      // Built inside the push queue, so the push carries the state as of the push, not of this call.
      await control.syncSnapshot(() => modelProfiles.getExportSnapshot(), { onlyIfMismatch });
    } catch {
      // The gateway control records the failure; model_config_status reports it instead of failing the mutation.
    }
  }

  /* Managed toolbox packages. The store shares the state database with the MCP package tools. */

  private packageStoreInstance?: PackageStore;

  private packageStore(): PackageStore {
    this.packageStoreInstance ??= new PackageStore(
      this.principals.database,
      (database, principalId, action, subjectType, subjectId, generation, details) => this.metadata.recordAuditInTransaction(
        database, principalId, action, subjectType, subjectId, generation, details
      )
    );
    return this.packageStoreInstance;
  }

  /**
   * The audited owner decision of a privilege grant, shared by the Dashboard operation and the approval
   * feed. Returns the decided grant, or undefined when it is not this owner's PENDING, unexpired grant.
   */
  decidePrivilegeGrant(principalId: string, grantId: string, decision: 'approve' | 'deny'): PrivilegeGrantRecord | undefined {
    let decided: PrivilegeGrantRecord | undefined;
    const action = decision === 'approve' ? 'privilege_grant.approved' : 'privilege_grant.rejected';
    const onDecided = (database: DatabaseSync, grant: PrivilegeGrantRecord) => {
      decided = grant;
      this.metadata.recordAuditInTransaction(database, principalId, action, 'privilege_grant', grant.id, 1,
        { workspaceId: grant.workspaceId, commandSha256: grant.commandSha256 });
    };
    const moved = decision === 'approve'
      ? this.principals.approvePrivilegeGrant(principalId, grantId, onDecided)
      : this.principals.rejectPrivilegeGrant(principalId, grantId, onDecided);
    return moved ? decided : undefined;
  }

  /** Whether package plans can be decided on this instance (PACKAGES_ENABLED). */
  get packagesEnabled(): boolean {
    return this.config.packagesEnabled;
  }

  /** The principal's package plans, newest first, read from the shared state database. */
  listPackagePlans(principalId: string, limit: number): PackagePlanRecord[] {
    return this.packageStore().listPlans(principalId, undefined, limit);
  }

  getPackagePlan(principalId: string, planId: string): PackagePlanRecord | undefined {
    return this.packageStore().getPlan(principalId, planId);
  }

  /**
   * The digest-bound, audited owner decision of a package plan, shared by the Dashboard operation and the
   * approval feed; it throws the package store's typed errors.
   */
  decidePackagePlan(principalId: string, planId: string, decision: 'approve' | 'deny', planDigest?: string): PackagePlanRecord {
    const store = this.requirePackages();
    if (decision === 'approve') {
      if (planDigest === undefined) throw new HarnessError('INVALID_INPUT', 'a package plan approval names the reviewed digest', 400, false);
      return store.approvePlan({ ownerId: principalId, planId, planDigest, decidedBy: principalId, now: Date.now() });
    }
    return store.rejectPlan({ ownerId: principalId, planId, decidedBy: principalId, now: Date.now() });
  }

  /** A decision or rollback while the feature is off is refused rather than silently recorded. */
  private requirePackages(): PackageStore {
    if (!this.config.packagesEnabled) throw new HarnessError('FORBIDDEN', PACKAGES_DISABLED_MESSAGE, 403, false);
    return this.packageStore();
  }

  /** A release is usable only while its verified tree is still on disk under the packages root. */
  private packageReleasePresent(release: PackageReleaseRecord): boolean {
    try {
      return statSync(join(this.config.packagesRoot, release.relPath)).isDirectory();
    } catch {
      return false;
    }
  }

  private packageSettings() {
    const approvalMode = packageApprovalUnavailable(this.config)
      ? 'unavailable'
      : this.config.packagesApprovalMode === 'none' ? 'not_required' : 'required';
    return {
      enabled: this.config.packagesEnabled,
      approvalMode,
      ecosystems: [...(this.config.packagesEcosystems ?? [])],
      lifecycleScripts: this.config.packagesNpmLifecycleScripts,
      quotas: {
        maxReleaseBytes: this.config.packagesMaxReleaseBytes,
        maxOwnerBytes: this.config.packagesMaxOwnerBytes,
        maxBindings: this.config.packagesMaxBindings
      }
    };
  }

  /** An owner-scoped package reaches every retained workspace; a workspace-scoped one reaches only its own. */
  private packageAffectedWorkspaces(ownerId: string, scope: string, workspaceId: string | null, retained?: string[]): string[] {
    if (scope === 'workspace') return workspaceId ? [workspaceId] : [];
    return retained ?? this.packageStore().retainedWorkspaceIds(ownerId);
  }

  /**
   * The plan as an operator reviews it. The owner identity is never projected, and a decision is shown in
   * role terms (`policy` or `dashboard`) rather than as the raw principal.
   */
  private packagePlanView(ownerId: string, plan: PackagePlanRecord, now: number, retained?: string[]) {
    const store = this.packageStore();
    const binding = store.findBinding(ownerId, plan.scope, plan.workspaceId, plan.ecosystem, plan.packageName);
    const current = binding?.releaseId ? store.getRelease(ownerId, binding.releaseId) : undefined;
    const open = plan.status === 'PENDING_APPROVAL' || plan.status === 'APPROVED';
    const bindingMoved = (binding?.generation ?? 0) !== plan.bindingGeneration
      || (plan.bindingId !== null && binding !== undefined && binding.id !== plan.bindingId);
    const body = plan.body;
    return {
      ...packagePlanSummary(plan),
      status: open && plan.expiresAt <= now ? 'EXPIRED' : plan.status,
      requestedSpec: plan.requestedSpec,
      source: body.source,
      integrity: body.integrity,
      dependencyCount: body.dependencyCount,
      sizeEstimateBytes: body.sizeEstimateBytes,
      binaries: body.binaries,
      conflicts: body.conflicts.map((conflict) => ({
        binary: conflict.binary, scope: conflict.scope, ...(conflict.workspaceId ? { workspaceId: conflict.workspaceId } : {}),
        ecosystem: conflict.ecosystem, name: conflict.name
      })),
      lifecycleScripts: body.lifecycleScripts,
      runtime: { node: body.runtime.node, npm: body.runtime.npm, uv: body.runtime.uv, python: body.runtime.python },
      bindingGeneration: plan.bindingGeneration,
      currentRelease: binding && current ? { releaseId: current.id, version: current.version, generation: binding.generation } : null,
      stale: open && bindingMoved,
      affectedWorkspaces: this.packageAffectedWorkspaces(ownerId, plan.scope, plan.workspaceId, retained),
      ...(plan.decidedAt !== null ? { decidedAt: new Date(plan.decidedAt).toISOString() } : {}),
      ...(plan.decidedBy !== null ? { decidedBy: plan.decidedBy === 'policy' ? 'policy' : 'dashboard' } : {}),
      ...(plan.applyId ? { applyId: plan.applyId } : {})
    };
  }

  private packagePlanList(ownerId: string) {
    const settings = this.packageSettings();
    if (!settings.enabled) return { enabled: false, approvalMode: settings.approvalMode, plans: [] };
    const now = Date.now();
    const retained = this.packageStore().retainedWorkspaceIds(ownerId);
    const plans = this.packageStore().listPlans(ownerId, undefined, PACKAGE_DASHBOARD_PLAN_LIMIT)
      .map((plan) => this.packagePlanView(ownerId, plan, now, retained));
    return { enabled: true, approvalMode: settings.approvalMode, plans };
  }

  /** The executor image releases are compared with; undefined when it cannot be read, so nothing is marked stale. */
  private async currentPackageImageId(): Promise<string | undefined> {
    if (!this.config.packagesEnabled) return undefined;
    return await this.workspaces.packages.currentImageId();
  }

  private packageOverview(ownerId: string, currentImageId?: string) {
    const settings = this.packageSettings();
    if (!settings.enabled) {
      return {
        ...settings, usage: { ownerBytes: 0, bindings: 0 },
        bindings: [], releases: [], inFlight: [], recentApplies: [], pendingPlans: []
      };
    }
    const store = this.packageStore();
    const now = Date.now();
    const retained = store.retainedWorkspaceIds(ownerId);
    const listed = store.overview(ownerId, { includeHistory: true, ...(currentImageId !== undefined ? { currentImageId } : {}) });
    const records = new Map<string, PackageReleaseRecord>();
    const record = (releaseId: string) => {
      if (!records.has(releaseId)) {
        const found = store.getRelease(ownerId, releaseId);
        if (found) records.set(releaseId, found);
      }
      return records.get(releaseId);
    };
    const bindings = listed.bindings.map((binding) => ({
      ...binding,
      affectedWorkspaces: this.packageAffectedWorkspaces(ownerId, binding.scope, binding.workspaceId ?? null, retained),
      history: store.history(ownerId, binding.bindingId).slice(0, PACKAGE_HISTORY_DEPTH).map((entry) => {
        const release = record(entry.releaseId);
        return {
          generation: entry.generation, releaseId: entry.releaseId, version: release?.version ?? null,
          reason: entry.reason, actor: entry.actor, createdAt: new Date(entry.createdAt).toISOString(),
          available: release?.status === 'VERIFIED'
        };
      })
    }));
    const releases = listed.releases.map((release) => {
      const stored = record(release.releaseId);
      const plan = stored ? store.getPlan(ownerId, stored.planId) : undefined;
      return {
        releaseId: release.releaseId, ecosystem: release.ecosystem, name: release.name, version: release.version,
        treeDigest: release.treeDigest, sizeBytes: release.sizeBytes, fileCount: stored?.fileCount ?? 0,
        binaries: release.binaries, createdAt: release.createdAt, status: release.status, stale: release.stale,
        runtime: { node: release.runtime.node, npm: release.runtime.npm, uv: release.runtime.uv, python: release.runtime.python },
        dependencyCount: plan?.body.dependencyCount ?? null,
        lifecycleScripts: plan?.body.lifecycleScripts ?? false,
        source: plan?.body.source ?? null,
        integrity: plan?.body.integrity ?? null
      };
    });
    const describeApply = (apply: PackageApplyRecord) => {
      const plan = store.getPlan(ownerId, apply.planId);
      return {
        ...packageApplyView(apply),
        ...(plan ? { scope: plan.scope, ecosystem: plan.ecosystem, name: plan.packageName, version: plan.version } : {})
      };
    };
    const inFlight = store.inFlightApplies(ownerId).map(describeApply);
    const inFlightIds = new Set(inFlight.map((apply) => apply.applyId));
    const recentApplies = store.listPlans(ownerId, ['CONSUMED'], PACKAGE_DASHBOARD_RECENT_APPLIES).flatMap((plan) => {
      const apply = plan.applyId ? store.getApply(ownerId, plan.applyId) : undefined;
      return apply && !inFlightIds.has(apply.id) ? [describeApply(apply)] : [];
    });
    const pendingPlans = store.pendingPlans(ownerId, now).map((plan) => this.packagePlanView(ownerId, plan, now, retained));
    const used = this.principals.database.prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM package_releases
      WHERE owner_id = ? AND status = 'VERIFIED'`).get(ownerId) as { bytes: number | bigint };
    return {
      ...settings,
      usage: { ownerBytes: Number(used.bytes), bindings: store.listBindings(ownerId).length },
      bindings, releases, inFlight, recentApplies, pendingPlans
    };
  }
}

const PACKAGES_DISABLED_MESSAGE = 'Managed packages are off. Operators enable them with PACKAGES_ENABLED=true.';
const PACKAGE_DASHBOARD_PLAN_LIMIT = 100;
const PACKAGE_DASHBOARD_RECENT_APPLIES = 20;

/** The result an MCP profile update records for replay; modelToolResult parses it again on the way out. */
type UpdateResultRecord = { profile: AgentModelProfileMetadata };

const ok = (message: string, data: unknown, cursor?: string): RunnerResponse => ({ ok: true, message, data, truncated: false, ...(cursor ? { cursor } : {}) });

/**
 * A store lookup that finds nothing returns `undefined` rather than throwing, so a handler that
 * forwards the result blindly answers `ok: true` with no data and the dashboard renders an empty
 * record instead of a 404. Every single-record read goes through this.
 */
function required<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new HarnessError('NOT_FOUND', message, 404, false);
  return value;
}
function mutation(message: string, value: unknown): RunnerResponse {
  if (!value) throw new HarnessError('CONFLICT', 'resource generation changed or resource is unavailable', 409, false);
  return ok(message, value);
}
/** Split the contract's header union into the store's literal/secretRef row shape. */
function storedMcpHeaders(
  headers: Array<{ name: string; value: string | { secretRef: string } }>
): McpGatewayStoredHeader[] {
  return headers.map((header) => typeof header.value === 'string'
    ? { name: header.name, value: header.value }
    : { name: header.name, secretRef: header.value.secretRef });
}
const statusFor = (code: ArtifactStoreError['code'] | SkillRegistryError['code'] | IntegrationCredentialError['code']) => code === 'NOT_FOUND' ? 404 : code === 'CONFLICT' ? 409 : code === 'LIMIT_EXCEEDED' ? 413 : 400;
