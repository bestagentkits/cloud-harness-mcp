import { describe, expect, it } from 'vitest';
import { HarnessError, type RunnerResponse } from '@cloud-harness/contracts';
import { OAuthFlowDataSchema, OAuthGrantSaveDataSchema, parseGatewayCatalog, parseGatewayCredentials, parseRunnerData } from '../src/mcp-gateway/runner-views.js';

const ok = (data: unknown): RunnerResponse => ({ ok: true, message: 'ok', data, truncated: false });
const SECRET = 'header-secret-value-that-must-never-leak';

const server = {
  id: `mcps_${'a'.repeat(24)}`, principalId: 'owner', name: 'github', description: null, transport: 'streamable-http',
  endpoint: 'https://upstream.test/mcp', headers: [], oauth: null, enabled: true, status: 'unknown', toolCount: 1,
  lastConnectedAt: null, lastError: null, lastCheckedAt: null, permissionDefault: 'allow', generation: 1, createdAt: 1, updatedAt: 1
};
const tool = {
  id: `mcpt_${'b'.repeat(24)}`, principalId: 'owner', serverId: server.id, serverName: 'github', qualifiedName: 'github.issue_create',
  upstreamName: 'issue_create', description: 'Create an issue', inputSchema: { type: 'object' }, annotations: null,
  availability: 'available', permission: 'allow', discoveredAt: 1
};

function thrown(run: () => unknown): HarnessError {
  try {
    run();
  } catch (error) {
    if (error instanceof HarnessError) return error;
    throw error;
  }
  throw new Error('expected a HarnessError');
}

describe('gateway runner payloads', () => {
  it('parses a catalog that matches the contract', () => {
    expect(parseGatewayCatalog(ok({ servers: [server], tools: [tool] }))).toEqual({ servers: [server], tools: [tool] });
  });

  it('refuses a catalog from a runner on another contract version as a non-retryable internal error', () => {
    const error = thrown(() => parseGatewayCatalog(ok({ servers: [{ ...server, permissionDefault: 'ask' }], tools: [] })));
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/does not match the API contract at "servers\.0\.permissionDefault"/);
  });

  it('refuses a catalog without its lists instead of reading it as empty', () => {
    expect(thrown(() => parseGatewayCatalog(ok({}))).code).toBe('INTERNAL_ERROR');
  });

  it('parses resolved credentials and yields none for a refused call', () => {
    const credentials = { allowed: true, transport: 'streamable-http', endpoint: 'https://upstream.test/mcp', headers: { authorization: SECRET } };
    expect(parseGatewayCredentials(ok(credentials))).toEqual(credentials);
    expect(parseGatewayCredentials({ ok: false, message: 'denied', error: { code: 'FORBIDDEN', message: 'denied', retryable: false }, truncated: false })).toBeUndefined();
  });

  it('never echoes credential values when a credentials payload breaks the contract', () => {
    const error = thrown(() => parseGatewayCredentials(ok({ allowed: true, headers: { authorization: SECRET }, unexpected: SECRET })));
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify({ message: error.message, error })).not.toContain(SECRET);
  });

  it('accepts an OAuth client secret as long as a global secret may be', () => {
    const credentials = { allowed: true, oauth: { scopes: null, clientId: 'client', clientSecret: 'x'.repeat(65_536) } };
    expect(parseGatewayCredentials(ok(credentials))?.oauth?.clientSecret).toHaveLength(65_536);
  });

  it('types malformed OAuth flow and grant payloads instead of reading them by cast', () => {
    expect(thrown(() => parseRunnerData(ok({ serverId: 'mcps_x' }), OAuthFlowDataSchema, 'an MCP OAuth flow')).message).toMatch(/OAuth flow .* at "blob"/);
    expect(thrown(() => parseRunnerData(ok({}), OAuthGrantSaveDataSchema, 'a saved MCP OAuth grant')).code).toBe('INTERNAL_ERROR');
    expect(parseRunnerData(ok({ generation: 3 }), OAuthGrantSaveDataSchema, 'a saved MCP OAuth grant')).toEqual({ generation: 3 });
  });
});
