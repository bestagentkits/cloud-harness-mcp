import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'AUTHENTICATION_FAILED',
  'FORBIDDEN',
  'INVALID_INPUT',
  'NOT_FOUND',
  'CONFLICT',
  'EXPIRED',
  'LIMIT_EXCEEDED',
  'TIMEOUT',
  'CANCELLED',
  'UNAVAILABLE',
  'INTERNAL_ERROR',
  'PRIVILEGE_APPROVAL_REQUIRED',
  'REPOSITORY_OPERATION_NOT_AUTHORIZED',
  'GITHUB_PERMISSION_MISSING',
  'GITHUB_RATE_LIMITED',
  'INVALID_PULL_REQUEST_BASE',
  'GITHUB_REVIEW_NOT_ALLOWED',
  'GITHUB_REVIEW_COMMENT_INVALID',
  'GITHUB_REVIEWER_UNASSIGNABLE',
  'GITHUB_MERGE_BLOCKED',
  'GITHUB_MERGE_CONFLICT',
  'GITHUB_AUTO_MERGE_UNAVAILABLE',
  'GITHUB_ACTION_FAILED',
  // A repository with the requested name already exists; never reported as a successful create.
  'GITHUB_REPOSITORY_EXISTS',
  // The principal's GitHub user authorization was revoked: GitHub refused to renew it. Not retryable
  // and never resolved by another credential; the person reconnects or disconnects it on the
  // Dashboard (Integrations → GitHub → GitHub user).
  'GITHUB_USER_AUTHORIZATION_REQUIRED',
  'UNKNOWN_REMOTE_STATE',
  'STALE_HEAD',
  'STALE_GENERATION',
  'NO_EXECUTABLE_ASSETS',
  'RUNNER_RESTARTED',
  'DEPENDENCY_EGRESS_UNAVAILABLE',
  'HOOK_FAILED',
  'EXECUTION_FAILED',
  'AUTHORIZATION_REQUIRED',
  'NOT_SUPPORTED',
  'PACKAGE_APPROVAL_REQUIRED',
  'PACKAGE_BUILD_FAILED',
  'PACKAGE_VERIFICATION_FAILED',
  // A model profile change raises spend capacity, widens agent permissions, or sends a
  // key to a new host, or a project recipe has no approval for its current manifest; only the
  // owner can make or approve it, on the Dashboard.
  'OWNER_APPROVAL_REQUIRED',
  // The operation belongs to a feature the operator has not enabled on this instance.
  'FEATURE_DISABLED',
  // An agent trace, or the page position a trace cursor points at, was removed by retention.
  'TRACE_EXPIRED'
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/**
 * Relative Dashboard paths a remediation may point to. The server picks one of these by error
 * code; a remediation never carries a path built from caller input or error text, so it cannot
 * name an owner, a token, or any other identifier.
 */
export const REMEDIATION_DASHBOARD_PATHS = [
  '/dashboard/approvals',
  '/dashboard/models',
  '/dashboard/integrations/github',
  '/dashboard/mcp-servers',
  '/dashboard/settings/agent-policies'
] as const;
export const RemediationDashboardPathSchema = z.enum(REMEDIATION_DASHBOARD_PATHS);

export const RemediationKindSchema = z.enum([
  // An owner decides on the Dashboard; retry the same call after the decision.
  'owner_approval',
  // The state moved under the caller: re-read it, then retry with the current value.
  'refresh_and_retry',
  // The request exceeds a limit or budget: narrow it, or raise the limit on the Dashboard.
  'reduce_request',
  // A person (re)connects an authorization on the Dashboard.
  'authorize',
  // An operation is still running: wait for it instead of starting another.
  'wait_for_operation',
  // A setting the call relies on is missing: an owner configures it on the Dashboard.
  'configure',
  // An owner decision is pending: wait for it with operation_wait({approvalId}) instead of retrying.
  'wait_for_approval'
]);
export type RemediationKind = z.infer<typeof RemediationKindSchema>;

/** Scalar arguments only, so a suggested call never relays caller payloads such as file content. */
const SuggestedCallArgumentSchema = z.union([z.string().max(256), z.number(), z.boolean()]);

export const ToolRemediationSchema = z.object({
  kind: RemediationKindSchema,
  summary: z.string().min(1).max(500),
  dashboardUrl: RemediationDashboardPathSchema.optional(),
  waitOperationId: z.string().regex(/^op_[A-Za-z0-9_-]{20,80}$/u).optional(),
  waitApprovalId: z.string().regex(/^(apv|pvg)_[a-f0-9]{32}$|^pkp_[A-Za-z0-9_-]{20,80}$/u).optional(),
  suggestedCall: z.object({
    tool: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u),
    arguments: z.record(z.string().max(64), SuggestedCallArgumentSchema).optional()
  }).optional()
});
export type ToolRemediation = z.infer<typeof ToolRemediationSchema>;
export const ToolResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().max(2_000),
  data: z.unknown().optional(),
  error: z
    .object({
      code: ErrorCodeSchema,
      message: z.string().max(2_000),
      retryable: z.boolean(),
      retryAfterMs: z.number().int().min(0).optional(),
      deadline: z.string().optional(),
      grantRequest: z
        .object({
          grantId: z.string(),
          workspaceId: z.string(),
          commandSha256: z.string(),
          cwd: z.string().optional(),
          expiresAt: z.string()
        })
        .optional(),
      operation: z.string().optional(),
      repository: z.string().optional(),
      requiredCapability: z.string().optional(),
      currentRemoteOid: z.string().optional(),
      expectedRemoteOid: z.string().optional(),
      currentHeadOid: z.string().optional(),
      expectedHeadOid: z.string().optional(),
      resumeAction: z.string().optional(),
      remediation: ToolRemediationSchema.optional()
    })
    .optional(),
  truncated: z.boolean().default(false),
  cursor: z.string().max(256).optional()
});

export type ToolResult = z.infer<typeof ToolResultSchema>;

export class HarnessError extends Error {
  public readonly operation?: string | undefined;
  public readonly repository?: string | undefined;
  public readonly requiredCapability?: string | undefined;
  public readonly currentRemoteOid?: string | undefined;
  public readonly expectedRemoteOid?: string | undefined;
  public readonly currentHeadOid?: string | undefined;
  public readonly expectedHeadOid?: string | undefined;
  public readonly resumeAction?: string | undefined;
  public readonly details?: {
    reason?: string | undefined;
    requiredScopes?: readonly string[] | undefined;
  };
  constructor(
    public readonly code: z.infer<typeof ErrorCodeSchema>,
    message: string,
    public readonly status = 400,
    public readonly retryable = false,
    details?: {
      operation?: string | undefined;
      repository?: string | undefined;
      requiredCapability?: string | undefined;
      currentRemoteOid?: string | undefined;
      expectedRemoteOid?: string | undefined;
      currentHeadOid?: string | undefined;
      expectedHeadOid?: string | undefined;
      resumeAction?: string | undefined;
      reason?: string | undefined;
      requiredScopes?: readonly string[] | undefined;
    }
  ) {
    super(message);
    if (details?.reason !== undefined || details?.requiredScopes !== undefined) {
      this.details = { reason: details.reason, requiredScopes: details.requiredScopes };
    }
    if (details?.operation !== undefined) {
      this.operation = details.operation;
    }
    if (details?.repository !== undefined) {
      this.repository = details.repository;
    }
    if (details?.requiredCapability !== undefined) {
      this.requiredCapability = details.requiredCapability;
    }
    if (details?.currentRemoteOid !== undefined) {
      this.currentRemoteOid = details.currentRemoteOid;
    }
    if (details?.expectedRemoteOid !== undefined) {
      this.expectedRemoteOid = details.expectedRemoteOid;
    }
    if (details?.currentHeadOid !== undefined) {
      this.currentHeadOid = details.currentHeadOid;
    }
    if (details?.expectedHeadOid !== undefined) {
      this.expectedHeadOid = details.expectedHeadOid;
    }
    if (details?.resumeAction !== undefined) {
      this.resumeAction = details.resumeAction;
    }
  }
}
