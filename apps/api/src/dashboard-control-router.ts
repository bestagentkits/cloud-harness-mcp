import { createHash, randomBytes } from 'node:crypto';
import express, { type NextFunction, type Response, type Router } from 'express';
import { API_KEY_MAX_EXPIRY_DAYS, RuntimeAccountCreateInputSchema, RuntimeAccountRevisionInputSchema, ApiKeyManagementResponseSchema, AutomationsRunnerDataSchemas, AutomationsRunnerRequestSchema, GITHUB_AUTHORIZATION_CALLBACK_PATH, McpEventSubscriptionIdSchema, McpEventsRunnerDataSchemas, MCP_GATEWAY_AUTHENTICATED_SSE_MESSAGE, PackagePlanApproveInputSchema, PackagePlanRejectInputSchema, PackageRemoveInputSchema, PackageRollbackInputSchema, type ApiConfig, type ApiKeyManagementOperation, type AutomationsRunnerErrorCode, type AutomationsRunnerOperation, type McpEventsRunnerRequest, type MetadataRunnerOperation, type RunnerPrincipalSelector, type RunnerResponse } from '@cloud-harness/contracts';
import { z } from 'zod';
import { sendRunnerResponse } from './dashboard-response.js';
import { registerAgentApprovalRoutes } from './dashboard-action-approvals-router.js';
import { registerApprovalFeedRoutes } from './dashboard-approvals-router.js';
import { registerInboxRoutes } from './dashboard-inbox-router.js';
import { registerAgentPolicyRoutes } from './dashboard-policies-router.js';
import { requireArchiveMediaType, SKILL_ARCHIVE_MEDIA_TYPES, SKILL_ARCHIVE_PATH } from './dashboard-security.js';
import type { DashboardRequest, DashboardRunnerClient } from './dashboard-types.js';
import { withPathIds } from './dashboard-path-ids.js';
import { validateGatewayEndpoint } from './mcp-gateway/url-policy.js';
import type { McpGatewayService } from './mcp-gateway/service.js';

const internalId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_-]{20,80}$`));
const generation = z.object({ expectedGeneration: z.number().int().positive() }).strict();
/** Only a single string query value is forwarded; a repeated or nested parameter becomes null and fails the runner schema. */
const queryText = (value: unknown): string | null => (typeof value === 'string' ? value : null);
/**
 * An optional query filter: absent or empty is omitted, a single value is forwarded, and a repeated
 * or nested parameter becomes null so the operation schema rejects it.
 */
const optionalQuery = (value: unknown): Record<string, string | null> | undefined => {
  if (value === undefined || value === '') return undefined;
  return { value: queryText(value) };
};
const queryFields = (query: Record<string, unknown>, names: readonly string[]): Record<string, unknown> => Object.fromEntries(
  names.flatMap((name) => { const entry = optionalQuery(query[name]); return entry ? [[name, entry.value]] : []; })
);
/** A decimal `field` (default `limit`) becomes a number; anything else is forwarded as-is so the schema rejects it. */
const withNumericField = (fields: Record<string, unknown>, field = 'limit'): Record<string, unknown> => {
  const value = fields[field];
  return typeof value === 'string' && /^\d{1,6}$/u.test(value) ? { ...fields, [field]: Number(value) } : fields;
};
const jsonObject = (value: unknown): Record<string, unknown> => (
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
);
const AUTOMATION_ERROR_STATUS: Partial<Record<AutomationsRunnerErrorCode, number>> = {
  NOT_FOUND: 404, INVALID_INPUT: 400, CONFLICT: 409, RESOURCE_EXHAUSTED: 429, UNAUTHORIZED: 403
};
const createName = z.object({ name: z.string().trim().min(1).max(100), expectedGeneration: z.literal(0) }).strict();
/** Mirrors the runner's archive cap, so an oversized upload is refused before anything decodes it. */
const SKILL_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Binds a GitHub user authorization to the browser that started it: the nonce lives only in an
 * HttpOnly cookie and the runner keeps its SHA-256. The cookie name carries a digest of the OAuth
 * `state` (the one value that comes back with the return), so two flows in two tabs each keep
 * their own nonce and completing one clears only its own cookie. The `__Host-` prefix stays, so the
 * cookie is Secure, host-only and path `/`. `SameSite=Lax` because the completing request follows a
 * cross-site return from github.com; it is still a CSRF-checked same-origin POST.
 */
const GITHUB_AUTHORIZATION_COOKIE_PREFIX = '__Host-ch-github-authorization-';
const GITHUB_AUTHORIZATION_COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const githubState = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
// `purpose` only starts a flow: `bind` (the default) names the installation to prove and bind, `user`
// stores the signed-in person's own GitHub user token and names none. Completion carries no purpose:
// the runner reads it from the state it stored, so the browser cannot choose it on return.
const githubAuthorizeBody = z.union([
  z.object({ purpose: z.literal('bind').optional(), installationId: z.string().regex(/^[1-9][0-9]{0,19}$/), state: githubState.optional() }).strict(),
  z.object({ purpose: z.literal('user') }).strict()
]);
const githubCompleteBody = z.object({ state: githubState, code: z.string().regex(/^[A-Za-z0-9_.-]{1,256}$/) }).strict();
const githubRepositoriesRefreshBody = z.object({ refresh: z.boolean().default(true) }).strict();
const browserBinding = (nonce: string) => createHash('sha256').update(nonce).digest('base64url');
const githubCookieName = (state: string) => `${GITHUB_AUTHORIZATION_COOKIE_PREFIX}${createHash('sha256').update(state).digest('base64url').slice(0, 22)}`;

function cookieValue(request: DashboardRequest, name: string): string | undefined {
  for (const part of (request.header('cookie') ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=') || undefined;
  }
  return undefined;
}

export function registerDashboardControlRoutes(
  router: Router,
  runner: DashboardRunnerClient,
  principal: (request: DashboardRequest, response: Response) => RunnerPrincipalSelector | undefined,
  config?: ApiConfig,
  gateway?: McpGatewayService
): void {
  router.get('/api/v1/projects', endpoint('project_list', () => ({})));
  router.post('/api/v1/projects', endpoint('project_create', (request) => createName.parse(request.body)));
  router.patch('/api/v1/projects/:projectId', endpoint('project_update', (request) => ({ projectId: internalId('prj').parse(request.params.projectId), ...createName.omit({ expectedGeneration: true }).extend({ expectedGeneration: z.number().int().positive() }).parse(request.body) })));
  router.delete('/api/v1/projects/:projectId', endpoint('project_delete', (request) => ({ projectId: internalId('prj').parse(request.params.projectId), ...generation.parse(request.body) })));
  router.get('/api/v1/projects/:projectId/defaults', endpoint('project_defaults_get', (request) => ({ projectId: internalId('prj').parse(request.params.projectId) })));
  router.put('/api/v1/projects/:projectId/defaults', endpoint('project_defaults_set', (request) => withPathIds(request.body, { projectId: internalId('prj').parse(request.params.projectId) })));
  router.get('/api/v1/projects/:projectId/knowledge-suggestions', endpoint('project_knowledge_suggestion_list', (request) => ({
    projectId: internalId('prj').parse(request.params.projectId),
    ...(request.query.status === undefined ? {} : { status: z.enum(['pending', 'accepted', 'dismissed']).parse(request.query.status) })
  })));
  router.post('/api/v1/knowledge-suggestions/:suggestionId/review', endpoint('project_knowledge_suggestion_review', (request) => withPathIds(request.body, { suggestionId: internalId('kns').parse(request.params.suggestionId) })));
  router.get('/api/v1/projects/:projectId/environments', endpoint('environment_list', (request) => ({ projectId: internalId('prj').parse(request.params.projectId) })));
  router.post('/api/v1/projects/:projectId/environments', endpoint('environment_create', (request) => ({ projectId: internalId('prj').parse(request.params.projectId), ...createName.parse(request.body) })));
  router.patch('/api/v1/environments/:environmentId', endpoint('environment_update', (request) => ({ environmentId: internalId('env').parse(request.params.environmentId), ...createName.omit({ expectedGeneration: true }).extend({ expectedGeneration: z.number().int().positive() }).parse(request.body) })));
  router.delete('/api/v1/environments/:environmentId', endpoint('environment_delete', (request) => ({ environmentId: internalId('env').parse(request.params.environmentId), ...generation.parse(request.body) })));
  router.get('/api/v1/environments/:environmentId/secrets', endpoint('secret_list', (request) => ({ environmentId: internalId('env').parse(request.params.environmentId) })));
  router.post('/api/v1/environments/:environmentId/secrets', endpoint('secret_create', (request) => withPathIds(request.body, { environmentId: internalId('env').parse(request.params.environmentId) })));
  router.post('/api/v1/environments/:environmentId/secrets/bulk', endpoint('secret_bulk_apply', (request) => withPathIds(request.body, { environmentId: internalId('env').parse(request.params.environmentId) })));
  router.put('/api/v1/environments/:environmentId/secrets/:name', endpoint('secret_rotate', (request) => withPathIds(request.body, { environmentId: internalId('env').parse(request.params.environmentId), name: request.params.name })));
  router.patch('/api/v1/environments/:environmentId/secrets/:name', endpoint('secret_update', (request) => withPathIds(request.body, { environmentId: internalId('env').parse(request.params.environmentId), name: request.params.name })));
  router.delete('/api/v1/environments/:environmentId/secrets/:name', endpoint('secret_delete', (request) => withPathIds(request.body, { environmentId: internalId('env').parse(request.params.environmentId), name: request.params.name })));
  router.get('/api/v1/secrets', endpoint('global_secret_list', () => ({})));
  router.post('/api/v1/secrets', endpoint('global_secret_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.post('/api/v1/secrets/bulk', endpoint('global_secret_bulk_apply', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.put('/api/v1/secrets/:name', endpoint('global_secret_rotate', (request) => withPathIds(request.body, { name: request.params.name })));
  router.patch('/api/v1/secrets/:name', endpoint('global_secret_update', (request) => withPathIds(request.body, { name: request.params.name })));
  router.delete('/api/v1/secrets/:name', endpoint('global_secret_delete', (request) => withPathIds(request.body, { name: request.params.name })));
  router.get('/api/v1/provider-credentials', endpoint('model_credential_list', () => ({})));
  router.post('/api/v1/provider-credentials', endpoint('model_credential_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.put('/api/v1/provider-credentials/:id/rotate', endpoint('model_credential_rotate', (request) => withPathIds(request.body, { credentialId: internalId('cred').parse(request.params.id) })));
  router.delete('/api/v1/provider-credentials/:id', endpoint('model_credential_delete', (request) => ({ credentialId: internalId('cred').parse(request.params.id), ...generation.parse(request.body) })));
  // Runtime accounts for the managed coding CLIs. An API-key account names a stored model credential by
  // id, never a key; a native sign-in relays only the provider's verification URL and one-time code.
  // Revoke and delete are fenced on the connection's grant revision.
  router.get('/api/v1/runtime-accounts', endpoint('runtime_account_list', () => ({})));
  // What the agent launch dialog may offer: engines, CLI versions and the account switches. No credential.
  router.get('/api/v1/agent-launch-options', endpoint('agent_launch_options', () => ({})));
  router.post('/api/v1/runtime-accounts', endpoint('runtime_account_create', (request) => RuntimeAccountCreateInputSchema.parse(request.body)));
  router.post('/api/v1/runtime-accounts/:connectionId/revoke', endpoint('runtime_account_revoke', (request) => RuntimeAccountRevisionInputSchema.parse(withPathIds(request.body, { connectionId: internalId('acct').parse(request.params.connectionId) }))));
  router.delete('/api/v1/runtime-accounts/:connectionId', endpoint('runtime_account_delete', (request) => RuntimeAccountRevisionInputSchema.parse(withPathIds(request.body, { connectionId: internalId('acct').parse(request.params.connectionId) }))));
  router.post('/api/v1/runtime-accounts/:connectionId/sign-in', endpoint('runtime_account_signin_start', (request) => ({ connectionId: internalId('acct').parse(request.params.connectionId) })));
  router.get('/api/v1/runtime-account-sign-ins/:signInId', endpoint('runtime_account_signin_status', (request) => ({ signInId: internalId('signin').parse(request.params.signInId) })));
  router.post('/api/v1/runtime-account-sign-ins/:signInId/cancel', endpoint('runtime_account_signin_cancel', (request) => ({ signInId: internalId('signin').parse(request.params.signInId) })));
  // Integration keys are write-only: the value travels inbound to the runner's keyring and every
  // response is metadata mapped through the strict credential key allowlist.
  router.get('/api/v1/integration-credentials', endpoint('integration_credential_list', () => ({})));
  router.post('/api/v1/integration-credentials', endpoint('integration_credential_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.put('/api/v1/integration-credentials/:id/rotate', endpoint('integration_credential_rotate', (request) => withPathIds(request.body, { credentialId: internalId('icr').parse(request.params.id) })));
  router.delete('/api/v1/integration-credentials/:id', endpoint('integration_credential_delete', (request) => ({ credentialId: internalId('icr').parse(request.params.id), ...generation.parse(request.body) })));
  router.get('/api/v1/typesafe/status', endpoint('typesafe_status', () => ({})));
  router.get('/api/v1/agent-model-profiles', endpoint('model_profile_list', () => ({})));
  // Skills. `limit` and the list filters default inside the operation schema, so the route only
  // parses the identifier it owns and lets the schema fill the rest.
  router.get('/api/v1/skills', endpoint('skill_list', () => ({})));
  // Registered before the identifier route: otherwise `search` is captured as a skill id and rejected
  // as a malformed identifier.
  router.get('/api/v1/skills/search', endpoint('skill_search', (request) => ({
    query: request.query.query,
    ...(request.query.providers ? { providers: String(request.query.providers).split(',') } : {})
  })));
  router.get('/api/v1/skills/:skillId', endpoint('skill_get', (request) => ({ skillId: internalId('sk').parse(request.params.skillId) })));
  router.get('/api/v1/skills/:skillId/revisions', endpoint('skill_revision_list', (request) => ({ skillId: internalId('sk').parse(request.params.skillId) })));
  router.get('/api/v1/skills/:skillId/revisions/:revisionId', endpoint('skill_revision_get', (request) => ({ skillId: internalId('sk').parse(request.params.skillId), revisionId: internalId('skrev').parse(request.params.revisionId) })));
  router.get('/api/v1/skills/:skillId/diff', endpoint('skill_revision_diff', (request) => ({
    skillId: internalId('sk').parse(request.params.skillId),
    fromRevisionId: internalId('skrev').parse(request.query.from),
    toRevisionId: internalId('skrev').parse(request.query.to)
  })));
  router.get('/api/v1/skills/:skillId/usage', endpoint('skill_usage', (request) => ({ skillId: internalId('sk').parse(request.params.skillId) })));
  router.get('/api/v1/skill-sets', endpoint('skill_set_list', () => ({})));
  router.post('/api/v1/skill-sets/preview', endpoint('skill_set_preview', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.get('/api/v1/toolkit-registry', endpoint('toolkit_registry_list', (request) => ({
    ...(request.query.provider ? { provider: String(request.query.provider) } : {})
  })));
  router.get('/api/v1/skill-sets/:skillSetId', endpoint('skill_set_get', (request) => ({ skillSetId: internalId('skset').parse(request.params.skillSetId) })));
  router.get('/api/v1/skill-imports/:jobId', endpoint('skill_import_status', (request) => ({ jobId: internalId('skjob').parse(request.params.jobId) })));
  // Without these two the import wizard had nothing to call: the job reader existed while nothing could
  // create a job or stop one, which is why the dialog's submit had no route to reach.
  router.post('/api/v1/skill-imports', endpoint('skill_import_start', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.post('/api/v1/skill-imports/:jobId/cancel', endpoint('skill_import_cancel', (request) => withPathIds(request.body, {
    jobId: internalId('skjob').parse(request.params.jobId)
  })));
  // A skills archive is a binary upload, so it cannot go through the JSON parser the rest of this
  // router uses: this route takes its own raw body under an explicit limit rather than inheriting a
  // JSON limit that would reject the request before the archive cap is ever checked. The bytes then
  // travel to the runner as base64 inside the existing envelope, because the API is forbidden from
  // writing into the runner's mounts.
  router.post(SKILL_ARCHIVE_PATH, requireArchiveMediaType, express.raw({ type: SKILL_ARCHIVE_MEDIA_TYPES, limit: SKILL_ARCHIVE_MAX_BYTES }), endpoint('skill_archive_import', (request) => ({
    archiveBase64: Buffer.isBuffer(request.body) ? request.body.toString('base64') : '',
    expectedGeneration: 0
  })));
  router.patch('/api/v1/skills/:skillId', endpoint('skill_update', (request) => withPathIds(request.body, { skillId: internalId('sk').parse(request.params.skillId) })));
  router.post('/api/v1/skills/:skillId/archive', endpoint('skill_archive', (request) => withPathIds(request.body, { skillId: internalId('sk').parse(request.params.skillId) })));
  router.post('/api/v1/skills/:skillId/restore', endpoint('skill_restore', (request) => withPathIds(request.body, { skillId: internalId('sk').parse(request.params.skillId) })));
  router.post('/api/v1/skill-sets', endpoint('skill_set_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.post('/api/v1/skills/bulk', endpoint('skill_bulk', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.post('/api/v1/skills', endpoint('skill_create_custom', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  // Editing instructions adds a revision instead of rewriting the last one, so a launch that pinned the
  // previous revision keeps resolving to the bytes it was verified against.
  router.post('/api/v1/skills/:skillId/revisions', endpoint('skill_revision_create', (request) => withPathIds(request.body, {
    skillId: internalId('sk').parse(request.params.skillId)
  })));
  // A fork starts a new source from the bytes a revision pinned, so it names both the source and the
  // revision rather than the source alone.
  router.post('/api/v1/skills/:skillId/revisions/:revisionId/fork', endpoint('skill_revision_fork', (request) => withPathIds(request.body, {
    skillId: internalId('sk').parse(request.params.skillId),
    revisionId: internalId('skrev').parse(request.params.revisionId)
  })));
  router.patch('/api/v1/skill-sets/:skillSetId', endpoint('skill_set_update', (request) => withPathIds(request.body, { skillSetId: internalId('skset').parse(request.params.skillSetId) })));
  router.delete('/api/v1/skill-sets/:skillSetId', endpoint('skill_set_delete', (request) => ({ skillSetId: internalId('skset').parse(request.params.skillSetId), ...generation.parse(request.body) })));
  router.post('/api/v1/agent-model-profiles', endpoint('model_profile_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  // A dry run of a create or update body; registered before any POST /:id route so "validate" is never read as an id.
  router.post('/api/v1/agent-model-profiles/validate', endpoint('model_profile_validate', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.patch('/api/v1/agent-model-profiles/:id', endpoint('model_profile_update', (request) => withPathIds(request.body, { profileId: request.params.id })));
  router.get('/api/v1/agent-model-default-profile', endpoint('model_default_profile_get', () => ({})));
  router.put('/api/v1/agent-model-default-profile', endpoint('model_default_profile_set', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.post('/api/v1/agent-model-profiles/:id/activate', endpoint('model_profile_activate', (request) => ({ profileId: request.params.id, ...generation.parse(request.body) })));
  router.post('/api/v1/agent-model-profiles/:id/disable', endpoint('model_profile_disable', (request) => ({ profileId: request.params.id, ...generation.parse(request.body) })));
  router.delete('/api/v1/agent-model-profiles/:id', endpoint('model_profile_delete', (request) => ({ profileId: request.params.id, ...generation.parse(request.body) })));
  router.get('/api/v1/agent-model-config-status', endpoint('model_config_status', () => ({})));
  router.get('/api/v1/model-providers', endpoint('model_provider_list', () => ({})));
  router.get('/api/v1/model-catalog', endpoint('model_catalog_search', (request) => ({
    provider: queryText(request.query.provider),
    ...(request.query.credentialId !== undefined ? { credentialId: queryText(request.query.credentialId) } : {}),
    ...(request.query.q !== undefined ? { query: queryText(request.query.q) } : {}),
    ...(request.query.cursor !== undefined ? { cursor: queryText(request.query.cursor) } : {}),
    ...(request.query.limit !== undefined ? { limit: Number(queryText(request.query.limit)) } : {}),
    ...(request.query.capability !== undefined ? { capability: queryText(request.query.capability) } : {})
  })));
  router.post('/api/v1/model-catalog/refresh', endpoint('model_catalog_refresh', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  // Spend figures are estimates from the runner's ledger; a policy is an upsert keyed by scope and period.
  router.get('/api/v1/model-spend', endpoint('model_spend_summary', () => ({})));
  router.get('/api/v1/model-spend/policies', endpoint('model_spend_policy_list', () => ({})));
  router.put('/api/v1/model-spend/policies', endpoint('model_spend_policy_set', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.delete('/api/v1/model-spend/policies/:id', endpoint('model_spend_policy_delete', (request) => ({ policyId: request.params.id, ...generation.parse(request.body) })));
  router.post('/api/v1/model-connection/verify', endpoint('model_connection_verify', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.get('/api/v1/decision-plane/status', endpoint('decision_plane_status', () => ({})));
  router.get('/api/v1/audit', endpoint('audit_list', (request) => ({ cursor: request.query.cursor, limit: Number(request.query.limit ?? 50) })));
  router.get('/api/v1/artifacts', endpoint('artifact_list', (request) => ({ cursor: request.query.cursor, limit: Number(request.query.limit ?? 50) })));
  router.post('/api/v1/artifacts', endpoint('artifact_snapshot', (request) => request.body as Record<string, unknown>));
  router.get('/api/v1/artifacts/:artifactId', endpoint('artifact_read', (request) => ({
    artifactId: internalId('art').parse(request.params.artifactId),
    offset: request.query.offset !== undefined ? Number(request.query.offset) : undefined,
    limit: request.query.limit !== undefined ? Number(request.query.limit) : undefined
  })));
  router.post('/api/v1/artifacts/:artifactId/restore', endpoint('artifact_restore', (request) => withPathIds(request.body, {
    artifactId: internalId('art').parse(request.params.artifactId)
  })));
  router.get('/api/v1/artifacts/:artifactId/download', async (request: DashboardRequest, response: Response, next: NextFunction): Promise<void> => {
    try {
      const selected = principal(request, response);
      if (!selected) return;
      if (!runner.callInternal) throw new Error('dashboard controls are unavailable');
      const artifactId = internalId('art').parse(request.params.artifactId);
      let offset = 0;
      let totalBytes = 0;
      let logicalName = 'artifact.bin';
      let expectedSha256 = '';
      const chunks: Buffer[] = [];
      while (true) {
        const res = await runner.callInternal('artifact_read', { artifactId, offset, limit: 1_048_576 }, selected);
        if (!res.ok) {
          const code = res.error?.code ?? 'INTERNAL_ERROR';
          const status = code === 'NOT_FOUND' ? 404 : 500;
          response.status(status).json({ error: code.toLowerCase(), message: res.error?.message ?? res.message });
          return;
        }
        const data = res.data as { logicalName: string; offset: number; bytesReturned: number; totalBytes: number; sha256: string; eof: boolean; content: string };
        logicalName = data.logicalName;
        totalBytes = data.totalBytes;
        expectedSha256 = data.sha256;
        if (data.bytesReturned > 0) {
          const buf = Buffer.from(data.content, 'base64');
          chunks.push(buf);
          offset += buf.byteLength;
        }
        if (data.eof || offset >= totalBytes) break;
      }
      const fullBuffer = Buffer.concat(chunks);
      const computedSha = createHash('sha256').update(fullBuffer).digest('hex');
      if (computedSha !== expectedSha256) {
        response.status(500).json({ error: 'internal_error', message: 'artifact download integrity verification failed' });
        return;
      }
      const sanitizedName = logicalName.replaceAll('"', '').replaceAll('\r', '').replaceAll('\n', '');
      response.setHeader('Content-Type', 'application/octet-stream');
      response.setHeader('Content-Disposition', `attachment; filename="${sanitizedName}"`);
      response.setHeader('Content-Length', String(fullBuffer.length));
      response.end(fullBuffer);
    } catch (error) { next(error); }
  });
  router.delete('/api/v1/artifacts/:artifactId', endpoint('artifact_delete', (request) => ({ artifactId: internalId('art').parse(request.params.artifactId), ...generation.parse(request.body) })));
  router.get('/api/v1/github', endpoint('github_status', () => ({})));
  // The read never reconciles: it lists the stored installation grants and the connected user's live access.
  router.get('/api/v1/github/repositories', endpoint('github_repository_list', () => ({ refresh: false, sync: false })));
  // Reconciling rewrites stored grants, so it is a mutation: POST, behind the session and CSRF checks. Only the
  // page's Refresh button sends it; opening the page never writes.
  router.post('/api/v1/github/repositories/refresh', endpoint('github_repository_list', (request) => ({
    refresh: githubRepositoriesRefreshBody.parse(request.body ?? {}).refresh, sync: true
  })));
  router.post('/api/v1/github/setup', endpoint('github_setup_begin', (request) => (request.body ?? {}) as Record<string, unknown>));
  // GitHub binding needs a user authorization that proves the GitHub user owns or administers the
  // installation. The browser names the installation (and the setup state when GitHub kept it);
  // the redirect URI comes from the Origin the security middleware already verified.
  router.post('/api/v1/github/authorize', endpoint('github_authorize_begin', (request, response) => {
    const body = githubAuthorizeBody.parse(request.body);
    const nonce = randomBytes(32).toString('base64url');
    response.locals.githubAuthorizationNonce = nonce;
    const redirectUri = new URL(GITHUB_AUTHORIZATION_CALLBACK_PATH, request.header('origin')).toString();
    if (body.purpose === 'user') return { purpose: 'user', redirectUri, browserBinding: browserBinding(nonce) };
    return {
      installationId: body.installationId,
      ...(body.state ? { setupState: body.state } : {}),
      redirectUri,
      browserBinding: browserBinding(nonce)
    };
  }, {
    // The cookie is named after the state the runner just issued, so it is set only on success.
    beforeSend: (result, _request, response) => {
      const data: unknown = result.ok ? result.data : undefined;
      const url = data && typeof data === 'object' && 'url' in data && typeof data.url === 'string' ? data.url : undefined;
      const state = url ? new URL(url).searchParams.get('state') : null;
      if (state) response.append('Set-Cookie', `${githubCookieName(state)}=${response.locals.githubAuthorizationNonce}; ${GITHUB_AUTHORIZATION_COOKIE_ATTRIBUTES}; Max-Age=600`);
    }
  }));
  router.post('/api/v1/github/complete', endpoint('github_setup_complete', (request, response) => {
    const body = githubCompleteBody.parse(request.body);
    const cookie = githubCookieName(body.state);
    const nonce = cookieValue(request, cookie);
    response.append('Set-Cookie', `${cookie}=; ${GITHUB_AUTHORIZATION_COOKIE_ATTRIBUTES}; Max-Age=0`);
    if (!nonce) {
      response.status(403).json({ error: 'forbidden', message: 'Finish the GitHub authorization in the browser that started it. Start the connection again.' });
      return undefined;
    }
    return { ...body, browserBinding: browserBinding(nonce) };
  }));
  router.post('/api/v1/github/reconcile', endpoint('github_reconcile', (request) => (request.body && typeof request.body === 'object' ? request.body as Record<string, unknown> : {})));
  router.delete('/api/v1/github/installations/:installationId', endpoint('github_disconnect', (request) => ({ installationId: request.params.installationId })));
  router.post('/api/v1/github/disconnect', endpoint('github_disconnect', (request) => request.body as Record<string, unknown>));
  // The signed-in person's own GitHub user connection. It names nothing, and the runner operates on
  // the verified principal alone, so no body is read.
  router.post('/api/v1/github/user/disconnect', endpoint('github_user_disconnect', () => ({})));
  router.get('/api/v1/privilege-grants', endpoint('privilege_grant_list', (request) => ({ ...(request.query.workspaceId ? { workspaceId: String(request.query.workspaceId) } : {}) })));
  router.post('/api/v1/privilege-grants/:grantId/approve', endpoint('privilege_grant_approve', (request) => ({ grantId: request.params.grantId })));
  router.post('/api/v1/privilege-grants/:grantId/reject', endpoint('privilege_grant_reject', (request) => ({ grantId: request.params.grantId })));
  // Managed packages. Approval posts the digest the operator was shown, so a plan that changed is refused.
  router.get('/api/v1/packages', endpoint('package_overview', () => ({})));
  router.get('/api/v1/package-plans', endpoint('package_plan_list', () => ({})));
  router.post('/api/v1/package-plans/:planId/approve', endpoint('package_plan_approve', (request) => PackagePlanApproveInputSchema.parse({
    planId: request.params.planId, ...z.object({ planDigest: z.string() }).strict().parse(request.body)
  })));
  router.post('/api/v1/package-plans/:planId/reject', endpoint('package_plan_reject', (request) => PackagePlanRejectInputSchema.parse({ planId: request.params.planId })));
  router.post('/api/v1/packages/rollback', endpoint('package_rollback', (request) => PackageRollbackInputSchema.parse(request.body)));
  router.post('/api/v1/packages/remove', endpoint('package_remove', (request) => PackageRemoveInputSchema.parse(request.body)));
  router.get('/api/v1/api-keys', apiKeyEndpoint('api_key_list', () => ({})));
  router.post('/api/v1/api-keys', apiKeyEndpoint('api_key_create', (request) => z.object({
    name: z.string().trim().min(1).max(100), expiresInDays: z.number().int().min(1).max(API_KEY_MAX_EXPIRY_DAYS)
  }).strict().parse(request.body)));
  router.delete('/api/v1/api-keys/:keyId', apiKeyEndpoint('api_key_revoke', (request) => ({
    keyId: internalId('apk').parse(request.params.keyId), ...generation.parse(request.body)
  })));
  // MCP Events subscriptions: visible and revocable here, never created here.
  router.get('/api/v1/event-subscriptions', eventsEndpoint(() => ({ operation: 'events_subscriptions_list', input: {} })));
  router.post('/api/v1/event-subscriptions/:subscriptionId/revoke', eventsEndpoint((request) => ({
    operation: 'events_subscription_revoke', input: { id: McpEventSubscriptionIdSchema.parse(request.params.subscriptionId) }
  })));
  // Webhook automations. Every route validates the complete runner request before forwarding it;
  // a connection's signing secret appears only in the create and rotate responses.
  router.get('/api/v1/automations/connections', automationsEndpoint('connections_list', () => ({})));
  router.post('/api/v1/automations/connections', automationsEndpoint('connection_create', (request) => jsonObject(request.body)));
  router.patch('/api/v1/automations/connections/:id', automationsEndpoint('connection_update', (request) => withPathIds(request.body, { id: request.params.id })));
  router.post('/api/v1/automations/connections/:id/rotate-secret', automationsEndpoint('connection_rotate_secret', (request) => withPathIds(request.body, { id: request.params.id })));
  router.delete('/api/v1/automations/connections/:id', automationsEndpoint('connection_delete', (request) => withPathIds(request.body, { id: request.params.id })));
  router.get('/api/v1/automations/rules', automationsEndpoint('rules_list', (request) => queryFields(request.query, ['connectionId'])));
  router.post('/api/v1/automations/rules', automationsEndpoint('rule_create', (request) => jsonObject(request.body)));
  router.patch('/api/v1/automations/rules/:id', automationsEndpoint('rule_update', (request) => withPathIds(request.body, { id: request.params.id })));
  router.delete('/api/v1/automations/rules/:id', automationsEndpoint('rule_delete', (request) => withPathIds(request.body, { id: request.params.id })));
  router.post('/api/v1/automations/rules/:id/preview', automationsEndpoint('rule_preview', (request) => withPathIds(request.body, { id: request.params.id })));
  router.get('/api/v1/automations/workflows', automationsEndpoint('workflows_list', (request) => withNumericField(queryFields(request.query, ['ruleId', 'state', 'publishState', 'limit']))));
  router.get('/api/v1/automations/workflows/:id', automationsEndpoint('workflow_get', (request) => ({ ...queryFields(request.query, ['actionsCursor']), id: request.params.id })));
  router.post('/api/v1/automations/workflows/:id/cancel', automationsEndpoint('workflow_cancel', (request) => withPathIds(request.body, { id: request.params.id })));
  router.get('/api/v1/automations/deliveries', automationsEndpoint('deliveries_list', (request) => withNumericField(queryFields(request.query, ['connectionId', 'state', 'limit']))));
  router.post('/api/v1/automations/deliveries/:id/replay', automationsEndpoint('delivery_replay', (request) => withPathIds(request.body, { id: request.params.id })));
  router.get('/api/v1/automations/health', automationsEndpoint('connection_health', (request) => queryFields(request.query, ['connectionId'])));
  router.get('/api/v1/automations/metrics', automationsEndpoint('automation_metrics', (request) => withNumericField(queryFields(request.query, ['windowDays']), 'windowDays')));
  registerAgentPolicyRoutes(router, runner, principal);
  registerInboxRoutes(router, runner, principal);
  registerAgentApprovalRoutes(router, runner, principal);
  registerApprovalFeedRoutes(router, runner, principal);
  router.get('/api/v1/knowledge', endpoint('knowledge_dashboard_list', (request) => ({
    ...(request.query.kind ? { kind: String(request.query.kind) } : {}),
    ...(request.query.scope ? { scope: String(request.query.scope) } : {}),
    ...(request.query.projectId ? { projectId: internalId('prj').parse(request.query.projectId) } : {}),
    ...(request.query.journalType ? { journalType: String(request.query.journalType) } : {}),
    ...(request.query.tags ? { tags: String(request.query.tags).split(',').map((t) => t.trim()).filter(Boolean) } : {}),
    ...(request.query.tagMatch ? { tagMatch: String(request.query.tagMatch) } : {}),
    ...(request.query.limit ? { limit: Number(request.query.limit) } : {}),
    ...(request.query.cursor ? { cursor: String(request.query.cursor) } : {})
  })));
  router.get('/api/v1/knowledge/:id', endpoint('knowledge_dashboard_get', (request) => ({ id: request.params.id })));
  router.post('/api/v1/knowledge', endpoint('knowledge_dashboard_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.put('/api/v1/knowledge/:id', endpoint('knowledge_dashboard_update', (request) => withPathIds(request.body, { id: request.params.id })));
  router.delete('/api/v1/knowledge/:id', endpoint('knowledge_dashboard_delete', (request) => ({ id: request.params.id, ...generation.parse(request.body) })));
  router.post('/api/v1/knowledge/search', endpoint('knowledge_dashboard_search', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.get('/api/v1/knowledge-graph', endpoint('knowledge_dashboard_graph', (request) => ({
    ...(request.query.rootId ? { rootId: String(request.query.rootId) } : {}),
    ...(request.query.depth ? { depth: Number(request.query.depth) } : {}),
    ...(request.query.maxNodes ? { maxNodes: Number(request.query.maxNodes) } : {}),
    ...(request.query.kinds ? { kinds: String(request.query.kinds).split(',').map((k) => k.trim()).filter(Boolean) } : {}),
    ...(request.query.projectId ? { projectId: internalId('prj').parse(request.query.projectId) } : {})
  })));
  router.post('/api/v1/knowledge/links', endpoint('knowledge_dashboard_link_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.delete('/api/v1/knowledge/links', endpoint('knowledge_dashboard_link_delete', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  // Owner-initiated copy of legacy memory notes into knowledge; dryRun (the default) only counts.
  router.post('/api/v1/knowledge/memory-migration', endpoint('knowledge_dashboard_migrate_memories', (request) => (request.body && typeof request.body === 'object' ? request.body : {})));
  router.get('/api/v1/mcp-servers', endpoint('mcp_server_list', () => ({})));
  router.post('/api/v1/mcp-servers', endpoint('mcp_server_create', (request) => (request.body && typeof request.body === 'object' ? request.body : {}), { evict: true, validateEndpoint: true }));
  router.get('/api/v1/mcp-servers/:serverId', endpoint('mcp_server_get', (request) => ({ serverId: internalId('mcps').parse(request.params.serverId) })));
  router.patch('/api/v1/mcp-servers/:serverId', endpoint('mcp_server_update', (request) => withPathIds(request.body, { serverId: internalId('mcps').parse(request.params.serverId) }), { evict: true, validateEndpoint: true }));
  router.delete('/api/v1/mcp-servers/:serverId', endpoint('mcp_server_delete', (request) => ({ serverId: internalId('mcps').parse(request.params.serverId), ...generation.parse(request.body) }), { evict: true }));
  router.post('/api/v1/mcp-servers/:serverId/enabled', endpoint('mcp_server_set_enabled', (request) => withPathIds(request.body, { serverId: internalId('mcps').parse(request.params.serverId) }), { evict: true }));
  // The frozen permission payload uses `permissionDefault`; `default` is never forwarded.
  router.put('/api/v1/mcp-servers/:serverId/permissions', endpoint('mcp_server_set_permissions', (request) => {
    const body = request.body && typeof request.body === 'object' ? request.body as Record<string, unknown> : {};
    return {
      serverId: internalId('mcps').parse(request.params.serverId),
      ...(body.permissionDefault !== undefined ? { permissionDefault: body.permissionDefault } : {}),
      ...(body.tools !== undefined ? { tools: body.tools } : {}),
      ...(body.expectedGeneration !== undefined ? { expectedGeneration: body.expectedGeneration } : {})
    };
  }, { evict: true }));
  router.get('/api/v1/mcp-servers/:serverId/logs', endpoint('mcp_gateway_trace_list', (request) => ({ serverId: internalId('mcps').parse(request.params.serverId), limit: Number(request.query.limit ?? 50), ...(request.query.cursor ? { cursor: String(request.query.cursor) } : {}) })));

  /**
   * Write-time SSRF validation for a downstream endpoint. The runner re-validates
   * on connect, but an unsafe URL must be refused before it is persisted or
   * forwarded. Validation never echoes userinfo, query string, or fragment, so
   * `validation.error` is safe to return. A payload without an endpoint (a
   * partial update) is left to the runner.
   */
  async function rejectUnsafeEndpoint(payload: Record<string, unknown>, response: Response): Promise<boolean> {
    if (typeof payload.endpoint !== 'string') return false;
    const validation = await validateGatewayEndpoint(payload.endpoint, {
      allowInsecureHttp: config?.mcpGatewayAllowInsecureHttp === true,
      allowPrivateEndpoints: config?.mcpGatewayAllowPrivateEndpoints === true
    });
    if (validation.ok) return false;
    response.status(400).json({ error: 'invalid_input', message: validation.error });
    return true;
  }

  /**
   * An SSE downstream server's JSON-RPC POST goes to a message path different from
   * the configured endpoint, so a secret-reference header cannot be attached there
   * without widening credential scope. Reject the combination before the runner call
   * so the browser gets the reason instead of saving a server whose Test/Refresh
   * succeeds while every real call fails.
   */
  function rejectAuthenticatedSse(payload: Record<string, unknown>, response: Response): boolean {
    if (payload.transport !== 'sse') return false;
    const headers = Array.isArray(payload.headers) ? payload.headers : [];
    const hasSecretHeader = headers.some((header) => {
      if (!header || typeof header !== 'object') return false;
      const value = (header as { value?: unknown }).value;
      return Boolean(value) && typeof value === 'object' && 'secretRef' in (value as Record<string, unknown>);
    });
    if (!hasSecretHeader) return false;
    response.status(400).json({ error: 'invalid_input', message: MCP_GATEWAY_AUTHENTICATED_SSE_MESSAGE });
    return true;
  }

  // A dashboard route may only expose an operation that has BOTH an internal input schema and a
  // dashboard response mapping, so a new internal operation cannot reach the browser through an
  // unmapped response and be dropped by the mapper's key allowlist.
  type DashboardRoutableOperation = Extract<MetadataRunnerOperation, Parameters<typeof sendRunnerResponse>[1]>;

  function endpoint(
    operation: DashboardRoutableOperation,
    input: (request: DashboardRequest, response: Response) => Record<string, unknown> | undefined,
    options?: {
      evict?: boolean;
      validateEndpoint?: boolean;
      /** Runs after the runner answers and before the response is written, so it can still set headers. */
      beforeSend?: (result: RunnerResponse, request: DashboardRequest, response: Response) => void;
    }
  ) {
    return async (request: DashboardRequest, response: Response, next: NextFunction): Promise<void> => {
      try {
        const selected = principal(request, response);
        if (!selected) return;
        if (!runner.callInternal) throw new Error('dashboard controls are unavailable');
        // An input builder that already answered the request returns nothing.
        const payload = input(request, response);
        if (!payload) return;
        if ((operation === 'mcp_server_create' || operation === 'mcp_server_update') && rejectAuthenticatedSse(payload, response)) return;
        if (options?.validateEndpoint && await rejectUnsafeEndpoint(payload, response)) return;
        const result = await runner.callInternal(operation, payload, selected);
        options?.beforeSend?.(result, request, response);
        sendRunnerResponse(response, operation, result);
        // A successful mutation evicts the API-side catalog and, when the route names
        // a server, closes its cached downstream connection so stale credentials or
        // endpoints cannot ride a connection the registry no longer describes.
        if (options?.evict && result.ok) {
          gateway?.invalidateCatalog(selected);
          const serverId = typeof payload.serverId === 'string' ? payload.serverId : undefined;
          if (serverId) gateway?.invalidateConnection(serverId);
        }
      } catch (error) { next(error); }
    };
  }

  function eventsEndpoint(build: (request: DashboardRequest) => { operation: 'events_subscriptions_list' | 'events_subscription_revoke'; input: Record<string, unknown> }) {
    return async (request: DashboardRequest, response: Response, next: NextFunction): Promise<void> => {
      try {
        const selected = principal(request, response);
        if (!selected) return;
        if (!runner.callEvents) {
          response.status(503).json({ error: 'unavailable', message: 'MCP Events are not available.' });
          return;
        }
        const { operation, input } = build(request);
        const result = await runner.callEvents({ version: 1, principal: selected, operation, input } as McpEventsRunnerRequest);
        if (!result.ok) {
          const status = result.error.code === 'NOT_FOUND' ? 404 : result.error.code === 'INVALID_INPUT' ? 400 : 503;
          response.status(status).json({ error: result.error.code.toLowerCase(), message: status === 503 ? 'MCP Events are temporarily unavailable.' : result.error.message });
          return;
        }
        response.json({ data: McpEventsRunnerDataSchemas[operation].parse(result.data) });
      } catch (error) { next(error); }
    };
  }

  function automationsEndpoint<O extends Exclude<AutomationsRunnerOperation, 'webhook_ingest'>>(operation: O, input: (request: DashboardRequest) => Record<string, unknown>) {
    return async (request: DashboardRequest, response: Response, next: NextFunction): Promise<void> => {
      try {
        const selected = principal(request, response);
        if (!selected) return;
        if (!runner.callAutomations) {
          response.status(503).json({ error: 'unavailable', message: 'Automations are not available.' });
          return;
        }
        const parsed = AutomationsRunnerRequestSchema.safeParse({ version: 1, principal: selected, operation, input: input(request) });
        if (!parsed.success) {
          response.status(400).json({ error: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'The request could not be processed.' });
          return;
        }
        const result = await runner.callAutomations(parsed.data);
        if (!result.ok) {
          const status = AUTOMATION_ERROR_STATUS[result.error.code] ?? 503;
          const disabled = result.error.code === 'UNAVAILABLE' && result.error.message.toLowerCase().startsWith('automations are disabled');
          const message = status === 403
            ? 'You cannot manage this automation.'
            : status === 503 && !disabled ? 'Automations are temporarily unavailable.' : result.error.message;
          response.status(status).json({ error: result.error.code.toLowerCase(), message });
          return;
        }
        const data = AutomationsRunnerDataSchemas[operation].safeParse(result.data);
        if (!data.success) {
          response.status(503).json({ error: 'unavailable', message: 'Automations are temporarily unavailable.' });
          return;
        }
        response.json({ data: data.data });
      } catch (error) { next(error); }
    };
  }

  function apiKeyEndpoint(operation: ApiKeyManagementOperation, input: (request: DashboardRequest) => Record<string, unknown>) {
    return async (request: DashboardRequest, response: Response, next: NextFunction): Promise<void> => {
      try {
        const selected = principal(request, response);
        if (!selected) return;
        if (!runner.callApiKeys) {
          response.status(503).json({ error: 'unavailable', message: 'API key authentication is not enabled.' });
          return;
        }
        if (!config?.apiKeyAuthEnabled && operation === 'api_key_create') {
          response.status(503).json({ error: 'unavailable', message: 'API key authentication is not enabled.' });
          return;
        }
        const result = ApiKeyManagementResponseSchema.parse(await runner.callApiKeys(operation, input(request), selected));
        if (!result.ok) {
          const status = result.error.code === 'CONFLICT' ? 409 : result.error.code === 'LIMIT_EXCEEDED' ? 429 : 503;
          response.status(status).json({ error: result.error.code.toLowerCase(), message: status === 409 ? 'This API key changed after you opened it.' : result.message });
          return;
        }
        if (result.operation === 'api_key_list') {
          response.json({ data: {
            keys: result.data.keys,
            readiness: config?.apiKeyAuthEnabled
              ? { ready: true, publicUrl: config.apiKeyGatewayPublicUrl }
              : { ready: false }
          } });
        } else if (result.operation === 'api_key_create') {
          response.json({ data: { key: result.data.key, apiKey: result.data.apiKey } });
        } else {
          response.json({ data: { key: result.data.key } });
        }
      } catch (error) { next(error); }
    };
  }
}
