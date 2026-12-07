import { z } from 'zod';
import {
  AgentPolicyProjectIdSchema,
  AgentPolicyScopeSchema,
  AgentPolicyWeakeningDigestSchema,
  PolicyChangeSchema
} from './agent-policy-api.js';
import { AgentApprovalIdSchema } from './coding-actions.js';
import { PackagePlanIdSchema } from './package-schemas.js';
import { RunnerPrincipalSelectorSchema } from './runner-api.js';

/**
 * One principal-scoped feed over every decision that waits on the owner. The runner reads each source
 * (privilege grants, package plans, agent action approvals, owner-activation requests and broken
 * authorizations) at request time and projects it into one item shape; no item is mirrored into a second
 * table. An item carries ids, kinds, states, digests and bounded server-written text only: never command
 * text, diff bodies, environment values or tokens. The owner's `approval_feed_get` of an agent action adds
 * one bounded, redacted detail (`ApprovalAgentActionDetailSchema`) that lists and events never carry.
 *
 * Only the Dashboard decides an item, through its session-bound BFF. No MCP tool and no agent can decide
 * one; `operation_wait` only observes.
 */

export const APPROVAL_KINDS = ['privilege_grant', 'package_plan', 'agent_action', 'activation', 'reauthorization'] as const;
export const ApprovalKindSchema = z.enum(APPROVAL_KINDS);

/**
 * `RESOLVED` closes an activation or reauthorization item whose subject the owner enabled or reconnected.
 * `CONSUMED` is an approved item whose single use was spent.
 */
export const APPROVAL_ITEM_STATES = ['PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CONSUMED', 'RESOLVED'] as const;
export const ApprovalItemStateSchema = z.enum(APPROVAL_ITEM_STATES);

export const PrivilegeGrantIdSchema = z.string().regex(/^pvg_[a-f0-9]{32}$/u);
/** An MCP client's recorded request that the owner enable a model profile, automation rule or task recipe. */
export const ActivationRequestIdSchema = z.string().regex(/^oar_[a-f0-9]{32}$/u);
/** Derived from the broken connection's id; stable for that connection and readable only by its principal. */
export const ReauthorizationItemIdSchema = z.string().regex(/^rea_[a-f0-9]{32}$/u);

export const ApprovalItemIdSchema = z.union([
  PrivilegeGrantIdSchema,
  PackagePlanIdSchema,
  AgentApprovalIdSchema,
  ActivationRequestIdSchema,
  ReauthorizationItemIdSchema
]);

/** The kind an item id belongs to, read from its prefix; null for an id no source issues. */
export function approvalKindOfId(id: string): z.infer<typeof ApprovalKindSchema> | null {
  if (PrivilegeGrantIdSchema.safeParse(id).success) return 'privilege_grant';
  if (PackagePlanIdSchema.safeParse(id).success) return 'package_plan';
  if (AgentApprovalIdSchema.safeParse(id).success) return 'agent_action';
  if (ActivationRequestIdSchema.safeParse(id).success) return 'activation';
  if (ReauthorizationItemIdSchema.safeParse(id).success) return 'reauthorization';
  return null;
}

/**
 * Dashboard pages an item may link to. The server picks one by kind and subject; an item never carries a
 * path built from caller input.
 */
export const APPROVAL_DASHBOARD_PATHS = [
  '/dashboard/approvals',
  '/dashboard/models',
  '/dashboard/automations',
  '/dashboard/integrations/github',
  '/dashboard/mcp-servers'
] as const;
export const ApprovalDashboardPathSchema = z.enum(APPROVAL_DASHBOARD_PATHS);

export const ApprovalSubjectTypeSchema = z.enum([
  'workspace', 'agent', 'workflow', 'model_profile', 'automation_rule', 'task_recipe', 'mcp_connection', 'github_user'
]);

export const ApprovalSubjectSchema = z.object({
  type: ApprovalSubjectTypeSchema,
  id: z.string().min(1).max(200)
}).strict();

export const APPROVAL_LIMITS = {
  defaultListLimit: 50,
  maxListLimit: 100,
  maxTitleChars: 200,
  maxSummaryChars: 1_000
} as const;

const instant = z.string().max(64);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);

export const ApprovalRiskSchema = z.object({
  level: z.enum(['low', 'medium', 'high', 'critical']),
  confidence: z.number().min(0).max(1).nullable()
}).strict();

export const ApprovalItemSchema = z.object({
  approvalId: ApprovalItemIdSchema,
  kind: ApprovalKindSchema,
  state: ApprovalItemStateSchema,
  title: z.string().min(1).max(APPROVAL_LIMITS.maxTitleChars),
  /** Server-written description of what is being decided; never the raw command, diff or prompt. */
  summary: z.string().max(APPROVAL_LIMITS.maxSummaryChars),
  subject: ApprovalSubjectSchema,
  /** The workspace the item belongs to, when it belongs to one. */
  workspaceId: z.string().max(200).nullable(),
  /** False for activation and reauthorization items: the owner acts on the linked settings page instead. */
  decidable: z.boolean(),
  /** The digest a decision must name; null for items that are not decided here. */
  digest: sha256.nullable(),
  dashboardUrl: ApprovalDashboardPathSchema,
  createdAt: instant,
  expiresAt: instant.nullable(),
  decidedAt: instant.nullable(),
  /** True when Approve & Remember can turn this approval into a narrow policy rule. */
  rememberable: z.boolean(),
  risk: ApprovalRiskSchema.nullable()
}).strict();

/** Bounds of the owner-only detail of an agent action approval. */
export const APPROVAL_DETAIL_LIMITS = {
  maxCommandTokens: 32,
  maxTokenChars: 200,
  maxPaths: 50,
  maxPathChars: 300,
  /** The redacted line diff shown for one staged edit of a review bundle. */
  maxPreviewChars: 4_000,
  /** Every preview of one bundle together; entries past it are withheld with reason `budget`. */
  maxPreviewTotalChars: 32_000
} as const;

/**
 * Why a staged edit shows no diff: a credential-like path is never previewed, nor a diff still holding a
 * private key block after redaction; binary content has no line diff, a base the runner did not keep (too
 * large to read whole) cannot be compared, and the bundle's shared preview budget may already be spent.
 */
export const ApprovalDiffPreviewWithheldSchema = z.enum(['credential_path', 'credential_content', 'binary', 'unavailable', 'budget']);

/**
 * A bounded line diff of one staged edit, for the owner deciding a review bundle. The whole diff is
 * redacted for credential-shaped text before it is cut to `maxPreviewChars` at a line boundary, so a cut
 * never exposes a partial secret. Plain text: clients render it as text, never as markup.
 */
export const ApprovalDiffPreviewSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('shown'),
    text: z.string().max(APPROVAL_DETAIL_LIMITS.maxPreviewChars),
    truncated: z.boolean()
  }).strict(),
  z.object({ state: z.literal('withheld'), reason: ApprovalDiffPreviewWithheldSchema }).strict()
]);

const boundedCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * What an agent's held tool call would do, for the owner deciding it: the argv with credential-shaped
 * tokens redacted, the paths it touches, the payload hash the decision binds, and line and file counts of
 * an edit. Every list and string is bounded (the counts give the full sizes) and nothing carries
 * environment values. File content appears only as a review bundle entry's redacted, bounded diff
 * preview. Returned only by `approval_feed_get` to the owner; never part of a list item or an event.
 */
export const ApprovalAgentActionDetailSchema = z.object({
  kind: z.literal('agent_action'),
  actionClass: z.string().min(1).max(64),
  repository: z.string().max(200),
  branch: z.string().max(255).nullable(),
  command: z.array(z.string().max(APPROVAL_DETAIL_LIMITS.maxTokenChars)).max(APPROVAL_DETAIL_LIMITS.maxCommandTokens),
  commandTokenCount: boundedCount,
  paths: z.array(z.string().max(APPROVAL_DETAIL_LIMITS.maxPathChars)).max(APPROVAL_DETAIL_LIMITS.maxPaths),
  pathCount: boundedCount,
  /** The effect payload hash of the exact tool input; the decision digest binds it. */
  payloadHash: sha256.nullable(),
  /** Counts of a held edit; null when the call is not an edit. */
  diff: z.object({ files: boundedCount.nullable(), additions: boundedCount.nullable(), deletions: boundedCount.nullable() }).strict().nullable(),
  /**
   * Set only for a review bundle: the edits a preset agent staged outside the checkout during its run, one
   * entry per path, with line counts against the file as it was when first staged. The decision digest
   * binds every entry's path, base and content hash. `preview` is the one place content appears: a
   * bounded, redacted line diff (`ApprovalDiffPreviewSchema`); runners that predate it omit it.
   */
  bundle: z.object({
    entryCount: boundedCount,
    entries: z.array(z.object({
      path: z.string().max(APPROVAL_DETAIL_LIMITS.maxPathChars),
      /** True when the path did not exist when it was first staged. */
      created: z.boolean(),
      additions: boundedCount.nullable(),
      deletions: boundedCount.nullable(),
      preview: ApprovalDiffPreviewSchema.optional()
    }).strict()).max(APPROVAL_DETAIL_LIMITS.maxPaths)
  }).strict().optional()
}).strict();

export const ApprovalDecisionSchema = z.enum(['approve', 'deny']);

/** Confirms the policy change the owner previewed; both values come from `approval_remember_preview`. */
export const ApprovalRememberConfirmationSchema = z.object({
  /** The policy head version the preview was computed against; 0 when there was no head. */
  expectedVersion: z.number().int().nonnegative(),
  weakeningDigest: AgentPolicyWeakeningDigestSchema
}).strict();

// ---------------------------------------------------------------------------
// API ⇄ runner internal channel (`POST /v1/internal/approvals`, service token).

const principalScoped = { version: z.literal(1), principal: RunnerPrincipalSelectorSchema };
const owner = <O extends string, I extends z.ZodType>(operation: O, input: I) =>
  z.object({ ...principalScoped, operation: z.literal(operation), input }).strict();

export const ApprovalFeedCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/u);

export const ApprovalFeedRunnerRequestSchema = z.discriminatedUnion('operation', [
  owner('approval_feed_list', z.object({
    state: ApprovalItemStateSchema.optional(),
    kind: ApprovalKindSchema.optional(),
    cursor: ApprovalFeedCursorSchema.optional(),
    limit: z.number().int().min(1).max(APPROVAL_LIMITS.maxListLimit).default(APPROVAL_LIMITS.defaultListLimit)
  }).strict()),
  owner('approval_feed_get', z.object({ approvalId: ApprovalItemIdSchema }).strict()),
  owner('approval_feed_decide', z.object({
    approvalId: ApprovalItemIdSchema,
    decision: ApprovalDecisionSchema,
    /** The digest the owner reviewed; a different current digest is refused as APPROVAL_STALE. */
    digest: sha256,
    /** Approve & Remember: also write the previewed policy rule, atomically with the decision. */
    remember: ApprovalRememberConfirmationSchema.optional()
  }).strict()),
  owner('approval_remember_preview', z.object({ approvalId: ApprovalItemIdSchema }).strict())
]);

export const ApprovalRememberPreviewSchema = z.object({
  approvalId: ApprovalItemIdSchema,
  scope: AgentPolicyScopeSchema,
  projectId: AgentPolicyProjectIdSchema.nullable(),
  changes: z.array(PolicyChangeSchema).max(50),
  weakenings: z.array(z.string().max(300)).max(50),
  weakeningDigest: AgentPolicyWeakeningDigestSchema,
  expectedVersion: z.number().int().nonnegative(),
  /** Plain-language note on how far the rule reaches beyond this one action. */
  scopeWarning: z.string().max(500)
}).strict();

export const ApprovalFeedRunnerDataSchemas = {
  approval_feed_list: z.object({
    items: z.array(ApprovalItemSchema).max(APPROVAL_LIMITS.maxListLimit),
    nextCursor: ApprovalFeedCursorSchema.nullable()
  }).strict(),
  approval_feed_get: z.object({ item: ApprovalItemSchema, detail: ApprovalAgentActionDetailSchema.optional() }).strict(),
  approval_feed_decide: z.object({
    item: ApprovalItemSchema,
    /** The policy revision Approve & Remember wrote; null for a plain decision and for a remembered recipe pin. */
    rememberedRevisionId: z.string().regex(/^apr_[a-f0-9]{32}$/u).nullable()
  }).strict(),
  approval_remember_preview: ApprovalRememberPreviewSchema
} as const;

/**
 * NOT_FOUND also covers an id of another principal, so ids cannot be probed. NOT_DECIDABLE: activation and
 * reauthorization items are acted on from their settings page. REMEMBER_NOT_ALLOWED: the approval has no
 * narrow rule that could cover it (a hard deny, a global mandatory approval or a platform invariant).
 * CONFLICT / CONFIRMATION_REQUIRED: the remembered policy moved since the preview.
 */
export const APPROVAL_FEED_ERROR_CODES = [
  'APPROVAL_NOT_FOUND', 'APPROVAL_EXPIRED', 'APPROVAL_STALE', 'APPROVAL_ALREADY_DECIDED',
  'APPROVAL_NOT_DECIDABLE', 'REMEMBER_NOT_ALLOWED', 'CONFLICT', 'CONFIRMATION_REQUIRED'
] as const;

export const ApprovalFeedRunnerErrorCodeSchema = z.enum([
  'INVALID_INPUT', 'FEATURE_DISABLED', ...APPROVAL_FEED_ERROR_CODES, 'UNAVAILABLE', 'INTERNAL'
]);

export const ApprovalFeedRunnerResponseSchema = z.union([
  z.object({ ok: z.literal(true), data: z.unknown() }).strict(),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: ApprovalFeedRunnerErrorCodeSchema, message: z.string().max(500) }).strict()
  }).strict()
]);

export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;
export type ApprovalItemState = z.infer<typeof ApprovalItemStateSchema>;
export type ApprovalSubject = z.infer<typeof ApprovalSubjectSchema>;
export type ApprovalSubjectType = z.infer<typeof ApprovalSubjectTypeSchema>;
export type ApprovalItem = z.infer<typeof ApprovalItemSchema>;
export type ApprovalAgentActionDetail = z.infer<typeof ApprovalAgentActionDetailSchema>;
export type ApprovalDiffPreview = z.infer<typeof ApprovalDiffPreviewSchema>;
export type ApprovalDashboardPath = z.infer<typeof ApprovalDashboardPathSchema>;
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;
export type ApprovalRememberConfirmation = z.infer<typeof ApprovalRememberConfirmationSchema>;
export type ApprovalRememberPreview = z.infer<typeof ApprovalRememberPreviewSchema>;
export type ApprovalFeedRunnerRequest = z.infer<typeof ApprovalFeedRunnerRequestSchema>;
export type ApprovalFeedRunnerOperation = ApprovalFeedRunnerRequest['operation'];
export type ApprovalFeedRunnerErrorCode = z.infer<typeof ApprovalFeedRunnerErrorCodeSchema>;
export type ApprovalFeedRunnerResponse = z.infer<typeof ApprovalFeedRunnerResponseSchema>;
