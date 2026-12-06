import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type AuthInfo, type McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_TOOL_SPECS,
  AUTOMATION_TOOL_SPECS,
  CORE_PROFILE_TOOL_NAMES,
  TOOL_SPECS,
  ToolResultSchema,
  ToolsDiscoverResultSchema,
  type McpToolProfile,
  type RunnerPrincipalSelector
} from '@cloud-harness/contracts';
import { createCloudHarnessServerFactory } from '../src/mcp-server.js';
import { bindToolProfile, parseToolProfileQuery, toolProfileFrom } from '../src/mcp-tool-profiles.js';
import type { RunnerClient } from '../src/runner-client.js';

const owner: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'owner-subject' };
const ALL_SCOPES = ['workspace:read', 'workspace:write', 'workspace:execute'];
const WORKSPACE_ID = `ws_${'a'.repeat(24)}`;

function authInfo(scopes: string[] = ALL_SCOPES, principal: RunnerPrincipalSelector | null = owner): AuthInfo {
  return { token: 'opaque', clientId: 'client', scopes, extra: principal ? { principal } : {} };
}

function recordingRunner(calls: string[] = []): RunnerClient {
  return {
    async call(operation: string) { calls.push(operation); return { ok: true, message: `ran ${operation}`, data: {}, truncated: false }; },
    async callInternal() { return { ok: true, message: 'ok', data: {}, truncated: false }; },
    async callAutomations() { return { ok: true, data: { rules: [] } }; }
  } as unknown as RunnerClient;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'profile-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => { await client.close(); await server.close(); });
  return client;
}

async function session(options: { profile?: McpToolProfile; auth?: AuthInfo; automationsEnabled?: boolean; calls?: string[] } = {}): Promise<Client> {
  const base = options.auth ?? authInfo();
  const auth = options.profile ? bindToolProfile(base, options.profile) : base;
  const factory = createCloudHarnessServerFactory(recordingRunner(options.calls), undefined, { enabled: options.automationsEnabled ?? true });
  return await connect(factory({ era: 'modern', authInfo: auth } as never));
}

function payload(tools: unknown): string {
  return JSON.stringify({ tools });
}

describe('tool profiles: tools/list presentation', () => {
  it('lists the full surface without a profile, and profile=full is byte-identical to it', async () => {
    const unprofiled = await (await session()).listTools();
    const full = await (await session({ profile: 'full' })).listTools();
    expect(payload(full.tools)).toBe(payload(unprofiled.tools));
    expect(unprofiled.tools.map((tool) => tool.name)).toEqual([...TOOL_SPECS, ...AUTOMATION_TOOL_SPECS, ...APP_TOOL_SPECS].map((spec) => spec.name));
    expect(unprofiled.tools.some((tool) => tool.name === 'tools_discover')).toBe(false);
  });

  it('pins the full tools/list payload so a profile change cannot alter it unnoticed', async () => {
    // Regenerate deliberately only when a tool's listed definition changes on purpose:
    // print createHash('sha256').update(payload(tools)).digest('hex') from this test.
    const unprofiled = await (await session()).listTools();
    expect(createHash('sha256').update(payload(unprofiled.tools)).digest('hex')).toBe(FULL_TOOLS_LIST_SHA256);
  });

  it('lists only the curated core set, each definition exactly as full lists it', async () => {
    const full = await (await session()).listTools();
    const core = await (await session({ profile: 'core' })).listTools();
    expect(core.tools.map((tool) => tool.name)).toEqual([...CORE_PROFILE_TOOL_NAMES]);
    const byName = new Map(full.tools.map((tool) => [tool.name, tool]));
    for (const tool of core.tools) {
      if (tool.name === 'tools_discover') {
        expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
        continue;
      }
      expect(JSON.parse(JSON.stringify(tool)), tool.name).toEqual(JSON.parse(JSON.stringify(byName.get(tool.name))));
    }
  });

  it('makes the core tools/list payload at least 60% smaller than full', async () => {
    const fullBytes = Buffer.byteLength(payload((await (await session()).listTools()).tools));
    const coreBytes = Buffer.byteLength(payload((await (await session({ profile: 'core' })).listTools()).tools));
    const reduction = 1 - coreBytes / fullBytes;
    console.info(`tools/list payload: full ${fullBytes} bytes, core ${coreBytes} bytes, ${(reduction * 100).toFixed(1)}% smaller`);
    expect(reduction).toBeGreaterThanOrEqual(0.6);
  });

  it('points core sessions at tools_discover in the server instructions', async () => {
    expect((await session({ profile: 'core' })).getInstructions()).toContain('tools_discover');
    expect((await session()).getInstructions()).not.toContain('tools_discover');
  });
});

describe('tool profiles: calls and authorization', () => {
  it('keeps unlisted tools callable by name through the same runner path', async () => {
    const calls: string[] = [];
    const client = await session({ profile: 'core', calls });
    const result = await client.callTool({ name: 'git_status', arguments: { workspaceId: WORKSPACE_ID } });
    expect(result.isError).toBe(false);
    expect(calls).toEqual(['git_status']);
  });

  it('still refuses an unlisted tool the session is not granted', async () => {
    const client = await session({ profile: 'core', auth: authInfo([]) });
    const result = await client.callTool({ name: 'automation_rules_list', arguments: {} });
    expect(ToolResultSchema.parse(result.structuredContent).error?.code).toBe('FORBIDDEN');
  });

  it('still refuses every call without an authenticated principal', async () => {
    const calls: string[] = [];
    const client = await session({ profile: 'core', auth: authInfo(ALL_SCOPES, null), calls });
    for (const name of ['git_status', 'files_read']) {
      const result = await client.callTool({ name, arguments: { workspaceId: WORKSPACE_ID, path: 'README.md' } });
      expect(ToolResultSchema.parse(result.structuredContent).error?.code, name).toBe('AUTHENTICATION_FAILED');
    }
    expect(calls).toEqual([]);
  });
});

describe('tools_discover', () => {
  async function discover(client: Client, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name: 'tools_discover', arguments: args });
    const parsed = ToolResultSchema.parse(result.structuredContent);
    return { result: parsed, data: ToolsDiscoverResultSchema.parse(parsed.data) };
  }

  it('lists only unlisted tools, bounded and paged', async () => {
    const client = await session({ profile: 'core' });
    const first = await discover(client, { limit: 10 });
    expect(first.data.tools).toHaveLength(10);
    expect(first.result.cursor).toBe('10');
    expect(first.data.total).toBeGreaterThan(80);
    const names = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await discover(client, { limit: 50, ...(cursor ? { cursor } : {}) });
      for (const tool of page.data.tools) {
        names.add(tool.name);
        expect(tool.summary.length).toBeLessThanOrEqual(200);
        expect(tool.summary).not.toContain('\n');
      }
      cursor = page.result.cursor;
    } while (cursor);
    for (const name of CORE_PROFILE_TOOL_NAMES) expect(names.has(name), name).toBe(false);
    expect(names.has('git_status')).toBe(true);
    expect(names.has('workspace_show_ui')).toBe(true);
  });

  it('filters by domain and by words', async () => {
    const client = await session({ profile: 'core' });
    const git = await discover(client, { domain: 'git', limit: 50 });
    expect(git.data.tools.length).toBeGreaterThan(3);
    expect(git.data.tools.every((tool) => tool.name.startsWith('git_'))).toBe(true);
    expect(git.data.domains).toContain('github');
    const memory = await discover(client, { query: 'memory note' });
    expect(memory.data.tools.some((tool) => tool.domain === 'memories')).toBe(true);
    const none = await discover(client, { query: 'zzzz-no-such-tool' });
    expect(none.data.tools).toEqual([]);
  });

  it('omits automation tools the session cannot call', async () => {
    const off = await session({ profile: 'core', automationsEnabled: false });
    expect((await discover(off, { domain: 'automation', limit: 50 })).data.tools).toEqual([]);
    const noScopes = await session({ profile: 'core', auth: authInfo([]) });
    expect((await discover(noScopes, { domain: 'automation', limit: 50 })).data.tools).toEqual([]);
    const readOnly = await session({ profile: 'core', auth: authInfo(['workspace:read']) });
    const listed = (await discover(readOnly, { domain: 'automation', limit: 50 })).data.tools.map((tool) => tool.name);
    const readable = AUTOMATION_TOOL_SPECS.filter((spec) => spec.requiredScope === 'workspace:read').map((spec) => spec.name);
    expect(listed.sort()).toEqual([...readable].sort());
  });

  it('rejects an unbounded limit', async () => {
    const client = await session({ profile: 'core' });
    const result = await client.callTool({ name: 'tools_discover', arguments: { limit: 500 } });
    expect(result.isError).toBe(true);
  });
});

describe('profile selection', () => {
  it('parses the query strictly', () => {
    expect(parseToolProfileQuery({})).toEqual({ ok: true, profile: 'full' });
    expect(parseToolProfileQuery({ profile: 'core' })).toEqual({ ok: true, profile: 'core' });
    expect(parseToolProfileQuery({ profile: 'full' })).toEqual({ ok: true, profile: 'full' });
    for (const profile of ['', 'CORE', 'admin', ['core', 'full'], { a: 1 }]) expect(parseToolProfileQuery({ profile })).toEqual({ ok: false });
  });

  it('defaults to full when the context carries no valid profile', () => {
    expect(toolProfileFrom(undefined)).toBe('full');
    expect(toolProfileFrom({ token: 't', clientId: 'c', scopes: [], extra: { cloudHarnessToolProfile: 'bogus' } })).toBe('full');
    expect(toolProfileFrom(bindToolProfile(authInfo(), 'core'))).toBe('core');
  });
});

const FULL_TOOLS_LIST_SHA256 = '3f128855fdc12fb83f8cb273a765b98f5f7e0a8cc17289df4148620760df63f7';
