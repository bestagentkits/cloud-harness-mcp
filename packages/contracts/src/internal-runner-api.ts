import { z } from 'zod';
import { IntegrationCredentialIdSchema, ModelCredentialIdSchema, ModelProfileIdSchema, SkillImportJobIdSchema, SkillRevisionIdSchema, SkillSetIdSchema, SkillSourceIdSchema, WorkspaceIdSchema } from './identifiers.js';
import { IntegrationCredentialCreateInputSchema, IntegrationCredentialRotateInputSchema, SkillSuggestInputSchema } from './typesafe-schemas.js';
import { ToolResultSchema } from './mcp-results.js';
import { DecisionRerankToolsInputSchema, DecisionSelectTestsInputSchema } from './decision-plane.js';
import {
  AgentModelProfileInputSchema,
  AgentModelProfileUpdateInputSchema,
  ModelProfileValidateInputSchema,
  AgentModelDefaultProfileSetInputSchema,
  ProviderCredentialInputSchema
} from './model-profile-schemas.js';
import { ModelCatalogRefreshInputSchema, ModelCatalogSearchInputSchema } from './model-catalog-schemas.js';
import { RunnerPrincipalSelectorSchema } from './runner-api.js';
import { SecretDescriptionSchema, SecretNameSchema, SecretNameShapeSchema, SecretPurposeSchema, SecretValueSchema } from './secret-policy.js';
import { ToolkitSelectionSchema } from './tool-schemas.js';
import { ProjectDefaultsGetInputSchema, ProjectDefaultsSetInputSchema, ProjectKnowledgeSuggestionListInputSchema, ProjectKnowledgeSuggestionReviewInputSchema } from './project-defaults.js';
import { InstanceSettingsUpdateInputSchema } from './workspace-lifecycle.js';
import {
  JournalTypeSchema,
  KnowledgeItemIdSchema,
  KnowledgeKindSchema,
  KNOWLEDGE_KINDS,
  KnowledgeLinkIdSchema,
  KnowledgeMemoryMigrationInputSchema,
  KnowledgeRelationSchema,
  KnowledgeScopeSchema,
  KnowledgeTagSchema
} from './knowledge-schemas.js';
import {
  McpGatewayCatalogFilterSchema,
  McpGatewayCreateInputSchema,
  McpGatewayOAuthRegistrationModeSchema,
  McpGatewayOAuthScopesSchema,
  McpGatewayCredentialPurposeSchema,
  McpGatewayServerNameSchema,
  McpGatewayServerStatusSchema,
  McpGatewaySetPermissionsInputSchema,
  McpGatewayToolAnnotationsSchema,
  McpGatewayToolAvailabilitySchema,
  McpGatewayToolNameSchema,
  McpGatewayTraceStatusSchema,
  McpGatewayUpdateInputSchema
} from './mcp-gateway-schemas.js';
import { OAuthGrantSettingsUpdateInputSchema, OAuthRedirectUrisUpdateInputSchema } from './oauth-grant-settings.js';
import { OAuthClientRegistrationInputSchema } from './oauth-client-registration.js';
import { ModelConnectionVerifyInputSchema } from './model-verification-schemas.js';
import {
  RuntimeAccountCreateInputSchema,
  RuntimeAccountRevisionInputSchema,
  RuntimeAccountSignInRefInputSchema,
  RuntimeAccountSignInStartInputSchema
} from './runtime-accounts-api.js';
import { ModelSpendPolicyDeleteInputSchema, ModelSpendPolicyInputSchema } from './model-spend-schemas.js';
import {
  PackageOverviewInputSchema, PackagePlanApproveInputSchema, PackagePlanListInputSchema, PackagePlanRejectInputSchema, PackageRemoveInputSchema, PackageRollbackInputSchema
} from './package-schemas.js';
import { SkillsExtGetInputSchema, SkillsExtListInputSchema, SkillsExtReadInputSchema } from './skills-extension.js';
import {
  TerminalCloseInputSchema,
  TerminalInputInputSchema,
  TerminalListInputSchema,
  TerminalOpenInputSchema,
  TerminalReadInputSchema,
  TerminalResizeInputSchema
} from './terminal-schemas.js';

export const InternalRunnerOperationSchema = z.enum([
  'workspace_detail',
  'workspace_close_fenced',
  'toolkits_list',
  'toolkits_preview',
  'settings_get',
  'settings_update',
  'settings_network_check',
  'oauth_settings_get',
  'oauth_settings_update',
  'oauth_redirect_uris_update',
  'oauth_client_register',
  'terminal_open',
  'terminal_read',
  'terminal_input',
  'terminal_resize',
  'terminal_close',
  'terminal_list'
]);

const workspaceDetailRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('workspace_detail'),
  input: z.object({ workspaceId: WorkspaceIdSchema }).strict()
}).strict();

const workspaceCloseFencedRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('workspace_close_fenced'),
  input: z.object({
    workspaceId: WorkspaceIdSchema,
    expectedGeneration: z.number().int().positive()
  }).strict()
}).strict();
const toolkitsListRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('toolkits_list'),
  input: z.object({}).strict()
}).strict();

const toolkitsPreviewRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('toolkits_preview'),
  input: z.object({
    toolkits: z.array(ToolkitSelectionSchema).max(8)
  }).strict()
}).strict();

const settingsGetRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('settings_get'),
  input: z.object({}).strict()
}).strict();

const settingsUpdateRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('settings_update'),
  input: InstanceSettingsUpdateInputSchema
}).strict();

const settingsNetworkCheckRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('settings_network_check'),
  input: z.object({}).strict()
}).strict();

const oauthSettingsGetRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('oauth_settings_get'),
  input: z.object({}).strict()
}).strict();

const oauthSettingsUpdateRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('oauth_settings_update'),
  input: OAuthGrantSettingsUpdateInputSchema
}).strict();

const oauthRedirectUrisUpdateRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('oauth_redirect_uris_update'),
  input: OAuthRedirectUrisUpdateInputSchema
}).strict();

const oauthClientRegisterRequest = z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal('oauth_client_register'),
  input: OAuthClientRegistrationInputSchema
}).strict();

const terminalRequest = <Operation extends string, Input extends z.ZodTypeAny>(operation: Operation, input: Input) => z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal(operation),
  input
}).strict();

const terminalOpenRequest = terminalRequest('terminal_open', TerminalOpenInputSchema);
const terminalReadRequest = terminalRequest('terminal_read', TerminalReadInputSchema);
const terminalInputRequest = terminalRequest('terminal_input', TerminalInputInputSchema);
const terminalResizeRequest = terminalRequest('terminal_resize', TerminalResizeInputSchema);
const terminalCloseRequest = terminalRequest('terminal_close', TerminalCloseInputSchema);
const terminalListRequest = terminalRequest('terminal_list', TerminalListInputSchema);

export const InternalRunnerRequestSchema = z.discriminatedUnion('operation', [
  workspaceDetailRequest,
  workspaceCloseFencedRequest,
  toolkitsListRequest,
  toolkitsPreviewRequest,
  settingsGetRequest,
  settingsUpdateRequest,
  settingsNetworkCheckRequest,
  oauthSettingsGetRequest,
  oauthSettingsUpdateRequest,
  oauthRedirectUrisUpdateRequest,
  oauthClientRegisterRequest,
  terminalOpenRequest,
  terminalReadRequest,
  terminalInputRequest,
  terminalResizeRequest,
  terminalCloseRequest,
  terminalListRequest
]);

export const InternalRunnerResponseSchema = ToolResultSchema;

const internalId = (prefix: string) => z.string()
  .regex(new RegExp(`^${prefix}_[A-Za-z0-9_-]{20,80}$`), `invalid ${prefix} identifier`);
const generation = z.number().int().positive();
const name = z.string().trim().min(1).max(100);
const skillName = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/, 'invalid skill name');
const registryPath = z.string().min(1).max(1_024).refine((value) => {
  const normalized = value.replaceAll('\\', '/');
  return !normalized.startsWith('/') && !/^[A-Za-z]:/.test(normalized) && !normalized.split('/').includes('..') && !normalized.includes('\0');
}, 'path must stay repository-relative');

export const MetadataRunnerOperationSchema = z.enum([
  'project_list', 'project_create', 'project_update', 'project_delete',
  'project_defaults_get', 'project_defaults_set', 'project_knowledge_suggestion_list', 'project_knowledge_suggestion_review',
  'environment_list', 'environment_create', 'environment_update', 'environment_delete',
  'secret_list', 'secret_create', 'secret_rotate', 'secret_update', 'secret_delete', 'secret_bulk_apply',
  'global_secret_list', 'global_secret_create', 'global_secret_rotate', 'global_secret_update', 'global_secret_delete', 'global_secret_bulk_apply',
  'audit_list',
  'artifact_list', 'artifact_snapshot', 'artifact_read', 'artifact_restore', 'artifact_delete',
  'github_status', 'github_setup_begin', 'github_authorize_begin', 'github_setup_complete', 'github_reconcile', 'github_disconnect', 'github_user_disconnect', 'github_repository_list',
  'privilege_grant_list', 'privilege_grant_approve', 'privilege_grant_reject',
  'package_overview', 'package_plan_list', 'package_plan_approve', 'package_plan_reject', 'package_rollback', 'package_remove',
  'model_credential_list', 'model_credential_create', 'model_credential_rotate', 'model_credential_delete',
  'runtime_account_list', 'runtime_account_create', 'runtime_account_revoke', 'runtime_account_delete',
  'runtime_account_signin_start', 'runtime_account_signin_status', 'runtime_account_signin_cancel',
  'agent_launch_options',
  'model_profile_list', 'model_profile_create', 'model_profile_update', 'model_profile_activate', 'model_profile_disable', 'model_profile_delete',
  'model_profile_validate', 'model_default_profile_get', 'model_default_profile_set',
  'model_config_status', 'model_provider_list',
  'model_catalog_search', 'model_catalog_refresh',
  'model_connection_verify',
  'model_spend_summary', 'model_spend_policy_list', 'model_spend_policy_set', 'model_spend_policy_delete',
  'knowledge_dashboard_list', 'knowledge_dashboard_get', 'knowledge_dashboard_create', 'knowledge_dashboard_update',
  'knowledge_dashboard_delete', 'knowledge_dashboard_search', 'knowledge_dashboard_graph',
  'knowledge_dashboard_link_create', 'knowledge_dashboard_link_delete', 'knowledge_dashboard_migrate_memories',
  'mcp_server_list', 'mcp_server_get', 'mcp_server_create', 'mcp_server_update', 'mcp_server_delete',
  'mcp_server_set_enabled', 'mcp_server_set_permissions', 'mcp_server_replace_tools', 'mcp_server_connection_result',
  'mcp_server_get_credentials', 'mcp_gateway_catalog', 'mcp_gateway_trace_append', 'mcp_gateway_trace_list',
  'mcp_oauth_status', 'mcp_oauth_flow_begin', 'mcp_oauth_flow_consume', 'mcp_oauth_grant_load', 'mcp_oauth_grant_save', 'mcp_oauth_grant_mark', 'mcp_oauth_disconnect',
  'skill_list', 'skill_get', 'skill_revision_list', 'skill_revision_get', 'skill_revision_diff', 'skill_restore', 'skill_revision_fork', 'skill_revision_create',
  'skill_create_custom', 'skill_update', 'skill_archive', 'skill_bulk', 'skill_usage', 'skill_search',
  'skill_archive_import',
  'skills_ext_list', 'skills_ext_get', 'skills_ext_read',
  'skill_import_start', 'skill_import_status', 'skill_import_cancel',
  'skill_set_list', 'skill_set_get', 'skill_set_create', 'skill_set_update', 'skill_set_delete', 'skill_set_preview',
  'toolkit_registry_list', 'toolkit_registry_update', 'toolkit_registry_refresh',
  'skill_suggest', 'typesafe_status',
  'decision_rerank_tools', 'decision_select_tests', 'decision_plane_status',
  'integration_credential_list', 'integration_credential_create', 'integration_credential_rotate', 'integration_credential_delete'
]);

// A skill declares its version under the document's nested `metadata.version`. Validated here as
// well as in the runner so a malformed value is refused at the boundary instead of reaching storage.
const skillVersion = z.string().max(64).regex(
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
  'must be a semantic version'
);

/** The dashboard page GitHub returns to after a user authorization; the App's Callback URL. */
export const GITHUB_AUTHORIZATION_CALLBACK_PATH = '/dashboard/integrations/github';

/**
 * The OAuth `redirect_uri`: an origin plus the fixed callback path, nothing else. HTTPS is
 * required except on loopback, which local development uses.
 */
export const GitHubAuthorizationRedirectUriSchema = z.string().max(2_048).refine((value) => {
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) &&
      !url.username && !url.password && !url.search && !url.hash &&
      url.pathname === GITHUB_AUTHORIZATION_CALLBACK_PATH && url.toString() === value;
  } catch {
    return false;
  }
}, 'invalid GitHub authorization redirect URI');

/** SHA-256 (base64url) of the per-browser authorization nonce cookie. */
export const GitHubBrowserBindingSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * Starts a GitHub App user authorization. `bind` (the default, so every caller before purposes
 * existed keeps working) proves the user owns or administers one installation and then binds it.
 * `user` stores the principal's own user access token and names no installation. The runner keeps
 * the purpose with the stored one-time state and reads it back from there on completion; the
 * completion request carries none.
 */
export const GitHubAuthorizeBindInputSchema = z.object({
  purpose: z.literal('bind').default('bind'),
  installationId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  setupState: z.string().min(32).max(128).optional(),
  redirectUri: GitHubAuthorizationRedirectUriSchema,
  browserBinding: GitHubBrowserBindingSchema
}).strict();
export const GitHubAuthorizeUserInputSchema = z.object({
  purpose: z.literal('user'),
  redirectUri: GitHubAuthorizationRedirectUriSchema,
  browserBinding: GitHubBrowserBindingSchema
}).strict();
export const GitHubAuthorizeBeginInputSchema = z.union([GitHubAuthorizeBindInputSchema, GitHubAuthorizeUserInputSchema]);

const metadataInputs = {
  skill_suggest: SkillSuggestInputSchema,
  typesafe_status: z.object({}).strict(),
  decision_rerank_tools: DecisionRerankToolsInputSchema,
  decision_select_tests: DecisionSelectTestsInputSchema,
  decision_plane_status: z.object({}).strict(),
  integration_credential_list: z.object({}).strict(),
  integration_credential_create: IntegrationCredentialCreateInputSchema,
  integration_credential_rotate: IntegrationCredentialRotateInputSchema,
  integration_credential_delete: z.object({ credentialId: IntegrationCredentialIdSchema, expectedGeneration: generation }).strict(),
  project_list: z.object({}).strict(),
  project_create: z.object({ name, expectedGeneration: z.literal(0) }).strict(),
  project_update: z.object({ projectId: internalId('prj'), name, expectedGeneration: generation }).strict(),
  project_delete: z.object({ projectId: internalId('prj'), expectedGeneration: generation }).strict(),
  project_defaults_get: ProjectDefaultsGetInputSchema,
  project_defaults_set: ProjectDefaultsSetInputSchema,
  project_knowledge_suggestion_list: ProjectKnowledgeSuggestionListInputSchema,
  project_knowledge_suggestion_review: ProjectKnowledgeSuggestionReviewInputSchema,
  environment_list: z.object({ projectId: internalId('prj') }).strict(),
  environment_create: z.object({ projectId: internalId('prj'), name, expectedGeneration: z.literal(0) }).strict(),
  environment_update: z.object({ environmentId: internalId('env'), name, expectedGeneration: generation }).strict(),
  environment_delete: z.object({ environmentId: internalId('env'), expectedGeneration: generation }).strict(),
  secret_list: z.object({ environmentId: internalId('env') }).strict(),
  secret_create: z.object({ environmentId: internalId('env'), name: SecretNameSchema, value: SecretValueSchema, description: SecretDescriptionSchema.optional(), purpose: SecretPurposeSchema.optional(), expectedGeneration: z.literal(0) }).strict(),
  secret_rotate: z.object({ environmentId: internalId('env'), name: SecretNameSchema, value: SecretValueSchema, description: SecretDescriptionSchema.optional(), purpose: SecretPurposeSchema.optional(), expectedGeneration: generation }).strict(),
  secret_update: z.object({ environmentId: internalId('env'), name: SecretNameSchema, description: SecretDescriptionSchema.optional(), expectedGeneration: generation }).strict(),
  secret_delete: z.object({ environmentId: internalId('env'), name: SecretNameShapeSchema, expectedGeneration: generation }).strict(),
  secret_bulk_apply: z.object({
    environmentId: internalId('env'),
    items: z.array(z.object({
      name: SecretNameSchema,
      value: SecretValueSchema,
      description: SecretDescriptionSchema.optional(),
      purpose: SecretPurposeSchema.optional(),
      action: z.enum(['create', 'rotate']),
      expectedGeneration: z.number().int().min(0)
    })).min(1).max(200)
  }).strict(),
  global_secret_list: z.object({}).strict(),
  global_secret_create: z.object({ name: SecretNameSchema, value: SecretValueSchema, description: SecretDescriptionSchema.optional(), purpose: SecretPurposeSchema.optional(), expectedGeneration: z.literal(0) }).strict(),
  global_secret_rotate: z.object({ name: SecretNameSchema, value: SecretValueSchema, description: SecretDescriptionSchema.optional(), purpose: SecretPurposeSchema.optional(), expectedGeneration: generation }).strict(),
  global_secret_update: z.object({ name: SecretNameSchema, description: SecretDescriptionSchema.optional(), expectedGeneration: generation }).strict(),
  global_secret_delete: z.object({ name: SecretNameShapeSchema, expectedGeneration: generation }).strict(),
  global_secret_bulk_apply: z.object({
    items: z.array(z.object({
      name: SecretNameSchema,
      value: SecretValueSchema,
      description: SecretDescriptionSchema.optional(),
      purpose: SecretPurposeSchema.optional(),
      action: z.enum(['create', 'rotate']),
      expectedGeneration: z.number().int().min(0)
    })).min(1).max(200)
  }).strict(),
  audit_list: z.object({ cursor: internalId('aud').optional(), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  artifact_list: z.object({ cursor: z.string().max(256).optional(), limit: z.number().int().min(1).max(100).default(50) }).strict(),
  artifact_snapshot: z.object({
    workspaceId: WorkspaceIdSchema, path: z.string().min(1).max(1_024), logicalName: z.string().min(1).max(128),
    projectId: internalId('prj').optional(), environmentId: internalId('env').optional(),
    retentionSeconds: z.number().int().min(60).max(2_592_000).optional(), expectedGeneration: z.literal(0)
  }).strict(),
  artifact_read: z.object({
    artifactId: internalId('art'),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(1_048_576).default(65_536)
  }).strict(),
  artifact_restore: z.object({
    artifactId: internalId('art'),
    workspaceId: WorkspaceIdSchema,
    path: z.string().min(1).max(1_024),
    overwrite: z.boolean().default(false),
    expectedSha256: z.string().length(64).optional()
  }).strict(),
  artifact_delete: z.object({ artifactId: internalId('art'), expectedGeneration: generation }).strict(),
  github_status: z.object({}).strict(),
  github_setup_begin: z.object({ expectedAccountId: z.string().min(1).max(100).optional() }).strict(),
  // The BFF derives `redirectUri` from the verified request origin and `browserBinding` from an
  // HttpOnly cookie it set on this browser; the browser supplies neither directly. `purpose` is
  // chosen here only to start a flow: completion reads it back from the stored state.
  github_authorize_begin: GitHubAuthorizeBeginInputSchema,
  github_setup_complete: z.object({
    state: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
    code: z.string().regex(/^[A-Za-z0-9_.-]{1,256}$/),
    browserBinding: GitHubBrowserBindingSchema
  }).strict(),
  github_reconcile: z.object({ installationId: z.string().min(1).max(100).optional() }).strict(),
  github_disconnect: z.object({ installationId: z.string().min(1).max(100) }).strict(),
  // Disconnects the principal's own GitHub user authorization. It names nothing: a principal has one.
  github_user_disconnect: z.object({}).strict(),
  // The listing behind github_repositories_list. The dashboard GET reads with `sync: false` (stored
  // installation grants, never rewritten); only its CSRF-protected refresh POST sends `sync: true`, which
  // reconciles the bound installations and so rewrites their grants.
  github_repository_list: z.object({ refresh: z.boolean().default(false), sync: z.boolean().default(false) }).strict(),
  privilege_grant_list: z.object({ workspaceId: WorkspaceIdSchema.optional() }).strict(),
  privilege_grant_approve: z.object({ grantId: z.string().min(1).max(128) }).strict(),
  privilege_grant_reject: z.object({ grantId: z.string().min(1).max(128) }).strict(),
  package_overview: PackageOverviewInputSchema,
  package_plan_list: PackagePlanListInputSchema,
  package_plan_approve: PackagePlanApproveInputSchema,
  package_plan_reject: PackagePlanRejectInputSchema,
  package_rollback: PackageRollbackInputSchema,
  package_remove: PackageRemoveInputSchema,
  model_credential_list: z.object({}).strict(),
  model_credential_create: ProviderCredentialInputSchema,
  model_credential_rotate: z.object({
    credentialId: ModelCredentialIdSchema,
    apiKey: z.string().min(1).max(4096),
    secretReference: z.string().max(256).optional(),
    expectedGeneration: generation
  }).strict(),
  model_credential_delete: z.object({ credentialId: ModelCredentialIdSchema, expectedGeneration: generation }).strict(),
  runtime_account_list: z.object({}).strict(),
  runtime_account_create: RuntimeAccountCreateInputSchema,
  runtime_account_revoke: RuntimeAccountRevisionInputSchema,
  runtime_account_delete: RuntimeAccountRevisionInputSchema,
  runtime_account_signin_start: RuntimeAccountSignInStartInputSchema,
  runtime_account_signin_status: RuntimeAccountSignInRefInputSchema,
  runtime_account_signin_cancel: RuntimeAccountSignInRefInputSchema,
  agent_launch_options: z.object({}).strict(),
  model_profile_list: z.object({}).strict(),
  model_profile_create: AgentModelProfileInputSchema,
  model_profile_update: AgentModelProfileUpdateInputSchema.extend({ profileId: ModelProfileIdSchema }).strict(),
  model_profile_activate: z.object({ profileId: ModelProfileIdSchema, expectedGeneration: generation }).strict(),
  model_profile_disable: z.object({ profileId: ModelProfileIdSchema, expectedGeneration: generation }).strict(),
  model_profile_delete: z.object({ profileId: ModelProfileIdSchema, expectedGeneration: generation }).strict(),
  model_profile_validate: ModelProfileValidateInputSchema,
  model_default_profile_get: z.object({}).strict(),
  model_default_profile_set: AgentModelDefaultProfileSetInputSchema,
  model_config_status: z.object({}).strict(),
  model_provider_list: z.object({}).strict(),
  model_catalog_search: ModelCatalogSearchInputSchema,
  model_catalog_refresh: ModelCatalogRefreshInputSchema,
  model_connection_verify: ModelConnectionVerifyInputSchema,
  model_spend_summary: z.object({}).strict(),
  model_spend_policy_list: z.object({}).strict(),
  model_spend_policy_set: ModelSpendPolicyInputSchema,
  model_spend_policy_delete: ModelSpendPolicyDeleteInputSchema,
  knowledge_dashboard_list: z.object({
    kind: KnowledgeKindSchema.optional(),
    scope: KnowledgeScopeSchema.optional(),
    projectId: internalId('prj').optional(),
    journalType: JournalTypeSchema.optional(),
    tags: z.array(KnowledgeTagSchema).max(16).optional(),
    tagMatch: z.enum(['all', 'any']).default('all'),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().max(256).optional()
  }).strict(),
  knowledge_dashboard_get: z.object({
    id: KnowledgeItemIdSchema
  }).strict(),
  knowledge_dashboard_create: z.object({
    kind: KnowledgeKindSchema.default('memory'),
    scope: KnowledgeScopeSchema.default('owner'),
    projectId: internalId('prj').optional(),
    workspaceId: WorkspaceIdSchema.optional(),
    title: z.string().min(1).max(120),
    content: z.string().max(262_144),
    journalType: JournalTypeSchema.optional(),
    occurredAt: z.number().int().positive().optional(),
    tags: z.array(KnowledgeTagSchema).max(16).default([]),
    retentionSeconds: z.number().int().min(60).max(31_536_000).optional(),
    expectedGeneration: z.literal(0)
  }).strict().refine((input) => input.scope !== 'repository', {
    // A repository key is derived from a workspace checkout URL; the Dashboard has no checkout to derive it from.
    message: 'repository-scoped knowledge is created from a workspace (knowledge_create) or by the memory migration',
    path: ['scope']
  }),
  knowledge_dashboard_update: z.object({
    id: KnowledgeItemIdSchema,
    title: z.string().min(1).max(120).optional(),
    content: z.string().max(262_144).optional(),
    journalType: JournalTypeSchema.optional(),
    occurredAt: z.number().int().positive().optional(),
    tags: z.array(KnowledgeTagSchema).max(16).optional(),
    retentionSeconds: z.number().int().min(60).max(31_536_000).optional(),
    expectedGeneration: generation
  }).strict(),
  knowledge_dashboard_delete: z.object({
    id: KnowledgeItemIdSchema,
    expectedGeneration: generation
  }).strict(),
  knowledge_dashboard_search: z.object({
    query: z.string().min(1).max(512),
    kinds: z.array(KnowledgeKindSchema).max(KNOWLEDGE_KINDS.length).optional(),
    scope: KnowledgeScopeSchema.optional(),
    projectId: internalId('prj').optional(),
    journalType: JournalTypeSchema.optional(),
    tags: z.array(KnowledgeTagSchema).max(16).optional(),
    tagMatch: z.enum(['all', 'any']).default('all'),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.string().max(256).optional()
  }).strict(),
  knowledge_dashboard_graph: z.object({
    rootId: KnowledgeItemIdSchema.optional(),
    depth: z.number().int().min(1).max(3).default(1),
    maxNodes: z.number().int().min(1).max(200).default(50),
    kinds: z.array(KnowledgeKindSchema).max(KNOWLEDGE_KINDS.length).optional(),
    projectId: internalId('prj').optional()
  }).strict(),
  knowledge_dashboard_link_create: z.object({
    sourceId: KnowledgeItemIdSchema,
    targetId: KnowledgeItemIdSchema,
    relation: KnowledgeRelationSchema.default('relates-to'),
    expectedGeneration: z.literal(0)
  }).strict(),
  knowledge_dashboard_link_delete: z.object({
    linkId: KnowledgeLinkIdSchema.optional(),
    sourceId: KnowledgeItemIdSchema.optional(),
    targetId: KnowledgeItemIdSchema.optional(),
    relation: KnowledgeRelationSchema.optional(),
    expectedGeneration: generation.optional()
  }).strict(),
  knowledge_dashboard_migrate_memories: KnowledgeMemoryMigrationInputSchema,
  mcp_server_list: z.object({}).strict(),
  mcp_server_get: z.object({ serverId: internalId('mcps') }).strict(),
  mcp_server_create: McpGatewayCreateInputSchema,
  mcp_server_update: McpGatewayUpdateInputSchema.extend({ serverId: internalId('mcps') }),
  mcp_server_delete: z.object({ serverId: internalId('mcps'), expectedGeneration: generation }).strict(),
  mcp_server_set_enabled: z.object({
    serverId: internalId('mcps'),
    enabled: z.boolean(),
    expectedGeneration: generation
  }).strict(),
  mcp_server_set_permissions: McpGatewaySetPermissionsInputSchema
    .omit({ serverId: true, expectedGeneration: true })
    .extend({ serverId: internalId('mcps'), expectedGeneration: generation }),
  mcp_server_replace_tools: z.object({
    serverId: internalId('mcps'),
    tools: z.array(z.object({
      upstreamName: McpGatewayToolNameSchema,
      description: z.string().max(2_000),
      inputSchema: z.unknown(),
      annotations: McpGatewayToolAnnotationsSchema.nullable().default(null),
      availability: McpGatewayToolAvailabilitySchema,
      schemaBytes: z.number().int().min(0)
    }).strict()).max(2_000),
    status: McpGatewayServerStatusSchema.default('connected'),
    cap: z.number().int().min(1).max(2_000).default(500)
  }).strict(),
  mcp_server_connection_result: z.object({
    serverId: internalId('mcps'),
    status: McpGatewayServerStatusSchema,
    error: z.string().max(2_000).nullable().default(null)
  }).strict(),
  mcp_server_get_credentials: z.object({
    serverId: internalId('mcps'),
    toolName: z.string().max(120).optional(),
    purpose: McpGatewayCredentialPurposeSchema
  }).strict(),
  mcp_gateway_catalog: McpGatewayCatalogFilterSchema,
  mcp_oauth_status: z.object({ serverId: internalId('mcps') }).strict(),
  mcp_oauth_flow_begin: z.object({
    serverId: internalId('mcps'),
    stateHash: z.string().regex(/^[0-9a-f]{64}$/),
    expectedIssuer: z.string().min(1).max(2_048),
    scopes: McpGatewayOAuthScopesSchema.nullable().default(null),
    blob: z.string().min(2).max(131_072)
  }).strict(),
  // The flow row, not the browser, names the server: the callback only carries `state`.
  mcp_oauth_flow_consume: z.object({
    stateHash: z.string().regex(/^[0-9a-f]{64}$/)
  }).strict(),
  mcp_oauth_grant_load: z.object({ serverId: internalId('mcps') }).strict(),
  mcp_oauth_grant_save: z.object({
    serverId: internalId('mcps'),
    expectedGeneration: z.number().int().min(0),
    issuer: z.string().min(1).max(2_048),
    registrationMode: McpGatewayOAuthRegistrationModeSchema,
    grantedScopes: z.string().max(4_096).nullable().default(null),
    requestedScopes: z.string().max(4_096).nullable().default(null),
    expiresAt: z.number().int().positive().nullable().default(null),
    refreshed: z.boolean().default(false),
    blob: z.string().min(2).max(131_072)
  }).strict(),
  mcp_oauth_grant_mark: z.object({
    serverId: internalId('mcps'),
    state: z.enum(['authorizing', 'reauthorization_required', 'error']),
    error: z.string().max(2_000).nullable().default(null)
  }).strict(),
  mcp_oauth_disconnect: z.object({
    serverId: internalId('mcps'),
    revocation: z.enum(['attempted', 'unsupported', 'failed']).nullable().default(null)
  }).strict(),
  mcp_gateway_trace_append: z.object({
    serverId: internalId('mcps').nullable().default(null),
    serverName: McpGatewayServerNameSchema,
    tool: z.string().max(190).nullable().default(null),
    operation: z.string().trim().min(1).max(32),
    clientId: z.string().max(120).nullable().default(null),
    durationMs: z.number().int().min(0),
    status: McpGatewayTraceStatusSchema,
    errorCode: z.string().max(64).nullable().default(null),
    errorMessage: z.string().max(4_000).nullable().default(null),
    requestBytes: z.number().int().min(0).nullable().default(null),
    responseBytes: z.number().int().min(0).nullable().default(null),
    /**
     * Resolved credential values must never be sent to the runner. This wire field
     * exists only for runner-local tests; the API must always pass an empty array.
     */
    secrets: z.array(z.string().min(1).max(4_096)).max(8).default([]),
    maxRows: z.number().int().min(100).max(1_000_000).default(20_000)
  }).strict(),
  mcp_gateway_trace_list: z.object({
    serverId: internalId('mcps').optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().max(256).optional()
  }).strict(),
  skill_list: z.object({
    state: z.enum(['enabled', 'disabled', 'archived']).optional(),
    kind: z.enum(['built-in', 'owner', 'workspace', 'repository', 'registry']).optional(),
    provider: z.enum(['skills-sh', 'skillx', 'git', 'custom']).optional(),
    limit: z.number().int().min(1).max(200).default(50)
  }).strict(),
  skill_get: z.object({ skillId: SkillSourceIdSchema }).strict(),
  skill_revision_list: z.object({ skillId: SkillSourceIdSchema, limit: z.number().int().min(1).max(200).default(50) }).strict(),
  skill_revision_get: z.object({ skillId: SkillSourceIdSchema, revisionId: SkillRevisionIdSchema }).strict(),
  skill_revision_diff: z.object({ skillId: SkillSourceIdSchema, fromRevisionId: SkillRevisionIdSchema, toRevisionId: SkillRevisionIdSchema }).strict(),
  skill_restore: z.object({ skillId: SkillSourceIdSchema, revisionId: SkillRevisionIdSchema, expectedGeneration: generation }).strict(),
  skill_revision_fork: z.object({
    skillId: SkillSourceIdSchema,
    revisionId: SkillRevisionIdSchema,
    slug: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
    displayName: name,
    expectedGeneration: z.literal(0)
  }).strict(),
  skill_revision_create: z.object({
    skillId: SkillSourceIdSchema,
    instructions: z.string().min(1).max(200_000),
    // Unlike a metadata update, this targets a source that may never have been edited, and a source that
    // has never been edited sits at generation 0. Requiring a positive generation here would make the
    // first edit of every newly created skill impossible.
    expectedGeneration: z.number().int().min(0),
    version: skillVersion.optional()
  }).strict(),
  skill_create_custom: z.object({
    slug: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/),
    displayName: name,
    description: z.string().max(2_000).default(''),
    tags: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
    instructions: z.string().min(1).max(65_536).refine((value) => !value.includes('\0'), 'instructions cannot contain null bytes'),
    hasExecutableAssets: z.boolean().default(false),
    expectedGeneration: z.literal(0),
    version: skillVersion.optional()
  }).strict(),
  skill_archive_import: z.object({
    // Base64 of the archive. The bound is the 8 MiB decoded cap plus the 4/3 encoding overhead, so an
    // oversized upload is refused here, before anything decodes it.
    archiveBase64: z.string().min(1).max(11_184_816),
    expectedGeneration: z.literal(0)
  }).strict(),
  // The skills extension surface. These stay internal: the API publishes them as extension methods and
  // resource reads, never as catalogue tools.
  skills_ext_list: SkillsExtListInputSchema,
  skills_ext_get: SkillsExtGetInputSchema,
  skills_ext_read: SkillsExtReadInputSchema,
  skill_update: z.object({
    skillId: SkillSourceIdSchema, displayName: name.optional(), description: z.string().max(2_000).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(16).optional(), expectedGeneration: generation
  }).strict(),
  skill_archive: z.object({ skillId: SkillSourceIdSchema, expectedGeneration: generation }).strict(),
  skill_bulk: z.object({
    action: z.enum(['enable', 'disable', 'archive']),
    skillIds: z.array(SkillSourceIdSchema).min(1).max(100),
    expectedGeneration: generation
  }).strict(),
  skill_usage: z.object({ skillId: SkillSourceIdSchema }).strict(),
  skill_search: z.object({
    query: z.string().min(1).max(200),
    providers: z.array(z.enum(['local', 'skills-sh', 'skillx'])).min(1).max(3).default(['local']),
    limit: z.number().int().min(1).max(50).default(20)
  }).strict(),
  skill_import_start: z.object({
    sourceKind: z.enum(['skills-sh', 'skillx', 'git']),
    sourceRef: z.string().min(1).max(300).refine((value) => !value.includes('\0'), 'source reference cannot contain null bytes'),
    ref: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
    subdirectory: registryPath.optional(),
    expectedGeneration: z.literal(0)
  }).strict(),
  skill_import_status: z.object({ jobId: SkillImportJobIdSchema }).strict(),
  skill_import_cancel: z.object({ jobId: SkillImportJobIdSchema, expectedGeneration: generation }).strict(),
  skill_set_list: z.object({ limit: z.number().int().min(1).max(200).default(50) }).strict(),
  skill_set_get: z.object({ skillSetId: SkillSetIdSchema }).strict(),
  skill_set_create: z.object({
    name,
    description: z.string().max(2_000).default(''),
    items: z.array(z.object({ skillSourceId: SkillSourceIdSchema, revisionId: SkillRevisionIdSchema, name: skillName })).max(128).default([]),
    expectedGeneration: z.literal(0)
  }).strict(),
  skill_set_update: z.object({
    skillSetId: SkillSetIdSchema, name: name.optional(), description: z.string().max(2_000).optional(),
    items: z.array(z.object({ skillSourceId: SkillSourceIdSchema, revisionId: SkillRevisionIdSchema, name: skillName })).max(128).optional(),
    expectedGeneration: generation
  }).strict(),
  skill_set_delete: z.object({ skillSetId: SkillSetIdSchema, expectedGeneration: generation }).strict(),
  skill_set_preview: z.object({
    skillSets: z.array(z.object({ skillSetId: SkillSetIdSchema, expectedGeneration: generation })).max(16),
    skillOverrides: z.record(z.string().regex(/^[A-Za-z0-9._-]{1,80}$/), SkillRevisionIdSchema)
      .refine((value) => Object.keys(value).length <= 128, 'at most 128 skill overrides').default({})
  }).strict(),
  toolkit_registry_list: z.object({ provider: z.enum(['skills-sh', 'skillx']).optional() }).strict(),
  toolkit_registry_update: z.object({
    provider: z.enum(['skills-sh', 'skillx']),
    slug: z.string().min(1).max(300),
    action: z.enum(['install', 'pin', 'enable', 'disable']),
    revisionId: SkillRevisionIdSchema.optional(),
    expectedGeneration: z.number().int().min(0)
  }).strict(),
  toolkit_registry_refresh: z.object({ provider: z.enum(['skills-sh', 'skillx']).optional() }).strict()
} as const;

const metadataRequest = <Operation extends keyof typeof metadataInputs>(operation: Operation) => z.object({
  version: z.literal(2),
  principal: RunnerPrincipalSelectorSchema,
  operation: z.literal(operation),
  input: metadataInputs[operation]
}).strict();

export const MetadataRunnerRequestSchema = z.discriminatedUnion('operation', [
  metadataRequest('project_list'), metadataRequest('project_create'), metadataRequest('project_update'), metadataRequest('project_delete'),
  metadataRequest('project_defaults_get'), metadataRequest('project_defaults_set'),
  metadataRequest('project_knowledge_suggestion_list'), metadataRequest('project_knowledge_suggestion_review'),
  metadataRequest('environment_list'), metadataRequest('environment_create'), metadataRequest('environment_update'), metadataRequest('environment_delete'),
  metadataRequest('secret_list'), metadataRequest('secret_create'), metadataRequest('secret_rotate'), metadataRequest('secret_update'), metadataRequest('secret_delete'), metadataRequest('secret_bulk_apply'),
  metadataRequest('global_secret_list'), metadataRequest('global_secret_create'), metadataRequest('global_secret_rotate'), metadataRequest('global_secret_update'), metadataRequest('global_secret_delete'), metadataRequest('global_secret_bulk_apply'),
  metadataRequest('audit_list'), metadataRequest('artifact_list'), metadataRequest('artifact_snapshot'),
  metadataRequest('artifact_read'), metadataRequest('artifact_restore'), metadataRequest('artifact_delete'),
  metadataRequest('github_status'), metadataRequest('github_setup_begin'), metadataRequest('github_authorize_begin'), metadataRequest('github_setup_complete'), metadataRequest('github_reconcile'), metadataRequest('github_disconnect'), metadataRequest('github_user_disconnect'), metadataRequest('github_repository_list'),
  metadataRequest('privilege_grant_list'), metadataRequest('privilege_grant_approve'), metadataRequest('privilege_grant_reject'),
  metadataRequest('package_overview'), metadataRequest('package_plan_list'), metadataRequest('package_plan_approve'),
  metadataRequest('package_plan_reject'), metadataRequest('package_rollback'), metadataRequest('package_remove'),
  metadataRequest('model_credential_list'), metadataRequest('model_credential_create'), metadataRequest('model_credential_rotate'), metadataRequest('model_credential_delete'),
  metadataRequest('runtime_account_list'), metadataRequest('runtime_account_create'), metadataRequest('runtime_account_revoke'), metadataRequest('runtime_account_delete'),
  metadataRequest('runtime_account_signin_start'), metadataRequest('runtime_account_signin_status'), metadataRequest('runtime_account_signin_cancel'),
  metadataRequest('agent_launch_options'),
  metadataRequest('model_profile_list'), metadataRequest('model_profile_create'), metadataRequest('model_profile_update'), metadataRequest('model_profile_activate'), metadataRequest('model_profile_disable'), metadataRequest('model_profile_delete'),
  metadataRequest('model_profile_validate'), metadataRequest('model_default_profile_get'), metadataRequest('model_default_profile_set'),
  metadataRequest('model_config_status'), metadataRequest('model_provider_list'),
  metadataRequest('model_catalog_search'), metadataRequest('model_catalog_refresh'),
  metadataRequest('model_connection_verify'),
  metadataRequest('model_spend_summary'), metadataRequest('model_spend_policy_list'),
  metadataRequest('model_spend_policy_set'), metadataRequest('model_spend_policy_delete'),
  metadataRequest('knowledge_dashboard_list'), metadataRequest('knowledge_dashboard_get'), metadataRequest('knowledge_dashboard_create'), metadataRequest('knowledge_dashboard_update'),
  metadataRequest('knowledge_dashboard_delete'), metadataRequest('knowledge_dashboard_search'), metadataRequest('knowledge_dashboard_graph'),
  metadataRequest('knowledge_dashboard_link_create'), metadataRequest('knowledge_dashboard_link_delete'), metadataRequest('knowledge_dashboard_migrate_memories'),
  metadataRequest('mcp_server_list'), metadataRequest('mcp_server_get'), metadataRequest('mcp_server_create'), metadataRequest('mcp_server_update'),
  metadataRequest('mcp_server_delete'), metadataRequest('mcp_server_set_enabled'), metadataRequest('mcp_server_set_permissions'),
  metadataRequest('mcp_server_replace_tools'), metadataRequest('mcp_server_connection_result'), metadataRequest('mcp_server_get_credentials'),
  metadataRequest('mcp_gateway_catalog'), metadataRequest('mcp_gateway_trace_append'), metadataRequest('mcp_gateway_trace_list'),
  metadataRequest('mcp_oauth_status'), metadataRequest('mcp_oauth_flow_begin'), metadataRequest('mcp_oauth_flow_consume'), metadataRequest('mcp_oauth_grant_load'), metadataRequest('mcp_oauth_grant_save'), metadataRequest('mcp_oauth_grant_mark'), metadataRequest('mcp_oauth_disconnect'),
  metadataRequest('skill_list'), metadataRequest('skill_get'), metadataRequest('skill_revision_list'),
  metadataRequest('skill_revision_get'), metadataRequest('skill_revision_diff'), metadataRequest('skill_restore'),
  metadataRequest('skill_create_custom'), metadataRequest('skill_update'), metadataRequest('skill_archive'),
  metadataRequest('skill_bulk'), metadataRequest('skill_usage'), metadataRequest('skill_search'),
  metadataRequest('skill_archive_import'),
  metadataRequest('skills_ext_list'), metadataRequest('skills_ext_get'), metadataRequest('skills_ext_read'),
  metadataRequest('skill_import_start'), metadataRequest('skill_import_status'), metadataRequest('skill_import_cancel'),
  metadataRequest('skill_revision_fork'),
  metadataRequest('skill_revision_create'),
  metadataRequest('skill_set_list'), metadataRequest('skill_set_get'), metadataRequest('skill_set_create'),
  metadataRequest('skill_set_update'), metadataRequest('skill_set_delete'), metadataRequest('skill_set_preview'),
  metadataRequest('toolkit_registry_list'), metadataRequest('toolkit_registry_update'), metadataRequest('toolkit_registry_refresh'),
  metadataRequest('skill_suggest'), metadataRequest('typesafe_status'),
  metadataRequest('decision_rerank_tools'), metadataRequest('decision_select_tests'), metadataRequest('decision_plane_status'),
  metadataRequest('integration_credential_list'), metadataRequest('integration_credential_create'),
  metadataRequest('integration_credential_rotate'), metadataRequest('integration_credential_delete')
]);

export type InternalRunnerOperation = z.infer<typeof InternalRunnerOperationSchema>;
export type InternalRunnerRequest = z.infer<typeof InternalRunnerRequestSchema>;
export type InternalRunnerResponse = z.infer<typeof InternalRunnerResponseSchema>;
export type MetadataRunnerOperation = z.infer<typeof MetadataRunnerOperationSchema>;
export type MetadataRunnerRequest = z.infer<typeof MetadataRunnerRequestSchema>;
