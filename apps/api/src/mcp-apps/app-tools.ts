import {
  ProtocolError,
  ProtocolErrorCode,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type McpServer,
  type ReadResourceResult
} from '@modelcontextprotocol/server';
import { WorkspaceShowUiInputSchema, type AppToolSpec, type ToolResult } from '@cloud-harness/contracts';
import type { OperationBackend } from '../operation-backend.js';
import { appResources } from './workspace-explorer-resource.js';

/** Workspace record fields the render tool passes to the view; everything else stays out. */
const WORKSPACE_FIELDS = ['workspaceId', 'status', 'ref', 'repositoryUrl', 'networkProfile', 'expiresAt', 'hardExpiresAt', 'leaseState', 'leaseWarnings'] as const;

function internalError(message: string): ToolResult {
  return { ok: false, message, error: { code: 'INTERNAL_ERROR', message, retryable: false }, truncated: false };
}

/**
 * The render tool resolves and authorizes the workspace through the ordinary `workspace_status`
 * operation, so the principal, ownership, and lifecycle checks are the runner's own. It returns
 * the authorized workspace id and a summary; the view then reads only through existing read tools,
 * each authorized again on its own call.
 */
export async function showWorkspaceUi(backend: OperationBackend, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const parsed = WorkspaceShowUiInputSchema.safeParse(input);
  if (!parsed.success) {
    const message = 'Invalid workspace_show_ui input';
    return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
  }
  const statusInput: Record<string, unknown> = parsed.data.workspaceId ? { workspaceId: parsed.data.workspaceId } : {};
  const response = await backend.call('workspace_status', statusInput, signal);
  if (!response.ok) return response;
  const record = response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : undefined;
  if (!record || typeof record.workspaceId !== 'string') return internalError('Workspace status returned no workspace');
  const workspace: Record<string, unknown> = {};
  for (const field of WORKSPACE_FIELDS) if (record[field] !== undefined) workspace[field] = record[field];
  return {
    ok: true,
    message: `Workspace explorer for ${record.workspaceId} (${String(record.status ?? 'unknown')}). `
      + 'Without inline MCP Apps, read the same data with files_list, files_read, git_status, git_diff, tasks_list, tasks_status, and tasks_graph.',
    data: { workspaceId: record.workspaceId, view: parsed.data.view, workspace },
    truncated: false
  };
}

export async function callAppTool(backend: OperationBackend, spec: AppToolSpec, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  switch (spec.name) {
    case 'workspace_show_ui': return await showWorkspaceUi(backend, input, signal);
  }
}

/**
 * Resource handlers for a server that serves MCP App resources and nothing else. A server with the
 * Skills extension serves them through that extension's resource handlers instead, because the SDK
 * allows one handler per method.
 */
export function registerAppResources(server: McpServer): void {
  server.server.registerCapabilities({ resources: {} });
  server.server.setRequestHandler('resources/list', (): ListResourcesResult => ({ resources: appResources.list() }));
  server.server.setRequestHandler('resources/templates/list', (): ListResourceTemplatesResult => ({ resourceTemplates: [] }));
  server.server.setRequestHandler('resources/read', (request): ReadResourceResult => {
    const result = appResources.read(request.params.uri);
    if (!result) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown resource URI');
    return result;
  });
}
