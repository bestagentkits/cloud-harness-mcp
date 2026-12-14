import type { AuthInfo, McpServer, RegisteredTool, Tool } from '@modelcontextprotocol/server';
import {
  DEFAULT_MCP_TOOL_PROFILE,
  McpToolProfileSchema,
  TOOLS_DISCOVER_SUMMARY_MAX_CHARS,
  toolDomain,
  type McpToolProfile,
  type ToolResult,
  type ToolsDiscoverInput,
  type ToolsDiscoverResult
} from '@cloud-harness/contracts';

/**
 * The profile travels with the request's server-side authentication context, like the workspace
 * binding: the API sets it from the validated query after authentication, and clients cannot reach
 * `authInfo`. It only selects what `tools/list` presents.
 */
const TOOL_PROFILE_KEY = 'cloudHarnessToolProfile';

export function bindToolProfile(authInfo: AuthInfo, profile: McpToolProfile): AuthInfo {
  return { ...authInfo, extra: { ...authInfo.extra, [TOOL_PROFILE_KEY]: profile } };
}

export function toolProfileFrom(authInfo: AuthInfo | undefined): McpToolProfile {
  const parsed = McpToolProfileSchema.safeParse(authInfo?.extra?.[TOOL_PROFILE_KEY]);
  return parsed.success ? parsed.data : DEFAULT_MCP_TOOL_PROFILE;
}

/**
 * Reads `profile` from a parsed query string. Absent means the default (`full`); a repeated,
 * empty, or unknown value is refused rather than silently widened or narrowed.
 */
export function parseToolProfileQuery(query: unknown): { ok: true; profile: McpToolProfile } | { ok: false } {
  const raw = typeof query === 'object' && query !== null ? (query as Record<string, unknown>).profile : undefined;
  if (raw === undefined) return { ok: true, profile: DEFAULT_MCP_TOOL_PROFILE };
  const parsed = McpToolProfileSchema.safeParse(raw);
  return parsed.success ? { ok: true, profile: parsed.data } : { ok: false };
}

export const INVALID_TOOL_PROFILE_BODY = {
  error: 'invalid_profile',
  error_description: 'Unknown MCP tool profile. Use profile=core for the curated tool set, or profile=full (the default) for every tool.'
} as const;

/** A tool this server registered, and whether the session may call it. */
export type ToolCatalogEntry = {
  name: string;
  title: string;
  description: string;
  available: boolean;
};

const JSON_SCHEMA_TARGET = 'draft-2020-12';

type JsonSchemaSource = { '~standard': { jsonSchema: { input(options: { target: string }): Record<string, unknown> } } };

function inputJsonSchema(tool: RegisteredTool): Tool['inputSchema'] {
  if (!tool.inputSchema) return { type: 'object', properties: {} };
  const schema = (tool.inputSchema as unknown as JsonSchemaSource)['~standard'].jsonSchema.input({ target: JSON_SCHEMA_TARGET });
  return { type: 'object', ...schema };
}

/**
 * Lists only `visible` tools while leaving every registered tool callable: the SDK's `tools/call`
 * handler and each tool's own authorization are untouched. Definitions are built from the same
 * registered tool records the SDK lists, so a listed tool reads exactly as it does in `full`.
 */
export function presentToolSubset(server: McpServer, registered: ReadonlyMap<string, RegisteredTool>, visible: readonly string[]): void {
  server.server.setRequestHandler('tools/list', () => ({
    tools: visible.flatMap((name) => {
      const tool = registered.get(name);
      if (!tool || !tool.enabled) return [];
      return [{
        name,
        title: tool.title,
        description: tool.description,
        inputSchema: inputJsonSchema(tool),
        annotations: tool.annotations,
        icons: tool.icons,
        execution: tool.execution,
        _meta: tool._meta,
        ...(tool.outputSchemaJson ? { outputSchema: tool.outputSchemaJson as Tool['outputSchema'] } : {})
      } satisfies Tool];
    })
  }));
}

function oneLine(description: string): string {
  const firstSentence = /^(.+?[.!?])(?:\s|$)/u.exec(description)?.[1] ?? description;
  const collapsed = firstSentence.replace(/\s+/gu, ' ').trim();
  return collapsed.length <= TOOLS_DISCOVER_SUMMARY_MAX_CHARS ? collapsed : `${collapsed.slice(0, TOOLS_DISCOVER_SUMMARY_MAX_CHARS - 1)}…`;
}

/**
 * Pages through the tools a session does not list up front. Only available entries are read, so a
 * tool the session cannot call never appears, and the result is bounded by `limit`.
 */
export function discoverTools(
  catalog: readonly ToolCatalogEntry[],
  listed: ReadonlySet<string>,
  profile: McpToolProfile,
  input: ToolsDiscoverInput
): ToolResult {
  const hidden = catalog.filter((entry) => entry.available && !listed.has(entry.name));
  const words = input.query?.toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
  const matches = hidden.filter((entry) => {
    if (input.domain !== undefined && toolDomain(entry.name) !== input.domain) return false;
    const haystack = `${entry.name} ${entry.title} ${entry.description}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
  const offset = input.cursor === undefined ? 0 : Number(input.cursor);
  const page = matches.slice(offset, offset + input.limit);
  const next = offset + page.length;
  const data: ToolsDiscoverResult = {
    profile,
    domains: [...new Set(hidden.map((entry) => toolDomain(entry.name)))].sort(),
    total: matches.length,
    tools: page.map((entry) => ({ name: entry.name, title: entry.title, domain: toolDomain(entry.name), summary: oneLine(entry.description) }))
  };
  const more = next < matches.length;
  return {
    ok: true,
    message: matches.length === 0
      ? 'No unlisted tools match; widen the query or drop the domain filter'
      : `${page.length} of ${matches.length} unlisted tools; call any of them by name`,
    data,
    truncated: more,
    ...(more ? { cursor: String(next) } : {})
  };
}
