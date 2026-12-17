import { createServer } from 'node:http';
import pino from 'pino';
import { createRunnerApp } from './app.js';
import { ArtifactStore } from './artifact-store.js';
import { ApiKeyService } from './api-key-service.js';
import { ApiKeyStore } from './api-key-store.js';
import { loadRunnerConfigWithReadiness } from './config.js';
import { DashboardControlService } from './dashboard-control-service.js';
import { GitHubApiInstallationVerifier } from './github-api-installation-verifier.js';
import { GitHubAuthorizationStateStore, GitHubBindingService, GitHubSetupStateStore } from './github-binding-service.js';
import { GitHubUserAuthorizationService } from './github-user-authorization-service.js';
import { GitHubApiUserAuthorizer } from './github-user-authorizer.js';
import { SqliteGitHubInstallationStore } from './github-installation-sqlite-store.js';
import { MetadataStore } from './metadata-store.js';
import { appendAudit } from './metadata-records.js';
import { McpEventService } from './mcp-event-service.js';
import { AutomationService, type AutomationOperationResult } from './automation-service.js';
import { InteractiveCodingDriver } from './interactive-coding.js';
import { createCodingGitPort } from './agent-governance/coding-git.js';
import { AgentPolicyService } from './agent-governance/policy-service.js';
import { DeferredBundleService } from './agent-governance/deferred-bundle.js';
import { CodingActionBroker } from './agent-governance/action-broker.js';
import { DEFAULT_NPM_REGISTRY } from './package-builder.js';
import { HarnessError, type ModelProviderKind, type RunnerResponse } from '@cloud-harness/contracts';
import { SecretKeyring } from './secret-keyring.js';
import { createRunnerDecisionPlane } from './decision-plane/runner-decision-plane.js';
import { ExecutionRiskAdvisor } from './decision-plane/execution-risk-advisor.js';
import { StateStore } from './state-store.js';
import { WorkspaceService } from './workspace-service.js';
import { DockerAgentGatewayControl } from './agent-gateway-control.js';
import { ModelProfileStateRepository } from './model-profile-state-repository.js';
import { DockerAgentLauncher } from './agent-launcher.js';
import { accountAdmissionWiring, accountHealthWiring, nativeLoginWiring, runtimeAccountBroker, runtimeAccountConnectionsWiring } from './native-login.js';
import { runtimeAccountServiceWiring } from './runtime-account-service.js';
import type { CachedModelCapabilities } from './model-catalog/model-catalog-service.js';
import { CloudflareAccessOAuthProvider } from './cloudflare-access-oauth-provider.js';
import { OAuthGrantSettingsService } from './oauth-grant-settings-service.js';
import { GithubNotificationAdapter, McpEventNotificationAdapter } from './notifications/notification-adapters.js';
import { NotificationDispatcher } from './notifications/notification-dispatcher.js';
import { configureNotifications } from './notifications/notification-emitter.js';
import { NotificationService } from './notifications/notification-service.js';
import { NotificationStore } from './notifications/notification-store.js';
import { OAuthClientRegistrar } from './oauth-client-registrar.js';
import { isCloudflareAccess } from '@cloud-harness/contracts';
import { ApprovalFeedService } from './approval-feed/feed-service.js';
import { ApprovalRememberService } from './approval-feed/approval-remember.js';
import { activationSource, agentActionSource, packagePlanSource, privilegeGrantSource, reauthorizationSource } from './approval-feed/feed-sources.js';
import { activationSubjectState } from './approval-feed/activation-requests.js';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
const loaded = loadRunnerConfigWithReadiness();
const config = loaded.config;
const store = new StateStore(config.stateDb, { maxActiveWorkspacesPerOwner: config.maxActiveWorkspacesPerOwner });
let keyring: SecretKeyring | undefined;
let secretReadinessError = loaded.secretReadinessError;
try {
  keyring = config.secretKeyring ? new SecretKeyring(config.secretKeyring.activeVersion, config.secretKeyring.keys) : undefined;
} catch {
  secretReadinessError = 'secret keyring configuration is invalid';
  logger.error('secret operations disabled because the keyring configuration is invalid');
}
const metadata = new MetadataStore(config.stateDb, keyring, secretReadinessError);
const apiKeyStore = new ApiKeyStore(store.database, (database, principalId, action, key) => {
  metadata.recordAuditInTransaction(database, principalId, action, 'api_key', key.id, key.generation, {
    expiresAt: key.expiresAt
  });
});
const apiKeys = new ApiKeyService(store, apiKeyStore);
const events = new McpEventService({
  database: store.database,
  resolvePrincipal: (principal) => store.resolvePrincipal(principal),
  keyring,
  audit: (database, principalId, action, subscriptionId, generation, details) => {
    metadata.recordAuditInTransaction(database, principalId, action, 'mcp_event_subscription', subscriptionId, generation, details);
  }
});
// Notification inbox: configured before any startup reconciliation can record a terminal transition.
// Off by default; while off nothing is emitted or sent and only the retention purge runs.
const notificationStore = new NotificationStore(store.database);
const notificationDispatcher = new NotificationDispatcher({
  store: notificationStore,
  adapters: [new McpEventNotificationAdapter(store.database), new GithubNotificationAdapter(store.database)],
  log: (record) => logger.warn(record, 'notifications')
});
configureNotifications({
  enabled: config.notificationsEnabled,
  channels: notificationDispatcher.channels(),
  onError: (error) => logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'notification emission skipped')
});
const notifications = new NotificationService({
  store: notificationStore,
  enabled: config.notificationsEnabled,
  resolvePrincipal: (principal) => store.resolvePrincipal(principal)
});
const githubInstallations = new SqliteGitHubInstallationStore(store.database);
const githubApp = config.githubApp;
const userAuthorizer = githubApp?.clientId && githubApp.clientSecret
  ? new GitHubApiUserAuthorizer({ appId: githubApp.appId, clientId: githubApp.clientId, clientSecret: githubApp.clientSecret })
  : undefined;
// A user token is stored encrypted, so the `user` purpose needs the secret keyring; `bind` does not.
const userAuthorizations = userAuthorizer && metadata.secretReadiness().ready
  ? new GitHubUserAuthorizationService(metadata.githubUserAuthorizations, userAuthorizer)
  : undefined;
const githubBinding = githubApp
  ? new GitHubBindingService(
    new GitHubSetupStateStore(store.database),
    githubInstallations,
    new GitHubApiInstallationVerifier(githubApp),
    Date.now,
    userAuthorizer
      ? {
        states: new GitHubAuthorizationStateStore(store.database),
        authorizer: userAuthorizer,
        ...(userAuthorizations ? { userAuthorizations } : {})
      }
      : undefined
  )
  : undefined;
const artifacts = new ArtifactStore(store.database, {
  root: config.artifactRoot, maxArtifactBytes: config.maxArtifactBytes,
  maxPrincipalBytes: config.maxPrincipalArtifactBytes,
  defaultRetentionMs: config.artifactRetentionSeconds * 1_000,
  maxRetentionMs: 2_592_000_000
});
const gatewayControl = config.agents ? new DockerAgentGatewayControl(config.agentGatewayContainer) : undefined;
const modelProfiles = keyring ? new ModelProfileStateRepository(store.database, keyring) : undefined;
// Built only when the owner enabled native subscription login for a runtime (ADR 0016 section 1a).
// The one connection store: native login, the broker and the runtime accounts surface share it.
const runtimeAccountConnections = config.agents && modelProfiles
  ? runtimeAccountConnectionsWiring(config.agents, store.database, modelProfiles, {
    // The audit trail shares the state database file, so the event commits with the account change.
    audit: {
      record: (database, principalId, action, subjectId, generation, details) => {
        appendAudit(database, principalId, action, 'runtime_account_connection', subjectId, generation, details, Date.now());
      }
    },
    projects: { isActiveProject: (principalId, projectId) => metadata.listProjects(principalId).some((project) => project.id === projectId) }
  })
  : undefined;
const nativeLogin = config.agents
  ? nativeLoginWiring(config.agents, runtimeAccountConnections, modelProfiles, store.instanceId())
  : undefined;
// One broker for the runtime account surface and the agent manager, so every revocation reaches running agents.
const accountBroker = config.agents && modelProfiles && runtimeAccountConnections
  ? runtimeAccountBroker(config.agents, runtimeAccountConnections, modelProfiles, nativeLogin)
  : undefined;
// Upstream health and quota, shared by admission and the runtime account listing; only while admission is on.
const accountHealth = config.agents && runtimeAccountConnections ? accountHealthWiring(config.agents, store.database) : undefined;
// Quota-aware account admission (ADR 0016 section 4); built only when the owner enabled it.
const accountAdmission = config.agents
  ? accountAdmissionWiring(config.agents, store.database, runtimeAccountConnections, accountBroker, {
    projectOfWorkspace: (ownerId, workspaceId) => metadata.projectDefaults.projectOfWorkspace(ownerId, workspaceId)
  }, accountHealth)
  : undefined;
// The catalog lives in the control service, which is built after the workspace service, so the lookup binds late.
const catalogLookup: { capabilities?: (provider: ModelProviderKind, model: string) => CachedModelCapabilities | undefined } = {};
const service = new WorkspaceService(config, store, metadata, githubInstallations, githubBinding, artifacts, {
  modelProfiles,
  modelCapabilities: (provider, model) => catalogLookup.capabilities?.(provider, model),
  ...(gatewayControl !== undefined ? { gateway: gatewayControl } : {}),
  ...(nativeLogin !== undefined && gatewayControl !== undefined
    ? { nativeLogin: nativeLogin.port, launcher: new DockerAgentLauncher(gatewayControl, store.instanceId(), nativeLogin.egress) }
    : {}),
  ...(accountAdmission !== undefined ? { accountAdmission } : {})
});
const decisionPlane = createRunnerDecisionPlane({
  purposes: config.decisionPlanePurposes,
  typesafeEgress: config.typesafeEgress,
  database: metadata.database,
  keyring,
  modelProfiles,
  recordAudit: (principalId, action, subjectType, subjectId, generation, details) =>
    metadata.recordAudit(principalId, action, subjectType, subjectId, generation, details)
});
service.useDecisionPlane(decisionPlane);
const controls = new DashboardControlService(config, store, metadata, artifacts, service, githubInstallations, githubBinding, modelProfiles, gatewayControl, keyring, decisionPlane);
catalogLookup.capabilities = (provider, model) => controls.cachedModelCapabilities(provider, model);
controls.useDiagnosticLog((record) => logger.warn(record, 'skill library operation failed'));
// Runtime account connections and native sign-in (ADR 0016 section 7); needs the model credential store.
const runtimeAccounts = config.agents && modelProfiles && runtimeAccountConnections
  ? runtimeAccountServiceWiring(config.agents, runtimeAccountConnections, modelProfiles, nativeLogin, store.instanceId(), accountBroker, accountHealth)
  : undefined;
if (runtimeAccounts) controls.useRuntimeAccounts(runtimeAccounts);
// A job row outlives the process that wrote it, so startup is where an import interrupted by a restart is
// turned into a terminal state rather than left as a spinner that never ends.
controls.reconcileInterruptedImports();
const oauthProvider = config.cloudflareAccessOAuth ? new CloudflareAccessOAuthProvider(config.cloudflareAccessOAuth) : undefined;
const oauthGrantSettings = new OAuthGrantSettingsService(
  store,
  oauthProvider,
  (ownerId, action, details) => metadata.recordAudit(ownerId, action, 'instance', 'oauth_grant_settings', 1, details)
);
const oauthClients = new OAuthClientRegistrar(
  isCloudflareAccess(config.authMode) ? config.accessIssuer : undefined,
  oauthProvider ? async () => (await oauthProvider.read()).redirectUris : undefined,
  (ownerId, action, details) => metadata.recordAudit(ownerId, action, 'instance', 'oauth_client', 1, details)
);
for (const failure of await service.start()) {
  logger.warn(failure, 'workspace executor reconciliation failed during startup');
}
const agentPolicies = new AgentPolicyService({
  database: store.database,
  enabled: config.agentPoliciesEnabled,
  resolvePrincipal: (principal) => store.resolvePrincipal(principal),
  // Project identity is the metadata projects table, never a name or id taken from an event payload.
  projectState: (principalId, projectId) => (metadata.validateArtifactProvenance(principalId, { projectId }) ? 'active' : 'unknown'),
  activeProjectIds: (principalId) => metadata.activeProjectIds(principalId),
  audit: (database, principalId, action, subjectType, subjectId, generation, details) => {
    metadata.recordAuditInTransaction(database, principalId, action, subjectType, subjectId, generation, details);
  },
  // Consulted only when DECISION_PLANE_PURPOSES includes execution-risk, TypeSafe egress is on, the owner has
  // a TypeSafe credential and the policy enables the advisor; otherwise the policy fallback applies with no call.
  advisor: new ExecutionRiskAdvisor(decisionPlane)
});
// The coding broker is always attached so the brokered-only agent tools stay refused outside a coding
// workflow; AGENT_CODING_ENABLED is read on every brokered action and is also the kill switch.
const codingBroker = new CodingActionBroker({
  database: store.database,
  enabled: () => config.agentCodingEnabled,
  policies: agentPolicies,
  // Interactive spawns that name a capability preset are admitted against the owner's bound preset.
  presets: agentPolicies,
  // Remediation runs update a ship run's pull request; AGENT_REMEDIATION_ENABLED is also their kill switch.
  remediation: {
    enabled: () => config.agentRemediationEnabled,
    maxAttempts: () => config.agentRemediationMaxAttempts
  },
  workspaces: service.codingWorkspaceFacts(),
  recipes: service.codingRecipes(agentPolicies.recipes),
  traces: service.actionTraces
});
service.useCodingBroker(codingBroker);
service.useTaskRecipes(agentPolicies.recipes);
/** A runner response as the automation engine sees it; a harness error becomes a failed result. */
async function automationResult(run: () => Promise<RunnerResponse>): Promise<AutomationOperationResult> {
  try {
    const result = await run();
    return {
      ok: result.ok, data: result.data, error: result.error ? { code: result.error.code, retryable: result.error.retryable } : undefined,
      cursor: result.cursor, truncated: result.truncated
    };
  } catch (error) {
    if (error instanceof HarnessError) return { ok: false, error: { code: error.code, retryable: error.retryable } };
    throw error;
  }
}
const automations = new AutomationService({
  database: store.database,
  enabled: config.automationsEnabled,
  maxConcurrentWorkflows: config.automationsMaxConcurrentWorkflows,
  resolvePrincipal: (principal) => store.resolvePrincipal(principal),
  keyring,
  selfLogin: config.githubApp?.appSlug ? `${config.githubApp.appSlug}[bot]` : undefined,
  operations: {
    execute: async (ownerId, operation, input) => await automationResult(async () => await service.execute(ownerId, operation, input))
  },
  audit: (database, principalId, action, subjectType, subjectId, generation, details) => {
    metadata.recordAuditInTransaction(database, principalId, action, subjectType, subjectId, generation, details);
  },
  log: (record) => logger.warn(record, 'automation'),
  coding: codingBroker,
  codingInstall: {
    enabled: () => config.agentCodingPackageInstallEnabled,
    registry: DEFAULT_NPM_REGISTRY,
    run: async (ownerId, workspaceId, lockfileSha256, signal) => await service.installCodingDependencies(ownerId, workspaceId, lockfileSha256, signal)
  },
  codingGit: async (ownerId, workspaceId, args, signal) => await service.runCodingGit(ownerId, workspaceId, args, signal),
  codingPublish: async (ownerId, input, verifier) =>
    await automationResult(async () => await service.execute(ownerId, 'git_push', input, undefined, { pushVerifier: verifier })),
  approvals: {
    enabled: () => config.agentApprovalsEnabled,
    ttlSeconds: () => config.agentApprovalTtlMinutes * 60,
    traces: service.actionTraces
  }
});
automations.start();
// Agent tool calls the gate holds for approval ask the owner; a parked preset agent is continued (or
// failed) when that approval is decided or expires.
codingBroker.useAgentApprovals({
  enabled: () => automations.approvals.enabled,
  lift: (principalId, agentRootId, stepKey, actionDigest) => automations.approvals.liftForAgent(principalId, agentRootId, stepKey, actionDigest),
  request: (input) => {
    const record = automations.approvals.requestForAgent(input);
    return record ? { approvalId: record.approvalId } : null;
  }
});
// Review bundles: a preset agent's held file edit is staged in runner state (never the checkout) and the
// owner decides the run's bundle once, when its agent finished. AGENT_APPROVAL_DEFER_ENABLED is the kill switch.
const deferredBundles = new DeferredBundleService({
  database: store.database,
  broker: codingBroker,
  enabled: () => config.agentApprovalDeferEnabled,
  approvals: {
    enabled: () => automations.approvals.enabled,
    get: (approvalId) => automations.approvals.store.get(approvalId),
    request: (input, hold) => automations.approvals.requestBundle(input, hold),
    consume: (approvalId) => automations.approvals.consumeBundle(approvalId),
    stale: (approvalId, reason) => { automations.approvals.staleBundle(approvalId, reason); },
    cancel: (approvalId) => { automations.approvals.expireAgentApproval(approvalId, 'AGENT_CANCELLED'); }
  },
  execute: async (ownerId, operation, input) => await service.execute(ownerId, operation, input),
  workspaceGeneration: (workspaceId) => codingBroker.workspaces.generation(workspaceId)
});
codingBroker.useAgentDeferrals({ stage: async (request) => await deferredBundles.stage(request) });
service.useAgentApprovals({
  approval: (approvalId) => {
    const record = automations.approvals.store.get(approvalId);
    return record ? { state: record.state, expiresAt: record.expiresAt } : undefined;
  },
  expireApproval: (approvalId, code) => automations.approvals.expireAgentApproval(approvalId, code)
});
automations.approvals.onAgentDecision((record, expiry) => {
  void service.onAgentApprovalSettled(record.approvalId, record.state, expiry).catch((error: unknown) => {
    logger.warn({ event: 'agent_park_settle_failed', error: error instanceof Error ? error.name : 'unknown' }, 'agent approvals');
  });
});
// Approve & Remember: the server computes the narrow rule from the stored approval and writes it together
// with the approval's single-use decision.
const approvalRemember = new ApprovalRememberService({
  policies: agentPolicies,
  approvals: {
    get: (approvalId) => automations.approvals.store.get(approvalId),
    approve: (principalId, approvalId, digest) => automations.approvals.decideFromFeed(principalId, approvalId, 'approve', digest),
    consume: (approvalId) => automations.approvals.consumeAgentApproval(approvalId)
  },
  runs: codingBroker
});
// One principal-scoped feed over every decision that waits on the owner. Each source keeps its own state and
// compare-and-set decision; the feed reads them at request time, so nothing is mirrored.
const approvalFeed = new ApprovalFeedService({
  resolvePrincipal: (principal) => store.resolvePrincipal(principal),
  sources: [
    privilegeGrantSource({
      list: (principalId, limit) => store.listPrivilegeGrants(principalId, undefined, limit),
      get: (grantId) => store.getPrivilegeGrant(grantId),
      approve: (principalId, grantId) => controls.decidePrivilegeGrant(principalId, grantId, 'approve') !== undefined,
      reject: (principalId, grantId) => controls.decidePrivilegeGrant(principalId, grantId, 'deny') !== undefined
    }),
    packagePlanSource({
      enabled: () => controls.packagesEnabled,
      list: (principalId, limit) => controls.listPackagePlans(principalId, limit),
      get: (principalId, planId) => controls.getPackagePlan(principalId, planId),
      approve: (principalId, planId, digest) => controls.decidePackagePlan(principalId, planId, 'approve', digest),
      reject: (principalId, planId) => controls.decidePackagePlan(principalId, planId, 'deny')
    }),
    agentActionSource({
      list: (principalId, limit) => automations.approvals.store.list(principalId, { limit }),
      get: (approvalId) => automations.approvals.store.get(approvalId),
      decide: (principalId, approvalId, decision, digest) => automations.approvals.decideFromFeed(principalId, approvalId, decision, digest),
      rememberable: (record) => approvalRemember.rememberable(record),
      bundle: (record) => deferredBundles.detail(record)
    }),
    activationSource(store.database, (principalId, type, id) => activationSubjectState(store.database, principalId, type, id)),
    reauthorizationSource(metadata.database)
  ],
  remember: approvalRemember
});
service.useApprovalFeed(approvalFeed);
// Interactive runs admitted under a capability preset: watched while their agent works, and published
// through the same runner-owned coding steps when the caller asked the run to ship.
const interactiveCoding = new InteractiveCodingDriver({
  database: store.database,
  broker: codingBroker,
  execute: async (ownerId, operation, input) => await automationResult(async () => await service.execute(ownerId, operation, input)),
  git: createCodingGitPort(async (ownerId, workspaceId, args, signal) => await service.runCodingGit(ownerId, workspaceId, args, signal)),
  publish: async (ownerId, input, verifier) =>
    await automationResult(async () => await service.execute(ownerId, 'git_push', input, undefined, { pushVerifier: verifier })),
  branchProtection: async (ownerId, workspaceId, branch) =>
    await automationResult(async () => await service.readBranchProtection(ownerId, workspaceId, branch)),
  bundles: deferredBundles,
  log: (record) => logger.warn(record, 'interactive coding')
});
interactiveCoding.start();
// Agent trace retention: traces past their retention period are removed hourly in bounded,
// yielding batches, also while traces are disabled. A failure is logged and retried on the next
// tick, and a tick never overlaps a purge still in progress. Shutdown aborts the purge between
// batches and waits for it before the database closes.
const agentTracePurgeAbort = new AbortController();
let agentTracePurgeRunning: Promise<void> | undefined;
const purgeAgentTraces = async (): Promise<void> => {
  if (agentTracePurgeRunning || agentTracePurgeAbort.signal.aborted) return;
  agentTracePurgeRunning = (async () => {
    try {
      const removed = await service.purgeAgentTraces(Date.now(), agentTracePurgeAbort.signal);
      if (removed > 0) logger.info({ removed }, 'agent traces purged');
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : 'unknown' }, 'agent trace purge failed');
    }
  })();
  try {
    await agentTracePurgeRunning;
  } finally {
    agentTracePurgeRunning = undefined;
  }
};
void purgeAgentTraces();
const agentTracePurge = setInterval(() => { void purgeAgentTraces(); }, 3_600_000);
agentTracePurge.unref();
// New installs default to the provider-maximum grant. This never blocks startup and
// never overwrites a value an operator set explicitly; failures surface in Settings.
void oauthGrantSettings.reconcileDefault().then(
  (outcome) => logger.info({ outcome }, 'inbound OAuth grant default reconciled'),
  () => logger.warn({ outcome: 'failed' }, 'inbound OAuth grant default reconcile failed')
);
const server = createServer(createRunnerApp(config, service, controls, apiKeys, {
  settings: oauthGrantSettings,
  clients: oauthClients,
  resolvePrincipal: (principal) => store.resolvePrincipal(principal)
}, events, automations, agentPolicies, notifications, approvalFeed));
// Turned off, the loop sends nothing but keeps applying retention to stored notifications.
if (config.notificationsEnabled) notificationDispatcher.start();
else notificationDispatcher.start(60_000, { purgeOnly: true });
server.listen(config.port, config.host, () => logger.info({ host: config.host, port: config.port }, 'runner listening'));

async function shutdown(signal: string) {
  logger.info({ signal }, 'runner shutting down');
  server.close();
  clearInterval(agentTracePurge);
  agentTracePurgeAbort.abort();
  await agentTracePurgeRunning;
  await automations.stop();
  await interactiveCoding.stop();
  await notificationDispatcher.stop();
  await service.stop();
  await runtimeAccounts?.close();
  metadata.close();
  keyring?.close();
  store.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
