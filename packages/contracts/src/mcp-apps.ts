import { z } from 'zod';
import { MAX_WORKSPACE_REPOSITORIES_LIMIT } from './config.js';
import { RepositorySelectorSchema, WorkspaceIdSchema } from './identifiers.js';
import type { RunnerOperation } from './runner-api.js';
import type { ToolSpec } from './tool-schemas.js';

/**
 * MCP Apps (`io.modelcontextprotocol/ui`): inline views a host renders in a sandboxed iframe.
 *
 * The native remote endpoints serve one trusted, server-bundled view and one render tool that
 * names it. The view holds no credentials: it reads the workspace only by asking the host to call
 * existing read-only tools, and every such call is authorized by the server exactly as if the
 * model had made it. The render tool is not a runner operation, so `TOOL_SPECS` and the runner
 * contract stay unchanged.
 */

/** The only MCP Apps content type this protocol version defines. */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * Versioned so a host that caches views by URI never pairs a new tool with a stale bundle: a
 * breaking change to the view publishes a new URI instead of changing this one.
 */
export const WORKSPACE_EXPLORER_RESOURCE_URI = 'ui://cloud-harness/workspace-explorer-v1.html';

export const WORKSPACE_EXPLORER_VIEWS = ['files', 'git', 'tasks'] as const;
export type WorkspaceExplorerView = (typeof WORKSPACE_EXPLORER_VIEWS)[number];

/**
 * The tools the explorer view may call through the host bridge. Inspection only: no execution,
 * write, delete, Git transfer, lifecycle change, or gateway proxying is reachable from the view.
 * The server still authorizes each call against the session principal, exactly like a direct call.
 * `workspace_status` backs the view's "Refresh status" action.
 */
export const WORKSPACE_EXPLORER_ALLOWED_TOOLS = [
  'workspace_status',
  'files_list',
  'files_read',
  'git_status',
  'git_diff',
  'tasks_list',
  'tasks_status',
  'tasks_graph'
] as const satisfies readonly RunnerOperation[];

/** Bounds the view applies to what it requests and keeps in memory. */
export const WORKSPACE_EXPLORER_LIMITS = {
  /** Directory entries requested per files_list page. */
  listPageSize: 200,
  /** Directory entries kept for one directory before the view stops offering more. */
  maxListEntries: 2_000,
  /** Changed paths from git_status the view lists; the rest are counted. */
  maxStatusEntries: 2_000,
  /** Repositories of a multi-repository workspace the view offers in its selector. */
  maxRepositories: MAX_WORKSPACE_REPOSITORIES_LIMIT,
  /** Bytes requested per files_read page. */
  previewPageBytes: 65_536,
  /** Characters of one file the view keeps in its preview. */
  maxPreviewChars: 262_144,
  /** Bytes requested per git_diff page. */
  diffPageBytes: 65_536,
  /** Characters of diff the view keeps across pages. */
  maxDiffChars: 524_288,
  /** Diff lines the view renders; the rest stays summarized. */
  maxDiffLines: 4_000,
  /** Tasks requested per tasks_list page. */
  taskPageSize: 100,
  /** Characters of one task's output the view keeps. */
  maxTaskOutputChars: 262_144,
  /** Longest server message the view shows, in characters. */
  maxMessageChars: 500
} as const;

export const WorkspaceShowUiInputSchema = z.object({
  workspaceId: WorkspaceIdSchema.optional().describe('Workspace to show; defaults to the endpoint\'s bound workspace on a workspace-bound endpoint, otherwise the active workspace.'),
  repositoryId: RepositorySelectorSchema.optional().describe('Repository the Files and Git tabs open on in a multi-repository workspace, by repo_ id or alias; defaults to the primary repository. The runner validates it on each read.'),
  view: z.enum(WORKSPACE_EXPLORER_VIEWS).default('files').describe('Initial tab: files, git, or tasks.')
}).strict();

export type AppToolName = 'workspace_show_ui';

/** A tool that renders an MCP App; `resourceUri` is advertised as `_meta.ui.resourceUri`. */
export type AppToolSpec = Omit<ToolSpec, 'name'> & { name: AppToolName; resourceUri: string };

export const APP_TOOL_SPECS: AppToolSpec[] = [
  {
    name: 'workspace_show_ui',
    title: 'Show workspace explorer',
    description: 'Open a read-only inline explorer for one workspace: file tree with bounded previews, Git status and paged diffs, and managed task states with their dependency graph. '
      + 'Hosts that support MCP Apps render it inline; the view reads only through files_list, files_read, git_status, git_diff, tasks_list, tasks_status, tasks_graph, and workspace_status, each authorized like a direct call. '
      + 'In a multi-repository workspace the Files and Git tabs read one repository at a time (repositoryId, default the primary one) and the view offers the others. '
      + 'Other clients get the workspace summary as text and structured content. It never runs commands or changes the workspace.',
    inputSchema: WorkspaceShowUiInputSchema,
    readOnly: true,
    destructive: false,
    idempotent: true,
    openWorld: false,
    resourceUri: WORKSPACE_EXPLORER_RESOURCE_URI
  }
];
