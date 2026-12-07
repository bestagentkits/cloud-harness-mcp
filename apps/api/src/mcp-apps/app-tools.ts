import {
  ProtocolError,
  ProtocolErrorCode,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type McpServer,
  type ReadResourceResult
} from '@modelcontextprotocol/server';
import { WORKSPACE_EXPLORER_LIMITS, WorkspaceShowUiInputSchema, type AppToolSpec, type ToolResult, type WorkspaceId } from '@cloud-harness/contracts';
import type { OperationBackend } from '../operation-backend.js';
import type { ContextResourceProvider } from '../mcp-context-resources.js';
import { appResources } from './workspace-explorer-resource.js';

/** Workspace record fields the render tool passes to the view; everything else stays out. */
const WORKSPACE_FIELDS = ['workspaceId', 'status', 'ref', 'repositoryUrl', 'networkProfile', 'expiresAt', 'hardExpiresAt', 'leaseState', 'leaseWarnings', 'primaryRepositoryId'] as const;
/** Repository entry fields the view's selector needs; a single-repository workspace lists none. */
const REPOSITORY_FIELDS = ['repositoryId', 'alias', 'ref', 'access', 'primary', 'path'] as const;

function repositoryEntries(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: Record<string, unknown>[] = [];
  for (const item of value.slice(0, WORKSPACE_EXPLORER_LIMITS.maxRepositories)) {
    if (!item || typeof item !== 'object') continue;
    const source = item as Record<string, unknown>;
    if (typeof source.repositoryId !== 'string' || typeof source.alias !== 'string') continue;
    const entry: Record<string, unknown> = {};
    for (const field of REPOSITORY_FIELDS) if (source[field] !== undefined) entry[field] = source[field];
    entries.push(entry);
  }
  return entries;
}

function internalError(message: string): ToolResult {
  return { ok: false, message, error: { code: 'INTERNAL_ERROR', message, retryable: false }, truncated: false };
}

/**
 * The render tool resolves and authorizes the workspace through the ordinary `workspace_status`
 * operation, so the principal, ownership, and lifecycle checks are the runner's own. It returns
 * the authorized workspace id and a summary; the view then reads only through existing read tools,
 * each authorized again on its own call. On a workspace-bound endpoint `boundWorkspaceId` is the
 * default when the caller names no workspace; an explicit `workspaceId` is authorized like any other
 * tool's. `repositoryId` is only checked for shape here: the runner validates it on every read the
 * view makes, so an unknown repository surfaces as the runner's own refusal.
 */
export async function showWorkspaceUi(backend: OperationBackend, input: Record<string, unknown>, signal: AbortSignal, boundWorkspaceId?: WorkspaceId): Promise<ToolResult> {
  const parsed = WorkspaceShowUiInputSchema.safeParse(input);
  if (!parsed.success) {
    const message = 'Invalid workspace_show_ui input';
    return { ok: false, message, error: { code: 'INVALID_INPUT', message, retryable: false }, truncated: false };
  }
  const workspaceId = parsed.data.workspaceId ?? boundWorkspaceId;
  const statusInput: Record<string, unknown> = workspaceId ? { workspaceId } : {};
  const response = await backend.call('workspace_status', statusInput, signal);
  if (!response.ok) return response;
  const record = response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : undefined;
  if (!record || typeof record.workspaceId !== 'string') return internalError('Workspace status returned no workspace');
  const workspace: Record<string, unknown> = {};
  for (const field of WORKSPACE_FIELDS) if (record[field] !== undefined) workspace[field] = record[field];
  const repositories = repositoryEntries(record.repositories);
  if (repositories) workspace.repositories = repositories;
  const data: Record<string, unknown> = { workspaceId: record.workspaceId, view: parsed.data.view, workspace };
  if (parsed.data.repositoryId) data.repositoryId = parsed.data.repositoryId;
  const repositoryHint = repositories && repositories.length > 1
    ? ` It holds ${repositories.length} repositories (${repositories.map((entry) => String(entry.alias)).join(', ')}); pass repositoryId to Git tools.`
    : '';
  return {
    ok: true,
    message: `Workspace explorer for ${record.workspaceId} (${String(record.status ?? 'unknown')}).${repositoryHint} `
      + 'Without inline MCP Apps, read the same data with files_list, files_read, git_status, git_diff, tasks_list, tasks_status, and tasks_graph.',
    data,
    truncated: false
  };
}

export async function callAppTool(backend: OperationBackend, spec: AppToolSpec, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  switch (spec.name) {
    case 'workspace_show_ui': return await showWorkspaceUi(backend, input, signal, backend.boundWorkspaceId);
  }
}

/**
 * Resource handlers for a server that serves MCP App resources without the Skills extension, plus its
 * `cloudharness://` context resources when given. A server with the Skills extension serves both
 * through that extension's resource handlers instead, because the SDK allows one handler per method.
 */
export function registerAppResources(server: McpServer, contextResources?: ContextResourceProvider): void {
  server.server.registerCapabilities({ resources: {} });
  server.server.setRequestHandler('resources/list', (): ListResourcesResult => ({ resources: appResources.list() }));
  server.server.setRequestHandler('resources/templates/list', (): ListResourceTemplatesResult => ({ resourceTemplates: contextResources?.templates() ?? [] }));
  server.server.setRequestHandler('resources/read', async (request, ctx): Promise<ReadResourceResult> => {
    const result = appResources.read(request.params.uri);
    if (result) return result;
    if (contextResources?.handles(request.params.uri)) return await contextResources.read(request.params.uri, ctx.mcpReq.signal);
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown resource URI');
  });
}
