import {
  HarnessError,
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

function contractViolation(what: string): HarnessError {
  return new HarnessError('INTERNAL_ERROR', `runner returned ${what} that does not match the API contract (API and runner versions differ)`, 502, false);
}

/** The catalog of a successful `mcp_gateway_catalog` response. */
export function parseGatewayCatalog(response: RunnerResponse): GatewayCatalogView {
  const parsed = CatalogSchema.safeParse(response.data);
  if (!parsed.success) throw contractViolation('an MCP gateway catalog');
  return parsed.data;
}

/**
 * The credentials of an `mcp_server_get_credentials` response. A refused call carries no
 * credentials and yields `undefined`; a successful one must match the contract.
 */
export function parseGatewayCredentials(response: RunnerResponse): McpGatewayResolvedCredentials | undefined {
  if (!response.ok || response.data === undefined || response.data === null) return undefined;
  const parsed = McpGatewayResolvedCredentialsSchema.safeParse(response.data);
  if (!parsed.success) throw contractViolation('MCP server credentials');
  return parsed.data;
}
