import { z } from 'zod';
import type { RunnerOperation } from './runner-api.js';

/**
 * How much of the tool surface `tools/list` presents. `full` (also the default when no profile is
 * given) lists every tool exactly as before; `core` lists a curated set plus `tools_discover`.
 * A profile only changes what is listed: every registered tool stays callable by name, and
 * authorization runs at `tools/call` for every tool whatever the profile.
 */
export const McpToolProfileSchema = z.enum(['core', 'full']);
export type McpToolProfile = z.infer<typeof McpToolProfileSchema>;
export const DEFAULT_MCP_TOOL_PROFILE: McpToolProfile = 'full';

export const TOOLS_DISCOVER_TOOL_NAME = 'tools_discover';

/** The high-leverage tools a `core` session lists, in this order, before `tools_discover`. */
export const CORE_PROFILE_RUNNER_TOOLS = [
  'workspace_open',
  'workspace_context',
  'files_read',
  'grep_search',
  'files_apply_patch',
  'files_write_batch',
  'bash',
  'workspace_finalize',
  'operation_wait',
  'agent_spawn',
  'agent_status',
  'agent_result',
  'agent_message'
] as const satisfies readonly RunnerOperation[];

export const CORE_PROFILE_TOOL_NAMES: readonly string[] = [...CORE_PROFILE_RUNNER_TOOLS, TOOLS_DISCOVER_TOOL_NAME];

export const TOOLS_DISCOVER_MAX_LIMIT = 50;
export const TOOLS_DISCOVER_SUMMARY_MAX_CHARS = 200;

export const ToolsDiscoverInputSchema = z.object({
  query: z.string().trim().min(1).max(200).optional()
    .describe('Words describing what you need; every word must appear in the tool name, title, or description.'),
  domain: z.string().regex(/^[a-z]{1,32}$/u).optional()
    .describe('Only tools of this domain, the part of the tool name before the first underscore (for example git, github, memories).'),
  limit: z.number().int().min(1).max(TOOLS_DISCOVER_MAX_LIMIT).default(25),
  cursor: z.string().regex(/^\d{1,4}$/u).optional().describe('Continuation cursor from a previous tools_discover result.')
}).strict();
export type ToolsDiscoverInput = z.infer<typeof ToolsDiscoverInputSchema>;

export const ToolsDiscoverEntrySchema = z.object({
  name: z.string(),
  title: z.string(),
  domain: z.string(),
  summary: z.string().max(TOOLS_DISCOVER_SUMMARY_MAX_CHARS)
});
export const ToolsDiscoverResultSchema = z.object({
  profile: McpToolProfileSchema,
  domains: z.array(z.string()),
  total: z.number().int().min(0),
  tools: z.array(ToolsDiscoverEntrySchema).max(TOOLS_DISCOVER_MAX_LIMIT)
});
export type ToolsDiscoverResult = z.infer<typeof ToolsDiscoverResultSchema>;

export const TOOLS_DISCOVER_SPEC = {
  name: TOOLS_DISCOVER_TOOL_NAME,
  title: 'Discover tools',
  description: 'List the tools this session does not list up front: name, title, domain, and a one-line summary, filtered by '
    + 'words or domain and paged with a cursor. Call a listed tool by name; it is authorized like any other call. Automation '
    + 'tools that the session\'s scopes or the automation switch rule out are not listed; other tools may still answer '
    + 'FEATURE_DISABLED or be refused when called.',
  inputSchema: ToolsDiscoverInputSchema,
  readOnly: true,
  destructive: false,
  idempotent: true,
  openWorld: false
} as const;

/** The domain of a tool: its name up to the first underscore. */
export function toolDomain(name: string): string {
  const index = name.indexOf('_');
  return index === -1 ? name : name.slice(0, index);
}
