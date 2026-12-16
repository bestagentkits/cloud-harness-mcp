import { z } from 'zod';
import { ExecutorNetworkProfileSchema } from './identifiers.js';
import { AgentProxyOperationSchema } from './runner-api.js';
import { BUILDABLE_PACKAGE_ECOSYSTEMS, BuildablePackageEcosystemSchema } from './package-schemas.js';
import { SecretNameSchema } from './secret-policy.js';
import { IMPLEMENTED_DECISION_PURPOSES, ImplementedDecisionPurposeSchema } from './decision-plane.js';
import { DEFAULT_RECOVERABLE_GRACE_SECONDS, WORKSPACE_LIFECYCLE_BOUNDS } from './workspace-lifecycle.js';
import { MODEL_SPEND_LIMIT_MAX_MICROS } from './model-spend-schemas.js';
import { AgentThinkingLevelSchema } from './model-profile-schemas.js';
import { DeploymentProfileSchema } from './deployment-profile.js';
const token = z.string().min(32).max(512).refine((value) => !value.startsWith('change-me'), 'placeholder secret is forbidden');

const httpsUrl = z.url().refine((value) => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}, 'HTTPS URL required');
const enabled = z.preprocess((value) => value === true || value === 'true', z.boolean()).default(false);

/**
 * How the API authenticates callers. `owner-bearer` serves one owner through a shared bearer token;
 * `cloudflare-access` and `oidc` both authenticate distinct external principals, keyed by
 * `(issuer, subject)`, but only `cloudflare-access` serves the operator Dashboard.
 */
export const AuthModeSchema = z.enum(['owner-bearer', 'cloudflare-access', 'oidc']);
export type AuthMode = z.infer<typeof AuthModeSchema>;

/**
 * True when callers are distinct external principals rather than the single configured owner.
 * Every security decision that depends on that distinction branches on this, never on a mode name.
 */
export function isMultiPrincipal(authMode: AuthMode | undefined): boolean {
  return (authMode ?? 'owner-bearer') !== 'owner-bearer';
}

/** True when the instance serves the operator Dashboard and its approval flows. */
export function hasOperatorDashboard(authMode: AuthMode | undefined): boolean {
  return authMode === 'cloudflare-access';
}

/** True for features that exist only behind Cloudflare Access (service tokens, Managed OAuth). */
export function isCloudflareAccess(authMode: AuthMode | undefined): boolean {
  return authMode === 'cloudflare-access';
}

/** True when callers present an OAuth access token (RS256 JWT) issued by the configured OIDC issuer. */
export function isOidc(authMode: AuthMode | undefined): boolean {
  return authMode === 'oidc';
}

/** An RFC 6749 scope token. */
const scopeToken = z.string().regex(/^[\x21\x23-\x5B\x5D-\x7E]{1,128}$/, 'scope must be a single RFC 6749 scope token');

/**
 * The canonical URL of this instance, used as the token audience and the RFC 9728 `resource`. It
 * must be exactly the string the authorization server puts in `aud`, so query, fragment, credentials,
 * and a trailing slash are refused to keep one spelling.
 */
const canonicalResourceUrl = httpsUrl.refine((value) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && !value.endsWith('/') && !value.includes('?') && !value.includes('#');
  } catch {
    return false;
  }
}, 'canonical resource URL must be an https URL without credentials, query, fragment, or trailing slash');

const principalRelink = z.object({
  oldIssuer: httpsUrl,
  oldSubject: z.string().min(1).max(512),
  newIssuer: httpsUrl,
  newSubject: z.string().min(1).max(512)
}).strict().refine(
  (mapping) => mapping.oldIssuer !== mapping.newIssuer || mapping.oldSubject !== mapping.newSubject,
  'principal relink source and target must differ'
);

/**
 * The Dewee gateway origin the Dashboard webchat proxies to. HTTPS is required; cleartext
 * http is accepted only for a loopback host (a gateway on the same machine or a test stub),
 * so the server-side gateway token never crosses a network in the clear.
 */
const deweeGatewayUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}, 'Dewee gateway URL must be https (or loopback http) without credentials, query or fragment');

const positiveBoundedInteger = (maximum: number, defaultValue: number) =>
  z.coerce.number().int().min(1).max(maximum).default(defaultValue);

/**
 * Durable agent traces. `previewBytes` bounds an optional redacted preview of tool input; the
 * default 0 stores digests only.
 */
export const AgentTracesConfigSchema = z.object({
  enabled,
  retentionDays: positiveBoundedInteger(90, 14),
  maxSpansPerTrace: z.coerce.number().int().min(16).max(10_000).default(2_000),
  maxTracesPerPrincipal: z.coerce.number().int().min(10).max(100_000).default(5_000),
  previewBytes: z.coerce.number().int().min(0).max(512).default(0)
}).strict().prefault({});
export type AgentTracesConfig = z.infer<typeof AgentTracesConfigSchema>;
/** Upper bounds of a persisted agent session; the agent runtime's `start` schema accepts no more. */
export const MAX_AGENT_SESSION_MESSAGES = 10_000;
export const MAX_AGENT_SESSION_BYTES = 7_864_320;

const gatewayUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:'
      && url.hostname === 'model-gateway'
      && url.pathname === '/'
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}, 'agent gateway URL must be the fixed internal http://model-gateway origin');

export const AgentModelProfileSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  displayName: z.string().min(1).max(120),
  provider: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  model: z.string().regex(/^[A-Za-z0-9._:/-]{1,200}$/),
  apiMode: z.enum(['chat-completions', 'responses', 'messages']).default('chat-completions'),
  inputMicrosPerMillionTokens: z.coerce.number().int().min(0).max(1_000_000_000),
  outputMicrosPerMillionTokens: z.coerce.number().int().min(0).max(1_000_000_000),
  // Optional cache prices; when absent the agent is told the conservative default
  // from resolveEffectivePricing, never zero.
  cacheReadMicrosPerMillionTokens: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  cacheWriteMicrosPerMillionTokens: z.coerce.number().int().min(0).max(1_000_000_000).optional(),
  maxInputTokens: z.coerce.number().int().min(1).max(2_000_000),
  maxOutputTokens: z.coerce.number().int().min(1).max(2_000_000),
  maxCostMicros: z.coerce.number().int().min(0).max(1_000_000_000),
  maxProxyOperations: z.array(AgentProxyOperationSchema)
    .min(1)
    .max(AgentProxyOperationSchema.options.length)
    .refine((operations) => new Set(operations).size === operations.length, 'profile proxy operations must be unique'),
  // Opt-in reasoning; absent is `off`. Reasoning tokens count against the output and cost limits.
  thinkingLevel: AgentThinkingLevelSchema.optional()
}).strict();

export const RunnerAgentLimitsSchema = z.object({
  globalActive: positiveBoundedInteger(1_000, 16),
  principalActive: positiveBoundedInteger(1_000, 8),
  workspaceActive: positiveBoundedInteger(100, 4),
  parentActive: positiveBoundedInteger(100, 2),
  workspaceLifetimeRecords: positiveBoundedInteger(100_000, 1_000),
  minTtlSeconds: positiveBoundedInteger(3_600, 30),
  maxTtlSeconds: positiveBoundedInteger(86_400, 3_600),
  maxPromptBytes: positiveBoundedInteger(131_072, 131_072),
  maxMessageBytes: positiveBoundedInteger(65_536, 65_536),
  maxOutputBytesPerAgent: positiveBoundedInteger(10_485_760, 262_144),
  maxLogBytesPerAgent: positiveBoundedInteger(67_108_864, 4_194_304),
  maxLogEventsPerAgent: positiveBoundedInteger(100_000, 10_000),
  maxLogEventBytes: positiveBoundedInteger(65_536, 16_384),
  globalRetainedRows: positiveBoundedInteger(10_000_000, 100_000),
  principalRetainedRows: positiveBoundedInteger(1_000_000, 50_000),
  workspaceRetainedRows: positiveBoundedInteger(100_000, 10_000),
  globalRetainedBytes: positiveBoundedInteger(17_179_869_184, 1_073_741_824),
  principalRetainedBytes: positiveBoundedInteger(8_589_934_592, 536_870_912),
  workspaceRetainedBytes: positiveBoundedInteger(1_073_741_824, 134_217_728),
  cancellationGraceMs: positiveBoundedInteger(120_000, 10_000),
  cleanupRetryLimit: positiveBoundedInteger(1_000, 20),
  cleanupRetryMaxDelayMs: positiveBoundedInteger(86_400_000, 3_600_000),
  retentionSeconds: positiveBoundedInteger(31_536_000, 604_800),
  lookupHorizonSeconds: positiveBoundedInteger(31_536_000, 2_592_000),
  // Persisted Pi session bounds. A continuation seeds the whole log through one `start` protocol
  // record (8 MiB, which also carries a prompt of up to 256 KiB), so the byte bound stays below it.
  maxSessionMessages: positiveBoundedInteger(MAX_AGENT_SESSION_MESSAGES, 2_000),
  maxSessionBytes: positiveBoundedInteger(MAX_AGENT_SESSION_BYTES, 7_340_032),
  sessionRetentionMs: positiveBoundedInteger(31_536_000_000, 604_800_000),
  // Aggregate bytes of every stored session log, per workspace, principal, and instance. A continuation
  // copies its predecessor's whole log, so without these the store grows with each continuation.
  globalSessionBytes: positiveBoundedInteger(17_179_869_184, 1_073_741_824),
  principalSessionBytes: positiveBoundedInteger(8_589_934_592, 536_870_912),
  workspaceSessionBytes: positiveBoundedInteger(1_073_741_824, 67_108_864),
  // On-disk size cap of one durable-runtime lineage's session database. A commit that leaves the
  // database above it ends the run as LIMIT_EXCEEDED, and the lineage accepts no further commit.
  maxDurableLineageBytes: z.coerce.number().int().min(1_048_576).max(4_294_967_296).default(268_435_456),
  // Stored tool-result bytes (receipts) one agent lineage may hold; past it only hashes are kept.
  maxReceiptBytesPerLineage: positiveBoundedInteger(1_073_741_824, 33_554_432),
  // Optional cumulative estimated cost ceiling across one agent lineage (root, continuations, and
  // delegated children). Unset preserves existing per-run and spend-policy behavior. Reject blank
  // strings rather than letting z.coerce.number() turn them into 0.
  maxCostMicrosPerLineage: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? Number.NaN : value),
    z.coerce.number().int().min(0).max(MODEL_SPEND_LIMIT_MAX_MICROS).optional()
  ),
  // Stuck-loop guard: identical failing tool calls (same operation, input, error and output head)
  // after which the runner steers the agent once, then ends it with STUCK_LOOP. 0 turns a step off.
  stuckLoopSteerAfter: z.coerce.number().int().min(0).max(100).default(3),
  stuckLoopStopAfter: z.coerce.number().int().min(0).max(100).default(6)
}).strict().superRefine((limits, context) => {
  if (limits.stuckLoopStopAfter !== 0 && limits.stuckLoopSteerAfter !== 0 && limits.stuckLoopStopAfter <= limits.stuckLoopSteerAfter) {
    context.addIssue({ code: 'custom', path: ['stuckLoopStopAfter'], message: 'the stuck-loop stop threshold must be above the steer threshold' });
  }
  if (limits.minTtlSeconds > limits.maxTtlSeconds) {
    context.addIssue({ code: 'custom', path: ['minTtlSeconds'], message: 'minimum agent TTL cannot exceed maximum agent TTL' });
  }
  if (limits.workspaceActive > limits.principalActive || limits.principalActive > limits.globalActive) {
    context.addIssue({ code: 'custom', path: ['workspaceActive'], message: 'active limits must satisfy workspace <= principal <= global' });
  }
  if (limits.parentActive > limits.workspaceActive) {
    context.addIssue({ code: 'custom', path: ['parentActive'], message: 'parent active limit cannot exceed workspace active limit' });
  }
  if (limits.workspaceRetainedRows > limits.principalRetainedRows || limits.principalRetainedRows > limits.globalRetainedRows) {
    context.addIssue({ code: 'custom', path: ['workspaceRetainedRows'], message: 'retained row limits must satisfy workspace <= principal <= global' });
  }
  if (limits.workspaceRetainedBytes > limits.principalRetainedBytes || limits.principalRetainedBytes > limits.globalRetainedBytes) {
    context.addIssue({ code: 'custom', path: ['workspaceRetainedBytes'], message: 'retained byte limits must satisfy workspace <= principal <= global' });
  }
  if (limits.workspaceSessionBytes > limits.principalSessionBytes || limits.principalSessionBytes > limits.globalSessionBytes) {
    context.addIssue({ code: 'custom', path: ['workspaceSessionBytes'], message: 'session byte limits must satisfy workspace <= principal <= global' });
  }
  if (limits.maxSessionBytes > limits.workspaceSessionBytes) {
    context.addIssue({ code: 'custom', path: ['maxSessionBytes'], message: 'one session cannot be allowed more bytes than its workspace session budget' });
  }
  if (limits.retentionSeconds > limits.lookupHorizonSeconds) {
    context.addIssue({ code: 'custom', path: ['retentionSeconds'], message: 'retention cannot exceed lookup horizon' });
  }
});

export const DEFAULT_RUNNER_AGENT_LIMITS = RunnerAgentLimitsSchema.parse({});

/**
 * Concurrent counted workspaces allowed per principal. The shipped default is the
 * low end of the range the multi-workspace feature targets, because every counted
 * workspace may use up to 1 GiB of container memory, one CPU, and 256 pids
 * (`apps/runner/src/workspace-service.ts`), and `minFreeBytes` only guards disk.
 * Operators raise it on hosts sized for parallel builds. `1` restores the previous
 * single-workspace behaviour.
 */
export const DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER = 3;
/** Repositories a multi-repository workspace holds unless the operator sets MAX_WORKSPACE_REPOSITORIES. */
export const DEFAULT_MAX_WORKSPACE_REPOSITORIES = 5;
/** The schema bound on one workspace_open repository set; the operator setting may only lower it. */
export const MAX_WORKSPACE_REPOSITORIES_LIMIT = 20;

export const RunnerAgentsConfigSchema = z.object({
  image: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/),
  networkMode: z.literal('none').default('none'),
  gatewayUrl,
  profiles: z.array(AgentModelProfileSchema).min(1).max(100).refine(
    (profiles) => new Set(profiles.map((profile) => profile.id)).size === profiles.length,
    'agent profile IDs must be unique'
  ),
  // Instance switch for persisted Pi sessions and `agent_spawn.continueFrom`. The decision is made
  // per agent at spawn: turning it off refuses new continuations and stops recording for agents
  // spawned afterwards; stored sessions age out through retention.
  sessionPersistenceEnabled: enabled,
  // Instance switch for the opt-in pi-durable agent engine, read at runner start. Off refuses new and
  // continued durable spawns, and nothing resumes on its own; flipping it takes a runner restart,
  // which stops running agents as any restart does. The runner loads the experimental durable
  // storage code only while it is on.
  durableRuntimeEnabled: enabled,
  // Owner switch for the autonomous-agent surface, off by default. It gates `agent_result` now
  // and later autonomy features; off refuses them with NOT_SUPPORTED and changes nothing else.
  autonomyEnabled: enabled,
  // Owner switch for the canonical typed agent event stream (`agent_events`), off by default.
  // Off refuses `agent_events` with NOT_SUPPORTED while preserving existing `agent_logs` and webhooks.
  eventsV2Enabled: enabled,
  // Owner switch for Track A durable agent checkpoints and later Phase 4 mission features (#682),
  // off by default. Off omits checkpoint projections and refuses checkpoint sealing/restore.
  missionsEnabled: enabled,
  // Instance switches for the managed official CLI engines (ADR 0015), off by default. Off refuses
  // `agent_spawn.runtime` "codex" / "claude-code" with NOT_SUPPORTED. On, the runner still refuses a
  // spawn until it finds the pinned CLI in the agent image at a supported version. Read at runner start.
  codexRuntimeEnabled: enabled,
  claudeCodeRuntimeEnabled: enabled,
  // Owner opt-in exceptions for native subscription login (ADR 0016 section 1a), off by default and
  // per runtime. On, `agent_spawn.accountConnectionId` may name the owner's own native-subscription
  // connection: its isolated credential home is mounted into that agent's container only, which then
  // reaches only the provider's hosts through an attested allowlist proxy. Read at runner start.
  codexNativeLoginEnabled: enabled,
  claudeCodeNativeLoginEnabled: enabled,
  // Owner opt-in for member grants on organization runtime accounts (ADR 0016 section 2), off by
  // default. Off, no grant can be created or used. Read at runner start.
  runtimeAccountGrantsEnabled: enabled,
  // Owner opt-in for quota-aware runtime account admission (ADR 0016 section 4), off by default. On,
  // `agent_spawn.accountConnectionId` may also name an API-key account (admitted when it is the stored
  // credential of the run's model profile) or a granted organization account, every named account is
  // admitted through the ordered ADR checks, and each admitted run pins its account and project, so
  // revoking a grant ends only that project's runs. Off keeps the native-login-only path. Read at runner start.
  runtimeAccountAdmissionEnabled: enabled,
  // Where the runner keeps per-connection native credential homes. The runner bind-mounts a home into
  // an agent container by host path, so the host and runner paths must be equal (like PACKAGES_ROOT).
  nativeLoginHomeRoot: z.string().min(2).max(1_024)
    .refine((value) => value.startsWith('/') && !/[,\n\r\0]/u.test(value) && !value.split('/').includes('..'),
      'AGENT_NATIVE_LOGIN_HOME_ROOT must be an absolute POSIX path without commas or parent segments')
    .default('/var/lib/cloud-harness/runtime-homes'),
  // The runner-created bridge that only the per-agent provider egress proxy joins.
  nativeLoginEgressNetwork: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u).default('cloud-harness-native-login-egress'),
  // Kill switch for parking a preset agent whose tool call waits on an owner approval, on by default.
  // On, the agent's runtime and model lease are released while it waits and a continuation resumes it
  // after an approve; off (or without session persistence), the call is refused with the pending
  // approval and the same agent retries it once the owner decided.
  approvalParkEnabled: z.preprocess((value) => !(value === false || value === 'false'), z.boolean()).default(true),
  limits: RunnerAgentLimitsSchema.default(DEFAULT_RUNNER_AGENT_LIMITS)
}).strict().superRefine((agents, context) => {
  if (agents.codexNativeLoginEnabled && !agents.codexRuntimeEnabled) {
    context.addIssue({ code: 'custom', path: ['codexNativeLoginEnabled'], message: 'native Codex login needs the codex agent runtime enabled' });
  }
  if (agents.claudeCodeNativeLoginEnabled && !agents.claudeCodeRuntimeEnabled) {
    context.addIssue({ code: 'custom', path: ['claudeCodeNativeLoginEnabled'], message: 'native Claude Code login needs the claude-code agent runtime enabled' });
  }
});

export const ApiConfigSchema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.coerce.number().int().min(1).max(65_535).default(3000),
  authMode: AuthModeSchema.optional(),
  ownerId: z.string().min(1).max(100).default('owner'),
  bearerToken: token.optional(),
  accessIssuer: httpsUrl.optional(),
  accessAudience: z.string().min(1).max(512).optional(),
  accessJwksUrl: httpsUrl.optional(),
  /** `oidc` mode: the authorization server whose RS256 access tokens this instance accepts. */
  oidcIssuer: httpsUrl.optional(),
  /** `oidc` mode: this instance's canonical URL, required in the token `aud` claim. */
  oidcAudience: canonicalResourceUrl.optional(),
  oidcJwksUrl: httpsUrl.optional(),
  /** `oidc` mode: the scope every accepted token must carry in its space-delimited `scope` claim. */
  /** Defaults to `cloudharness:operator` after validation; setting it outside oidc mode is refused. */
  oidcRequiredScope: scopeToken.optional(),
  /** The resolved `CLOUD_HARNESS_PROFILE`, recorded for diagnostics; the loader has already applied its defaults. */
  deploymentProfile: DeploymentProfileSchema.optional(),
  apiKeyAuthEnabled: enabled,
  /** Mounts the public webhook ingress for automations. Off by default; the runner flag must match. */
  automationsEnabled: enabled,
  apiKeyGatewayAccessAudience: z.string().min(1).max(512).optional(),
  apiKeyGatewayServiceSubject: z.string().regex(/^cf-service:[A-Za-z0-9_-]+$/).max(512).optional(),
  apiKeyGatewayPublicUrl: httpsUrl.optional(),
  /**
   * agentkit.best sign-in: `/mcp` requests whose Host is the resource's host are verified as
   * agentkit.best access tokens instead of the instance's own lane. Only listed subjects pass.
   */
  agentkitAuthEnabled: enabled,
  agentkitAuthIssuer: httpsUrl.default('https://agentkit.best'),
  agentkitAuthResource: httpsUrl.refine((value) => {
    const url = new URL(value);
    return url.pathname === '/mcp' && !url.port && !url.search && !url.hash && !url.username && !url.password;
  }, 'agentkit.best resource must be an https origin followed by /mcp').optional(),
  agentkitAuthSubjects: z.array(z.string().min(1).max(512)).max(32).default([]),
  runnerUrl: z.url(),
  runnerToken: token,
  publicHosts: z.array(z.string().min(1)).min(1),
  allowedOrigins: z.array(z.url()).default([]),
  /**
   * Which Dashboard UI `/dashboard` serves: the shipped `legacy` shell or the `react`
   * app from `apps/dashboard`. Unset means `legacy`; a per-browser `?ui=` canary cookie
   * can still opt into either (see `apps/api/src/dashboard-react-assets.ts`).
   */
  dashboardUi: z.enum(['legacy', 'react']).optional(),
  requestTimeoutMs: z.coerce.number().int().min(1_000).max(300_000).default(60_000),
  maxBodyBytes: z.coerce.number().int().min(1_024).max(4_194_304).default(1_048_576),
  mcpGatewayTimeoutMs: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  mcpGatewayMaxResponseBytes: z.coerce.number().int().min(1_024).max(1_048_576).default(262_144),
  mcpGatewayMaxToolsPerServer: z.coerce.number().int().min(1).max(2_000).default(500),
  mcpGatewayMaxSchemaBytes: z.coerce.number().int().min(1_024).max(262_144).default(65_536),
  mcpGatewayMaxCatalogBytes: z.coerce.number().int().min(65_536).max(8_388_608).default(2_097_152),
  mcpGatewayMaxTraceRows: z.coerce.number().int().min(100).max(1_000_000).default(20_000),
  mcpGatewayMaxConnections: z.coerce.number().int().min(1).max(256).default(32),
  mcpGatewayAllowInsecureHttp: enabled,
  mcpGatewayAllowPrivateEndpoints: enabled,
  mcpDownstreamOauthClientMetadataUrl: httpsUrl.refine((value) => new URL(value).pathname.length > 1, 'client metadata URL must have a non-root path').optional(),
  mcpDownstreamOauthRedirectUrl: z.url().refine((value) => {
    const url = new URL(value);
    const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || loopback) && url.pathname === '/dashboard/mcp-oauth/callback' && !url.search && !url.hash;
  }, 'redirect URL must be an https (or loopback http) URL ending in /dashboard/mcp-oauth/callback').optional(),
  /**
   * Dashboard webchat (Dewee). The gateway URL, gateway token and webchat signing secret are
   * all set or all unset; unset disables `/dashboard/api/v1/dewee/*` with a typed 503.
   */
  deweeGatewayUrl: deweeGatewayUrl.optional(),
  deweeGatewayToken: z.string().min(16).max(4_096).refine((value) => !value.startsWith('change-me'), 'placeholder secret is forbidden').optional(),
  deweeWebchatSecret: token.optional(),
  deweeTenantId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
  deweeAgentId: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).default('cloud-harness-operator'),
  deweeChatTimeoutMs: z.coerce.number().int().min(10_000).max(600_000).default(180_000)
}).superRefine((config, context) => {
  const deweeValues = [config.deweeGatewayUrl, config.deweeGatewayToken, config.deweeWebchatSecret];
  if (deweeValues.some((value) => value !== undefined) && deweeValues.some((value) => value === undefined)) {
    context.addIssue({ code: 'custom', path: ['deweeGatewayUrl'], message: 'Dewee gateway URL, gateway token and webchat secret must all be set or all be unset' });
  }
  if (config.agentkitAuthEnabled) {
    if (!config.agentkitAuthResource) {
      context.addIssue({ code: 'custom', path: ['agentkitAuthResource'], message: 'agentkit.best resource is required when agentkit.best sign-in is enabled' });
    } else {
      const resourceHost = new URL(config.agentkitAuthResource).hostname.toLowerCase();
      if (!config.publicHosts.some((host) => host.toLowerCase() === resourceHost)) {
        context.addIssue({ code: 'custom', path: ['agentkitAuthResource'], message: 'agentkit.best resource host must be listed in the public hosts' });
      }
      if (config.apiKeyGatewayPublicUrl && new URL(config.apiKeyGatewayPublicUrl).hostname.toLowerCase() === resourceHost) {
        context.addIssue({ code: 'custom', path: ['agentkitAuthResource'], message: 'agentkit.best resource host must differ from the API key gateway host' });
      }
    }
    if (config.agentkitAuthSubjects.length === 0) {
      context.addIssue({ code: 'custom', path: ['agentkitAuthSubjects'], message: 'at least one agentkit.best subject is required when agentkit.best sign-in is enabled' });
    }
  } else if (config.agentkitAuthResource !== undefined || config.agentkitAuthSubjects.length > 0) {
    context.addIssue({ code: 'custom', path: ['agentkitAuthEnabled'], message: 'agentkit.best settings require agentkit.best sign-in to be enabled' });
  }
  const mode = config.authMode ?? 'owner-bearer';
  const accessValues = [config.accessIssuer, config.accessAudience, config.accessJwksUrl];
  const oidcValues = [config.oidcIssuer, config.oidcAudience, config.oidcJwksUrl, config.oidcRequiredScope];
  const apiKeyValues = [config.apiKeyGatewayAccessAudience, config.apiKeyGatewayServiceSubject, config.apiKeyGatewayPublicUrl];
  if (!isCloudflareAccess(mode)) {
    if (accessValues.some((value) => value !== undefined)) context.addIssue({ code: 'custom', path: ['authMode'], message: `Cloudflare Access settings are forbidden in ${mode} mode` });
    if (config.apiKeyAuthEnabled || apiKeyValues.some((value) => value !== undefined)) context.addIssue({ code: 'custom', path: ['apiKeyAuthEnabled'], message: 'API key gateway is only valid in cloudflare-access mode' });
  }
  if (mode !== 'oidc' && oidcValues.some((value) => value !== undefined)) {
    context.addIssue({ code: 'custom', path: ['authMode'], message: `OIDC settings are forbidden in ${mode} mode` });
  }
  if (!isMultiPrincipal(mode)) {
    if (!config.bearerToken) context.addIssue({ code: 'custom', path: ['bearerToken'], message: 'bearer token is required in owner-bearer mode' });
    if (config.mcpGatewayAllowInsecureHttp && !config.mcpGatewayAllowPrivateEndpoints) {
      context.addIssue({ code: 'custom', path: ['mcpGatewayAllowInsecureHttp'], message: 'cleartext http MCP gateway endpoints require private endpoint opt-in' });
    }
    return;
  }
  if (config.mcpGatewayAllowInsecureHttp) {
    context.addIssue({ code: 'custom', path: ['authMode'], message: `cleartext http MCP gateway endpoints are forbidden in ${mode} mode` });
  }
  if (config.mcpGatewayAllowPrivateEndpoints) {
    context.addIssue({ code: 'custom', path: ['authMode'], message: `private MCP gateway endpoints are forbidden in ${mode} mode` });
  }
  if (config.bearerToken) context.addIssue({ code: 'custom', path: ['bearerToken'], message: `owner bearer token is forbidden in ${mode} mode` });
  if (mode === 'oidc') {
    for (const [path, value] of [
      ['oidcIssuer', config.oidcIssuer],
      ['oidcAudience', config.oidcAudience],
      ['oidcJwksUrl', config.oidcJwksUrl]
    ] as const) {
      if (!value) context.addIssue({ code: 'custom', path: [path], message: `${path} is required in oidc mode` });
    }
    return;
  }
  for (const [path, value] of [
    ['accessIssuer', config.accessIssuer],
    ['accessAudience', config.accessAudience],
    ['accessJwksUrl', config.accessJwksUrl]
  ] as const) {
    if (!value) context.addIssue({ code: 'custom', path: [path], message: `${path} is required in cloudflare-access mode` });
  }
  if (config.apiKeyAuthEnabled) {
    for (const [path, value] of [
      ['apiKeyGatewayAccessAudience', config.apiKeyGatewayAccessAudience],
      ['apiKeyGatewayServiceSubject', config.apiKeyGatewayServiceSubject],
      ['apiKeyGatewayPublicUrl', config.apiKeyGatewayPublicUrl]
    ] as const) {
      if (!value) context.addIssue({ code: 'custom', path: [path], message: `${path} is required when API key authentication is enabled` });
    }
    if (config.apiKeyGatewayAccessAudience === config.accessAudience) {
      context.addIssue({ code: 'custom', path: ['apiKeyGatewayAccessAudience'], message: 'API key gateway audience must differ from the main Access audience' });
    }
  } else if (apiKeyValues.some((value) => value !== undefined)) {
    context.addIssue({ code: 'custom', path: ['apiKeyAuthEnabled'], message: 'API key gateway settings require API key authentication to be enabled' });
  }
}).transform((config) => ({ ...config, oidcRequiredScope: config.oidcRequiredScope ?? 'cloudharness:operator' }));

export const SecretKeyringConfigSchema = z.object({
  activeVersion: z.number().int().positive(),
  keys: z.array(z.object({ version: z.number().int().positive(), key: z.string().min(43).max(64) }).strict()).min(1)
}).strict();

export const RunnerConfigSchema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.coerce.number().int().min(1).max(65_535).default(3001),
  authMode: AuthModeSchema.optional(),
  serviceToken: token,
  /**
   * When on, the periodic reaper stops listing stale toolbox containers while no workspace is enumerated
   * and no toolbox container is live, so an idle runner never wakes a remote Docker host that is suspended
   * between uses. After any Docker activity it still runs a closing sweep and a final one once a leftover
   * container is old enough to remove. Off keeps the self-hosted behaviour of sweeping every reaper interval.
   */
  dockerOnDemand: enabled,
  /**
   * Name of the model gateway container on the Docker host. Unset discovers it through the runner's
   * own Compose project label, which a runner outside that Docker host cannot read.
   */
  agentGatewayContainer: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/, 'agent gateway container must be a Docker container name').optional(),
  jobsRoot: z.string().min(1),
  stateDb: z.string().min(1),
  executorImage: z.string().min(1),
  networkGuardImage: z.string().min(1).default('cloud-harness-network-guard:local'),
  allowedGitHosts: z.array(z.string().min(1)).min(1),
  networkProfile: ExecutorNetworkProfileSchema.default('dependency-access'),
  /**
   * Shipped default is egress-enabled so a workspace can reach the GitHub API
   * and the bundled `gh` CLI. `network-none` remains available per workspace or
   * as an instance default; `dependency-access` is refused at open time unless
   * the host firewall is attested, and never silently downgraded.
   */
  dependencyDnsResolvers: z.array(z.string().regex(/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/)).min(1).default(['8.8.8.8', '1.1.1.1']),
  dependencyBridgeSubnet: z.string().default('172.30.240.0/24'),
  dependencyBridgeInterface: z.string().default('chm-egress0'),
  dependencyNetworkName: z.string().default('cloud-harness-dependency-access'),
  wallTtlSeconds: z.coerce.number().int().min(WORKSPACE_LIFECYCLE_BOUNDS.wallTtlSeconds.min).max(WORKSPACE_LIFECYCLE_BOUNDS.wallTtlSeconds.max).default(900),
  // The ceiling a workspace_open ttlSeconds request is clamped to. Unset means the default lifetime above,
  // so callers cannot request more than the instance already grants.
  maxWallTtlSeconds: z.coerce.number().int().min(WORKSPACE_LIFECYCLE_BOUNDS.maxWallTtlSeconds.min).max(WORKSPACE_LIFECYCLE_BOUNDS.maxWallTtlSeconds.max).optional(),
  // The environment keeps its older 30s idle floor, below the Settings floor, so existing deployments still validate.
  idleTtlSeconds: z.coerce.number().int().min(30).max(WORKSPACE_LIFECYCLE_BOUNDS.idleTtlSeconds.max).default(300),
  maxOutputBytes: z.coerce.number().int().min(1_024).max(10_485_760).default(262_144),
  // Dashboard Terminal PTYs live in runner memory: these bound how many a workspace holds, how much raw
  // output each retains for reconnecting readers, and how long one may sit idle or live at all.
  terminalMaxPerWorkspace: z.coerce.number().int().min(1).max(16).default(4),
  terminalRetainedBytes: z.coerce.number().int().min(65_536).max(16_777_216).default(1_048_576),
  terminalIdleTimeoutMs: z.coerce.number().int().min(60_000).max(86_400_000).default(900_000),
  terminalMaxLifetimeMs: z.coerce.number().int().min(60_000).max(86_400_000).default(28_800_000),
  // Managed toolbox gate. Off by default: the `bash` toolbox target runs a disposable executor-image
  // container per call, so the operator opts in before any caller can start one.
  packagesEnabled: enabled.default(false),
  /** Instance-wide TypeSafe egress switch: `off` stops skill suggestions and the Decision Plane even with a key. */
  typesafeEgress: z.enum(['on', 'off']).default('on'),
  // Decision Plane purposes the operator opted into. Empty (the default) keeps every path on its
  // deterministic behaviour; an enabled purpose still needs the owner's TypeSafe credential.
  decisionPlanePurposes: z.array(ImplementedDecisionPurposeSchema).max(IMPLEMENTED_DECISION_PURPOSES.length)
    .refine((values) => new Set(values).size === values.length, 'decision plane purposes must be unique')
    .default([]),
  // Concurrent toolbox containers per runner. Each one holds the executor memory, CPU, and pid bounds, so
  // this caps what toolbox calls can take from the host independently of the workspace limit.
  toolboxMaxConcurrent: z.coerce.number().int().min(1).max(16).default(2),
  // Managed toolbox packages. Releases live under this runner path, which must equal the host path
  // (compose HOST_PACKAGES_ROOT) because the runner mounts releases into executors through the Docker socket.
  packagesRoot: z.string().min(1).max(1_024)
    .refine((value) => value.startsWith('/') && !value.split('/').includes('..') && value !== '/', 'packagesRoot must be an absolute path below /')
    .default('/var/lib/cloud-harness/packages'),
  packagesEcosystems: z.array(BuildablePackageEcosystemSchema).min(1).max(BUILDABLE_PACKAGE_ECOSYSTEMS.length)
    .refine((values) => new Set(values).size === values.length, 'package ecosystems must be unique')
    .default(['npm', 'uv']),
  // `required` makes every plan wait for a Dashboard approval bound to its digest. In owner-bearer mode
  // there is no Dashboard, so plans still resolve but apply is refused until the operator opts into `none`.
  packagesApprovalMode: z.enum(['required', 'none']).default('required'),
  // npm lifecycle scripts run only when this is `allow` and the plan itself asked for them.
  packagesNpmLifecycleScripts: z.enum(['deny', 'allow']).default('deny'),
  packagesMaxReleaseBytes: z.coerce.number().int().min(16_777_216).max(4_294_967_296).default(536_870_912),
  packagesMaxOwnerBytes: z.coerce.number().int().min(67_108_864).max(68_719_476_736).default(4_294_967_296),
  packagesMaxBindings: z.coerce.number().int().min(1).max(256).default(32),
  packagesBuildTimeoutMs: z.coerce.number().int().min(60_000).max(1_800_000).default(600_000),
  minFreeBytes: z.coerce.number().int().min(104_857_600).default(2_147_483_648),
  maxWorkspaceBytes: z.coerce.number().int().min(104_857_600).default(2_147_483_648),
  // Repositories one multi-repository workspace may hold; they share the workspace's disk ceiling.
  maxWorkspaceRepositories: z.coerce.number().int().min(1).max(MAX_WORKSPACE_REPOSITORIES_LIMIT).default(DEFAULT_MAX_WORKSPACE_REPOSITORIES),
  maxActiveWorkspacesPerOwner: z.coerce.number().int().min(WORKSPACE_LIFECYCLE_BOUNDS.maxActiveWorkspacesPerOwner.min).max(WORKSPACE_LIFECYCLE_BOUNDS.maxActiveWorkspacesPerOwner.max).default(DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER),
  // An expired workspace stays recoverable this long before the reaper may close it; a Dashboard override
  // replaces it for workspaces opened afterwards. 0 closes clean expired workspaces on the next pass.
  recoverableGraceSeconds: z.coerce.number().int().min(WORKSPACE_LIFECYCLE_BOUNDS.recoverableGraceSeconds.min).max(WORKSPACE_LIFECYCLE_BOUNDS.recoverableGraceSeconds.max).default(DEFAULT_RECOVERABLE_GRACE_SECONDS),
  // Which lifecycle values the runner environment set explicitly, so Settings can tell them from defaults.
  lifecycleEnvironmentKeys: z.array(z.enum(['maxActiveWorkspacesPerOwner', 'idleTtlSeconds', 'wallTtlSeconds', 'maxWallTtlSeconds', 'recoverableGraceSeconds'])).max(5).default([]),
  reaperIntervalSeconds: z.coerce.number().int().min(10).max(3_600).default(30),
  artifactRoot: z.string().min(1).default('/var/lib/cloud-harness/artifacts'),
  maxArtifactBytes: z.coerce.number().int().min(1_024).max(268_435_456).default(16_777_216),
  maxPrincipalArtifactBytes: z.coerce.number().int().min(1_024).max(2_147_483_648).default(134_217_728),
  artifactRetentionSeconds: z.coerce.number().int().min(60).max(2_592_000).default(86_400),
  enableRepoCache: enabled.default(false),
  repoCacheRoot: z.string().min(1).default('/var/lib/cloud-harness/cache/repos'),
  enableToolkitCache: enabled.default(true),
  toolkitCacheRoot: z.string().min(1).default('/var/lib/cloud-harness/cache/toolkits'),
  toolkitNetworkPolicy: z.enum(['cache-only', 'runner-fetch']).default('cache-only'),
  toolkitEgressProxy: z.string().min(1).optional(),
  // Operator-owned host directory mounted read-only into every executor at
  // /opt/cloud-harness/skills, which is the worker's highest-precedence
  // `built-in` skills tier. Unset leaves the tier empty. The path is a host
  // path because the runner mounts it through the Docker socket.
  builtinSkillsRoot: z.string().min(1).max(1_024)
    .refine((value) => value.startsWith('/'), 'builtinSkillsRoot must be an absolute host path')
    .optional(),
  // AgentKit registry: the first-party, authenticated kit source. Absent key
  // material leaves the `agentkit` toolkit kind unavailable rather than
  // accepting an unverified bundle.
  agentkitRegistryUrl: httpsUrl.default('https://agentkit.best'),
  agentkitRegistryCredentialSecret: SecretNameSchema.default('AGENTKIT_REGISTRY_TOKEN'),
  agentkitRegistryKeyId: z.string().min(1).max(120).optional(),
  agentkitRegistryPublicKey: z.string().min(1).max(8_192).optional(),
  // Lets `workspace_open` expand `kitLocks` into pinned `agentkit` toolkit selections. Off until an
  // operator opts in, so a lockfile never widens what an instance installs by default.
  enableKitLockInstall: enabled.default(false),
  provisioningNetwork: z.string().min(1).default('cloud-harness-mcp_provisioning'),
  secretKeyring: SecretKeyringConfigSchema.optional(),
  legacyPrincipalMapping: z.object({
    legacyOwnerId: z.string().min(1).max(100),
    issuer: httpsUrl,
    subject: z.string().min(1).max(512)
  }).strict().optional(),
  principalRelinks: z.array(principalRelink).max(100).optional(),
  githubApp: z.object({
    appId: z.coerce.number().int().positive(),
    installationId: z.coerce.number().int().positive().optional(),
    privateKey: z.string().includes('PRIVATE KEY').max(32_768),
    appSlug: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/).optional(),
    /**
     * GitHub App OAuth client credentials. Binding an installation to a principal requires a
     * user authorization that proves the GitHub user owns or administers it; without these,
     * the dashboard cannot bind any installation.
     */
    clientId: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).optional(),
    clientSecret: z.string().min(1).max(512).optional()
  }).optional(),
  /**
   * Operator-wide GitHub fallback credential, assembled from `GH_TOKEN` and
   * then `GITHUB_TOKEN` (each also accepting a `_FILE` form). It is used only by
   * the runner, only when no GitHub App repository token is available, and only
   * in `owner-bearer` mode: an operator-wide credential must never authorize a
   * different principal, so `cloudflare-access` deployments use a
   * principal-scoped global secret instead. It is never placed in an executor
   * environment and never returned to a client.
   *
   * Length and shape are validated at load time so an unrelated environment
   * variable cannot fail runner startup; a value that cannot be a GitHub
   * credential is ignored with a warning rather than rejected.
   */
  githubToken: z.string().min(1).max(512).optional(),
  /**
   * The Cloudflare Access team domain (`CLOUDFLARE_ACCESS_ISSUER`, shared with
   * the API). The runner uses it only to register Dashboard-created OAuth clients
   * at the Managed OAuth registration endpoint; it is not a credential.
   */
  accessIssuer: httpsUrl.optional(),
  /**
   * Optional control-plane integration with Cloudflare Access Managed OAuth,
   * used to read and (with `read-write`) update the inbound MCP OAuth grant
   * session duration and access-token lifetime of one Access application. The
   * API token is runner-only: it never reaches the API, the ingress, an
   * executor, a log, or a Dashboard response. Least privilege is
   * `Access: Apps and Policies Write` (or `Read` with `read-only`).
   */
  cloudflareAccessOAuth: z.object({
    apiToken: z.string().min(20).max(512).regex(/^[^\s\0]+$/, 'Cloudflare API token must not contain whitespace'),
    accountId: z.string().regex(/^[a-f0-9]{32}$/, 'Cloudflare account ID must be 32 hexadecimal characters'),
    appId: z.string().uuid('Cloudflare Access application ID must be a UUID'),
    access: z.enum(['read-write', 'read-only']).default('read-write'),
    /** The provider's longest grant, in seconds. Defaults to the documented Cloudflare maximum. */
    maxGrantSeconds: z.coerce.number().int().min(3_600).max(315_360_000).optional()
  }).strict().optional(),
  agents: RunnerAgentsConfigSchema.optional(),
  /** The resolved `CLOUD_HARNESS_PROFILE`, recorded for diagnostics; the loader has already applied its defaults. */
  deploymentProfile: DeploymentProfileSchema.optional(),
  /** Admits webhook-triggered automation workflows. Off by default. */
  automationsEnabled: enabled,
  /** Instance-wide ceiling on automation workflows holding a workspace at once. */
  automationsMaxConcurrentWorkflows: positiveBoundedInteger(16, 2),
  /** Enables the owner-authored agent execution policies and the gate simulation. Off by default. */
  agentPoliciesEnabled: enabled,
  /** Durable agent run traces recorded by the runner. Off by default; the schema is created either way. */
  agentTraces: AgentTracesConfigSchema,
  /**
   * Lets an owner-authored automation rule opt into brokered coding (edit, test, commit, push, pull
   * request). Off by default; turning it off is also the kill switch for running coding workflows.
   */
  agentCodingEnabled: enabled,
  /** Admits the lockfile-only package install executor for coding runs. Off by default; policy still decides. */
  agentCodingPackageInstallEnabled: enabled,
  /**
   * Lets a coding workflow wait for an owner decision when a runner step needs approval. Off by default:
   * such a step then fails as APPROVALS_DISABLED, and workflows already waiting are failed by the sweeper.
   * It has no effect while AGENT_CODING_ENABLED is off, so the coding kill switch never needs it changed.
   */
  agentApprovalsEnabled: enabled,
  /**
   * Kill switch for review bundles, on by default. While approvals are on, an edit (files_write,
   * files_write_batch, files_apply_patch) a preset agent's policy holds for approval is staged in runner
   * state instead of asking and parking per call, and the owner decides one bundle when the agent
   * finishes. Off: such an edit asks and parks per call again; bundles already staged are still decided.
   */
  agentApprovalDeferEnabled: z.preprocess((value) => !(value === false || value === 'false'), z.boolean()).default(true),
  /** Longest time a coding workflow waits for a decision; the policy's approval TTL and the workspace lease can only shorten it. */
  agentApprovalTtlMinutes: positiveBoundedInteger(10_080, 60),
  /**
   * Lets a `ship-pr` or `full-autonomy` run's pull request be updated by remediation runs
   * (`agent_spawn.remediate`), each a compare-and-swap push to the run's own branch. Off by default;
   * turning it off is also the kill switch for remediation runs in flight.
   */
  agentRemediationEnabled: enabled,
  /**
   * Remediation runs one ship run's pull request may admit, counted durably when each is admitted. Each
   * makes at most one update push, so this also bounds the update pushes the pull request receives.
   */
  agentRemediationMaxAttempts: positiveBoundedInteger(10, 3),
  /** Records the notification inbox and dispatches its channels. Off by default; the schema is created either way. */
  notificationsEnabled: enabled
}).superRefine((config, context) => {
  const mode = config.authMode ?? 'owner-bearer';
  if (config.agentCodingEnabled && !(config.agentPoliciesEnabled && config.automationsEnabled)) {
    context.addIssue({ code: 'custom', path: ['agentCodingEnabled'], message: 'AGENT_CODING_ENABLED requires AGENT_POLICIES_ENABLED and AUTOMATIONS_ENABLED' });
  }
  if (config.agentCodingPackageInstallEnabled && !config.agentCodingEnabled) {
    context.addIssue({ code: 'custom', path: ['agentCodingPackageInstallEnabled'], message: 'AGENT_CODING_PACKAGE_INSTALL_ENABLED requires AGENT_CODING_ENABLED' });
  }
  if (config.agentRemediationEnabled && !config.agentCodingEnabled) {
    context.addIssue({ code: 'custom', path: ['agentRemediationEnabled'], message: 'AGENT_REMEDIATION_ENABLED requires AGENT_CODING_ENABLED' });
  }
  if (config.packagesMaxReleaseBytes > config.packagesMaxOwnerBytes) {
    context.addIssue({ code: 'custom', path: ['packagesMaxReleaseBytes'], message: 'PACKAGES_MAX_RELEASE_BYTES must not exceed PACKAGES_MAX_OWNER_BYTES' });
  }
  if (!isMultiPrincipal(mode) && config.legacyPrincipalMapping) {
    context.addIssue({ code: 'custom', path: ['legacyPrincipalMapping'], message: 'legacy principal mapping is only valid in cloudflare-access or oidc mode' });
  }
  if (!isCloudflareAccess(mode) && config.cloudflareAccessOAuth) {
    context.addIssue({ code: 'custom', path: ['cloudflareAccessOAuth'], message: 'Cloudflare Access Managed OAuth settings are only valid in cloudflare-access mode' });
  }
  if (!isMultiPrincipal(mode) && config.principalRelinks !== undefined) {
    context.addIssue({ code: 'custom', path: ['principalRelinks'], message: 'principal relinks are only valid in cloudflare-access or oidc mode' });
  }
  const relinkSources = new Set<string>();
  for (const [index, mapping] of (config.principalRelinks ?? []).entries()) {
    const key = JSON.stringify([mapping.oldIssuer, mapping.oldSubject]);
    if (relinkSources.has(key)) {
      context.addIssue({ code: 'custom', path: ['principalRelinks', index], message: 'principal relink sources must be unique' });
    }
    relinkSources.add(key);
  }
  if (!isMultiPrincipal(mode) && config.githubApp && !config.githubApp.installationId) {
    context.addIssue({ code: 'custom', path: ['githubApp', 'installationId'], message: 'GitHub App installation ID is required in owner-bearer mode' });
  }
  if (isMultiPrincipal(mode) && config.githubApp && !config.githubApp.appSlug) {
    context.addIssue({ code: 'custom', path: ['githubApp', 'appSlug'], message: `GitHub App slug is required in ${mode} mode` });
  }
  if (config.githubApp && (config.githubApp.clientId === undefined) !== (config.githubApp.clientSecret === undefined)) {
    context.addIssue({ code: 'custom', path: ['githubApp', 'clientSecret'], message: 'GitHub App client ID and client secret must be configured together' });
  }
  if (config.maxArtifactBytes > config.maxPrincipalArtifactBytes) {
    context.addIssue({ code: 'custom', path: ['maxArtifactBytes'], message: 'per-artifact quota cannot exceed principal quota' });
  }
  if (config.maxWallTtlSeconds !== undefined && config.maxWallTtlSeconds < config.wallTtlSeconds) {
    context.addIssue({ code: 'custom', path: ['maxWallTtlSeconds'], message: 'WORKSPACE_MAX_WALL_TTL_SECONDS cannot be below WORKSPACE_WALL_TTL_SECONDS' });
  }
});

export type ApiConfig = z.infer<typeof ApiConfigSchema>;
export type AgentModelProfile = z.infer<typeof AgentModelProfileSchema>;
export type RunnerAgentLimits = z.infer<typeof RunnerAgentLimitsSchema>;
export type RunnerAgentsConfig = z.infer<typeof RunnerAgentsConfigSchema>;
export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;
