import {
  HarnessError,
  McpGatewayOAuthStateSchema,
  McpGatewayResolvedCredentialsSchema,
  McpGatewayServerViewSchema,
  McpGatewayToolViewSchema,
  type McpGatewayResolvedCredentials,
  type McpGatewayServerView,
  type McpGatewayToolView,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { z } from 'zod';

/**
 * Runner payloads the gateway acts on, parsed with the contract schemas instead of trusted by
 * cast, so an API/runner version skew fails loudly at the boundary rather than later as a
 * confusing runtime error. The thrown message never includes the payload or the schema issues,
 * because a credentials payload carries secret header values.
 */
const CatalogSchema = z.object({
  servers: z.array(McpGatewayServerViewSchema),
  tools: z.array(McpGatewayToolViewSchema)
});

export type GatewayCatalogView = { servers: McpGatewayServerView[]; tools: McpGatewayToolView[] };

// Names the operation and the offending field path only: never a value, which may be a secret.
function contractViolation(what: string, issues?: z.core.$ZodIssue[]): HarnessError {
  const path = issues?.[0]?.path.map(String).join('.');
  const at = path ? ` at "${path.slice(0, 200)}"` : '';
  return new HarnessError('INTERNAL_ERROR', `runner returned ${what} that does not match the API contract${at} (API and runner versions differ)`, 502, false);
}

/** The data of a successful runner response, parsed with `schema`; a mismatch is a typed failure. */
export function parseRunnerData<T>(response: RunnerResponse, schema: z.ZodType<T>, what: string): T {
  const parsed = schema.safeParse(response.data);
  if (!parsed.success) throw contractViolation(what, parsed.error.issues);
  return parsed.data;
}

/** The catalog of a successful `mcp_gateway_catalog` response. */
export function parseGatewayCatalog(response: RunnerResponse): GatewayCatalogView {
  return parseRunnerData(response, CatalogSchema, 'an MCP gateway catalog');
}

/**
 * The credentials of an `mcp_server_get_credentials` response. A refused call carries no
 * credentials and yields `undefined`; a successful one must match the contract.
 */
export function parseGatewayCredentials(response: RunnerResponse): McpGatewayResolvedCredentials | undefined {
  if (!response.ok || response.data === undefined || response.data === null) return undefined;
  return parseRunnerData(response, McpGatewayResolvedCredentialsSchema, 'MCP server credentials');
}

/** `mcp_oauth_status`: the fields the API reads; the rest of the status passes through. */
export const OAuthStatusDataSchema = z.object({
  status: z.object({ enabled: z.boolean(), state: McpGatewayOAuthStateSchema }).passthrough()
});

/** `mcp_oauth_flow_consume`: the pending authorization the callback completes. */
export const OAuthFlowDataSchema = z.object({
  serverId: z.string().min(1).max(100),
  blob: z.string(),
  expectedIssuer: z.string(),
  scopes: z.string().nullable()
});

/** `mcp_oauth_disconnect`. */
export const OAuthDisconnectDataSchema = z.object({ disconnected: z.boolean() });

/** `mcp_oauth_grant_load`: the stored grant, or null when there is none. */
export const OAuthGrantLoadDataSchema = z.object({
  grant: z.object({ blob: z.string(), generation: z.number().int().positive() }).passthrough().nullable()
});

/** `mcp_oauth_grant_save`: the generation the saved grant now has. */
export const OAuthGrantSaveDataSchema = z.object({ generation: z.number().int().positive() });
