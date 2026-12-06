import { ProtocolError, ProtocolErrorCode, type ListResourceTemplatesResult, type ReadResourceResult } from '@modelcontextprotocol/server';
import {
  CONTEXT_RESOURCE_KINDS,
  CONTEXT_RESOURCE_LIMITS,
  CONTEXT_RESOURCE_MIME_TYPE,
  CONTEXT_RESOURCE_URI_PATTERN,
  WorkspaceIdSchema,
  contextResourceUri,
  type ContextResourceKind,
  type RunnerOperation,
  type RunnerResponse
} from '@cloud-harness/contracts';

/** The single runner path a context resource reads through: the session's own principal-bound `call`. */
export type ContextResourceBackend = {
  call(operation: RunnerOperation, input: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse>;
};

/**
 * Read-only workspace context resources. A read is a bounded projection of tools the session could
 * call itself, issued through the same principal-bound runner path, so the runner's ownership check
 * decides access: another principal's workspace, an unknown one, and an unauthenticated session all
 * read as the same "not found", and nothing from the request is echoed back.
 */
export type ContextResourceProvider = {
  templates(): ListResourceTemplatesResult['resourceTemplates'];
  handles(uri: string): boolean;
  read(uri: string, signal?: AbortSignal): Promise<ReadResourceResult>;
};

const DESCRIPTIONS: Record<ContextResourceKind, { title: string; description: string }> = {
  summary: {
    title: 'Workspace summary',
    description: 'Lifecycle state, repository, ref, network profile, lease, and checkouts of one of your workspaces.'
  },
  'git-status': {
    title: 'Workspace Git status',
    description: `Branch, change counts, up to ${CONTEXT_RESOURCE_LIMITS.maxChangedPaths} changed paths, and staged and unstaged diff sizes for the workspace's primary repository.`
  },
  agents: {
    title: 'Workspace agents',
    description: `State of up to ${CONTEXT_RESOURCE_LIMITS.maxAgents} coding agents in the workspace.`
  }
};

const WORKSPACE_FIELDS = ['workspaceId', 'status', 'ref', 'repositoryUrl', 'networkProfile', 'createdAt', 'expiresAt', 'hardExpiresAt', 'leaseState', 'primaryRepositoryId'] as const;
const REPOSITORY_FIELDS = ['repositoryId', 'alias', 'repositoryUrl', 'ref', 'access', 'primary', 'path'] as const;
const AGENT_FIELDS = ['agentId', 'parentAgentId', 'profileId', 'status', 'createdAt', 'startedAt', 'terminalAt', 'terminalReasonCode', 'outcomeUnknown', 'runtime'] as const;
const NOT_FOUND_CODES = new Set(['NOT_FOUND', 'FORBIDDEN', 'AUTHENTICATION_FAILED', 'INVALID_INPUT']);

function pick(source: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof source !== 'object' || source === null) return {};
  const record = source as Record<string, unknown>;
  return Object.fromEntries(fields.filter((field) => record[field] !== undefined).map((field) => [field, record[field]]));
}

function clip(value: string): string {
  return value.length <= CONTEXT_RESOURCE_LIMITS.maxPathChars ? value : `${value.slice(0, CONTEXT_RESOURCE_LIMITS.maxPathChars - 1)}…`;
}

function notFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, 'Resource not found');
}

function unavailable(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InternalError, 'Resource unavailable');
}

function dataOf(response: RunnerResponse): Record<string, unknown> {
  if (!response.ok) throw NOT_FOUND_CODES.has(response.error?.code ?? '') ? notFound() : unavailable();
  return typeof response.data === 'object' && response.data !== null ? response.data as Record<string, unknown> : {};
}

/** Parses `git status --short --branch` output into counts and a bounded path list. */
export function summarizeGitStatus(output: string): Record<string, unknown> {
  const lines = output.split('\n').filter((line) => line.length > 0);
  const branchLine = lines[0]?.startsWith('## ') ? lines.shift()!.slice(3) : null;
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  const changes: Array<{ status: string; path: string }> = [];
  for (const line of lines) {
    const status = line.slice(0, 2);
    const [x, y] = [status[0] ?? ' ', status[1] ?? ' '];
    if (status === '??') counts.untracked += 1;
    else if (x === 'U' || y === 'U' || status === 'AA' || status === 'DD') counts.conflicted += 1;
    else {
      if (x !== ' ') counts.staged += 1;
      if (y !== ' ') counts.unstaged += 1;
    }
    if (changes.length < CONTEXT_RESOURCE_LIMITS.maxChangedPaths) changes.push({ status, path: clip(line.slice(3)) });
  }
  return {
    branch: branchLine === null ? null : clip(branchLine),
    clean: lines.length === 0,
    counts,
    changedPaths: changes,
    omittedPaths: lines.length - changes.length
  };
}

async function diffSize(backend: ContextResourceBackend, workspaceId: string, staged: boolean, signal?: AbortSignal): Promise<{ bytes: number | null; tooLarge?: true }> {
  const response = await backend.call('git_diff', { workspaceId, staged, limit: 1 }, signal);
  if (!response.ok) return response.error?.code === 'LIMIT_EXCEEDED' ? { bytes: null, tooLarge: true } : { bytes: null };
  const total = (response.data as Record<string, unknown> | undefined)?.totalBytes;
  return { bytes: typeof total === 'number' && Number.isSafeInteger(total) ? total : null };
}

async function readKind(backend: ContextResourceBackend, workspaceId: string, kind: ContextResourceKind, signal?: AbortSignal): Promise<Record<string, unknown>> {
  // Every kind first reads the workspace itself, so ownership is checked the same way for all three.
  const workspace = dataOf(await backend.call('workspace_status', { workspaceId }, signal));
  if (kind === 'summary') {
    const repositories = Array.isArray(workspace.repositories) ? workspace.repositories.map((entry) => pick(entry, REPOSITORY_FIELDS)) : [];
    return { workspace: pick(workspace, WORKSPACE_FIELDS), repositories };
  }
  if (kind === 'git-status') {
    const status = dataOf(await backend.call('git_status', { workspaceId }, signal));
    const output = typeof status.output === 'string' ? status.output : '';
    const [unstaged, staged] = await Promise.all([diffSize(backend, workspaceId, false, signal), diffSize(backend, workspaceId, true, signal)]);
    return { workspaceId, ...summarizeGitStatus(output), diff: { unstaged, staged } };
  }
  const agents = dataOf(await backend.call('agent_list', { workspaceId, limit: CONTEXT_RESOURCE_LIMITS.maxAgents }, signal));
  const list = Array.isArray(agents.agents) ? agents.agents.map((agent) => pick(agent, AGENT_FIELDS)) : [];
  return { workspaceId, agents: list, more: typeof agents.nextCursor === 'string' && agents.nextCursor.length > 0 };
}

export function contextResources(backend: ContextResourceBackend): ContextResourceProvider {
  return {
    templates: () => CONTEXT_RESOURCE_KINDS.map((kind) => ({
      uriTemplate: contextResourceUri('{workspaceId}', kind),
      name: `workspace-${kind}`,
      title: DESCRIPTIONS[kind].title,
      description: `${DESCRIPTIONS[kind].description} Read-only; a workspace you do not own reads as not found.`,
      mimeType: CONTEXT_RESOURCE_MIME_TYPE
    })),
    handles: (uri) => uri.startsWith('cloudharness://'),
    read: async (uri, signal) => {
      const match = CONTEXT_RESOURCE_URI_PATTERN.exec(uri);
      const workspaceId = WorkspaceIdSchema.safeParse(match?.[1]);
      if (!match || !workspaceId.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid resource URI');
      const kind = match[2] as ContextResourceKind;
      const body = await readKind(backend, workspaceId.data, kind, signal);
      let text = JSON.stringify(body);
      if (Buffer.byteLength(text) > CONTEXT_RESOURCE_LIMITS.maxBytes) {
        // Only long path or agent lists can push a body past the bound; keep the summary and drop the lists.
        text = JSON.stringify({ ...body, changedPaths: undefined, agents: undefined, repositories: undefined, truncated: true });
        if (Buffer.byteLength(text) > CONTEXT_RESOURCE_LIMITS.maxBytes) throw unavailable();
      }
      return { contents: [{ uri: contextResourceUri(workspaceId.data, kind), mimeType: CONTEXT_RESOURCE_MIME_TYPE, text }] };
    }
  };
}
