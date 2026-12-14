import {
  AgentIdSchema,
  ApprovalItemIdSchema,
  OperationIdSchema,
  ToolRemediationSchema,
  WorkspaceIdSchema,
  type RemediationDashboardPathSchema,
  type ToolRemediation,
  type ToolResult
} from '@cloud-harness/contracts';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { z } from 'zod';

type DashboardPath = z.infer<typeof RemediationDashboardPathSchema>;

/** What the server knows about the call, never taken from the error text. */
export type RemediationContext = {
  /** The tool that produced the result, when it is one of this server's tools. */
  toolName?: string | undefined;
  /** The validated tool input; only opaque, schema-checked identifiers are read from it. */
  input?: Record<string, unknown> | undefined;
  /** True only where the instance serves the operator Dashboard; otherwise no `dashboardUrl` is emitted. */
  dashboard?: boolean | undefined;
};

const AGENT_SPEND_TOOL = /^(?:agent_|model_)/u;

/**
 * A `dashboardUrl` is a path on the harness origin, so it is useful only to a session that reached
 * the harness there. A managed API-key session comes through the edge host, which serves no
 * Dashboard, so it gets no link. `apiKeyId` is set by the server after it verifies the key; a
 * caller cannot supply it.
 */
export function dashboardLinksFor(instanceServesDashboard: boolean | undefined, authInfo: AuthInfo | undefined): boolean {
  return instanceServesDashboard === true && authInfo?.extra?.apiKeyId === undefined;
}

/**
 * Derives structured recovery guidance for a failed tool result. Every field comes from the error
 * code, the tool name, fixed server text, and the Dashboard path allowlist; the summary never
 * repeats the error message, so nothing the runner or a repository wrote reaches it.
 */
export function remediationFor(result: ToolResult, context: RemediationContext = {}): ToolRemediation | undefined {
  const error = result.error;
  if (result.ok || !error) return undefined;
  const tool = context.toolName;
  const workspaceArgument = workspaceArgumentFrom(context.input);
  const dashboard = (path: DashboardPath): { dashboardUrl?: DashboardPath } => (context.dashboard ? { dashboardUrl: path } : {});
  let remediation: ToolRemediation | undefined;
  switch (error.code) {
    case 'PRIVILEGE_APPROVAL_REQUIRED':
      remediation = {
        kind: 'owner_approval',
        summary: 'An owner must approve this privileged command on the Dashboard Approvals page before it can run; then retry the same call.',
        ...dashboard('/dashboard/approvals')
      };
      break;
    case 'PACKAGE_APPROVAL_REQUIRED':
      remediation = {
        kind: 'owner_approval',
        summary: 'The package plan is waiting for an owner decision on the Dashboard Approvals page; check it with packages_status and apply it once approved.',
        ...dashboard('/dashboard/approvals'),
        suggestedCall: { tool: 'packages_status' }
      };
      break;
    case 'OWNER_APPROVAL_REQUIRED':
      remediation = tool === 'task_recipe'
        ? {
          kind: 'owner_approval',
          summary: 'The owner must approve this project recipe for its current manifest on the Dashboard (Settings, Agent policies, Task recipes); then retry the same call. Nothing ran.',
          ...dashboard('/dashboard/settings/agent-policies')
        }
        : {
          kind: 'owner_approval',
          summary: 'Only the owner can make this model profile change, on the Dashboard Models page. Nothing was applied.',
          ...dashboard('/dashboard/models')
        };
      break;
    case 'STALE_HEAD':
      remediation = {
        kind: 'refresh_and_retry',
        summary: 'The branch head moved since you read it. Re-read the repository state, review the new commits, then retry with the current head.',
        suggestedCall: { tool: 'git_status', ...withArguments(workspaceArgument) }
      };
      break;
    case 'STALE_GENERATION':
    case 'CONFLICT':
      remediation = conflictRemediation(tool, workspaceArgument);
      break;
    case 'LIMIT_EXCEEDED':
      remediation = tool !== undefined && AGENT_SPEND_TOOL.test(tool)
        ? {
          kind: 'reduce_request',
          summary: 'The request exceeds a configured budget or limit. Lower the requested budget, or ask the owner to raise the profile limit or spend policy on the Dashboard Models page.',
          ...dashboard('/dashboard/models')
        }
        : {
          kind: 'reduce_request',
          summary: 'The request exceeds a configured limit. Narrow it (fewer items, a smaller range, or a cursor) and retry, or free capacity by closing what you no longer need.'
        };
      break;
    case 'AUTHORIZATION_REQUIRED':
      remediation = {
        kind: 'authorize',
        summary: 'The downstream MCP server needs OAuth authorization. A person connects it on the Dashboard MCP servers page; then retry.',
        ...dashboard('/dashboard/mcp-servers')
      };
      break;
    case 'GITHUB_USER_AUTHORIZATION_REQUIRED':
      remediation = {
        kind: 'authorize',
        summary: 'GitHub refused to renew your GitHub user authorization. Reconnect it on the Dashboard (Integrations, GitHub); retrying without reconnecting fails the same way.',
        ...dashboard('/dashboard/integrations/github')
      };
      break;
    case 'TIMEOUT':
      remediation = timeoutRemediation(tool, context.input, result.data);
      break;
    default:
      remediation = error.resumeAction === 'dashboard:models'
        ? {
          kind: 'configure',
          summary: 'This call needs a model profile the owner manages on the Dashboard Models page: pass profileId explicitly, or ask the owner to set a default model profile.',
          ...dashboard('/dashboard/models'),
          suggestedCall: { tool: 'model_profile_list' }
        }
        : undefined;
  }
  if (!remediation) return undefined;
  // A builder bug must never produce an off-contract result; it drops the guidance instead.
  const parsed = ToolRemediationSchema.safeParse(remediation);
  return parsed.success ? parsed.data : undefined;
}

/** Adds remediation to a failed result; results that already carry one, or succeed, are returned as is. */
export function withRemediation(result: ToolResult, context: RemediationContext = {}): ToolResult {
  if (result.ok || !result.error || result.error.remediation) return result;
  const remediation = remediationFor(result, context);
  return remediation ? { ...result, error: { ...result.error, remediation } } : result;
}

function conflictRemediation(tool: string | undefined, workspaceArgument: Record<string, string>): ToolRemediation {
  if (tool === 'model_profile_update') {
    return {
      kind: 'refresh_and_retry',
      summary: 'The profile changed since you read it, or the idempotencyKey was reused with different input. Re-read it, then retry with the current expectedGeneration and a new key.',
      suggestedCall: { tool: 'model_profile_list' }
    };
  }
  return {
    kind: 'refresh_and_retry',
    summary: 'The target changed concurrently, or an idempotencyKey was reused with different input. Re-read the current state, then retry with current values; use a new idempotencyKey only for a genuinely new request.',
    ...(workspaceArgument.workspaceId ? { suggestedCall: { tool: 'workspace_status', arguments: workspaceArgument } } : {})
  };
}

function timeoutRemediation(tool: string | undefined, input: Record<string, unknown> | undefined, data: unknown): ToolRemediation | undefined {
  if (tool === 'operation_wait') {
    const approval = ApprovalItemIdSchema.safeParse(input?.approvalId);
    if (approval.success) {
      const waitable = ToolRemediationSchema.shape.waitApprovalId.safeParse(approval.data);
      return {
        kind: 'wait_for_approval',
        summary: 'The approval is still waiting for an owner decision. Wait for it again instead of retrying the action.',
        ...(waitable.success && waitable.data ? { waitApprovalId: waitable.data } : {}),
        suggestedCall: { tool: 'operation_wait', arguments: { approvalId: approval.data } }
      };
    }
    const agent = AgentIdSchema.safeParse(input?.agentId);
    if (agent.success) {
      return {
        kind: 'wait_for_operation',
        summary: 'The agent is still working. Wait for it again instead of starting another agent.',
        suggestedCall: { tool: 'operation_wait', arguments: { agentId: agent.data } }
      };
    }
  }
  const fromInput = tool === 'operation_wait' || tool === 'operation_status' ? input?.operationId : undefined;
  const fromData = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).operationId : undefined;
  const operation = OperationIdSchema.safeParse(fromInput ?? fromData);
  if (!operation.success) return undefined;
  return {
    kind: 'wait_for_operation',
    summary: 'The operation is still running. Wait for it again instead of starting a new one.',
    waitOperationId: operation.data,
    suggestedCall: { tool: 'operation_wait', arguments: { operationId: operation.data } }
  };
}

function workspaceArgumentFrom(input: Record<string, unknown> | undefined): Record<string, string> {
  const parsed = WorkspaceIdSchema.safeParse(input?.workspaceId);
  return parsed.success ? { workspaceId: parsed.data } : {};
}

function withArguments(argumentsRecord: Record<string, string>): { arguments?: Record<string, string> } {
  return Object.keys(argumentsRecord).length > 0 ? { arguments: argumentsRecord } : {};
}
