import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type AuthInfo, type McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTEXT_RESOURCE_LIMITS,
  MCP_PROMPT_SPECS,
  contextResourceUri,
  type RunnerPrincipalSelector,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { createCloudHarnessServer, createCloudHarnessServerFactory } from '../src/mcp-server.js';
import { summarizeGitStatus } from '../src/mcp-context-resources.js';
import type { OperationBackend } from '../src/operation-backend.js';
import type { RunnerClient } from '../src/runner-client.js';

const owner: RunnerPrincipalSelector = { kind: 'external', issuer: 'https://team.cloudflareaccess.com', subject: 'owner-subject' };
const OWNED = `ws_${'a'.repeat(24)}`;
const FOREIGN = `ws_${'f'.repeat(24)}`;
const FOREIGN_OWNER = 'other-owner-7d1e';

type Call = { operation: string; input: Record<string, unknown>; principal: RunnerPrincipalSelector };

function ok(data: unknown): RunnerResponse {
  return { ok: true, message: 'ok', data, truncated: false } as RunnerResponse;
}

function refuse(code: string, message: string): RunnerResponse {
  return { ok: false, message, error: { code, message, retryable: false }, truncated: false } as RunnerResponse;
}

/** A runner stub that owns only OWNED for `owner`; everything else answers as the runner does for a foreign workspace. */
function runnerStub(calls: Call[], overrides: Partial<Record<string, (input: Record<string, unknown>) => RunnerResponse>> = {}): RunnerClient {
  return {
    async call(operation: string, input: Record<string, unknown>, principal: RunnerPrincipalSelector) {
      calls.push({ operation, input, principal });
      const override = overrides[operation];
      if (override) return override(input);
      if (input.workspaceId !== OWNED || principal.subject !== owner.subject) return refuse('NOT_FOUND', `workspace ${String(input.workspaceId)} of ${FOREIGN_OWNER} not found`);
      switch (operation) {
        case 'workspace_status':
          return ok({ workspaceId: OWNED, status: 'ACTIVE', ref: 'main', repositoryUrl: 'https://github.com/acme/app', networkProfile: 'dependency-access', ownerId: FOREIGN_OWNER, capabilities: { secret: 'x' } });
        case 'git_status':
          return ok({ output: '## main...origin/main [ahead 1]\nM  src/a.ts\n M src/b.ts\nUU src/c.ts\n?? new.ts\n', exitCode: 0 });
        case 'git_diff':
          return input.staged ? ok({ totalBytes: 12 }) : refuse('LIMIT_EXCEEDED', 'diff too large');
        case 'agent_list':
          return ok({ agents: [{ agentId: 'agt_1', status: 'RUNNING', profileId: 'mp_1', usage: { costMicros: 5 }, budget: { maxCostMicros: 10 }, terminalReason: 'internal text' }], nextCursor: '1' });
        default:
          return ok({});
      }
    },
    async callInternal() { return ok({ skills: [] }); }
  } as unknown as RunnerClient;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'prompts-resources-test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => { await client.close(); await server.close(); });
  return client;
}

async function session(calls: Call[] = [], principal: RunnerPrincipalSelector | null = owner): Promise<Client> {
  const authInfo: AuthInfo = { token: 'opaque', clientId: 'client', scopes: [], extra: principal ? { principal } : {} };
  return await connect(createCloudHarnessServerFactory(runnerStub(calls))({ era: 'modern', authInfo } as never));
}

function json(result: { contents: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.contents[0]!.text!) as Record<string, unknown>;
}

describe('MCP prompts', () => {
  it('lists every workflow prompt with its argument schema', async () => {
    const { prompts } = await (await session()).listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(MCP_PROMPT_SPECS.map((spec) => spec.name));
    const fix = prompts.find((prompt) => prompt.name === 'fix-issue')!;
    expect(fix.arguments?.map((argument) => [argument.name, argument.required ?? false])).toEqual([['repositoryUrl', true], ['issue', true], ['ref', false]]);
  });

  it('renders a prompt from validated arguments without calling the runner', async () => {
    const calls: Call[] = [];
    const client = await session(calls);
    const fix = await client.getPrompt({ name: 'fix-issue', arguments: { repositoryUrl: 'https://github.com/acme/app', issue: '#42' } });
    const text = (fix.messages[0]!.content as { text: string }).text;
    expect(text).toContain('Fix issue #42 in https://github.com/acme/app.');
    expect(text).toContain('issueNumber 42');
    const multi = await client.getPrompt({ name: 'multi-repo-change', arguments: { repositories: 'https://github.com/acme/a, https://github.com/acme/b', change: 'Rename the API field' } });
    expect((multi.messages[0]!.content as { text: string }).text).toContain('- https://github.com/acme/b');
    const review = await client.getPrompt({ name: 'review-pr', arguments: { repositoryUrl: 'https://github.com/acme/app', pullRequest: '7' } });
    expect((review.messages[0]!.content as { text: string }).text).toContain('Do not push commits.');
    const ship = await client.getPrompt({ name: 'ship-feature', arguments: { repositoryUrl: 'https://github.com/acme/app', feature: 'Add CSV export' } });
    expect((ship.messages[0]!.content as { text: string }).text).toContain('Add CSV export');
    expect(calls).toEqual([]);
  });

  it('rejects malformed prompt arguments', async () => {
    const client = await session();
    const bad: Array<[string, Record<string, string>]> = [
      ['fix-issue', { repositoryUrl: 'https://user:token@github.com/acme/app', issue: '1' }],
      ['fix-issue', { repositoryUrl: 'http://github.com/acme/app', issue: '1' }],
      ['fix-issue', { repositoryUrl: 'https://github.com/acme/app', issue: 'one' }],
      ['fix-issue', { repositoryUrl: 'https://github.com/acme/app' }],
      ['review-pr', { repositoryUrl: 'https://github.com/acme/app', pullRequest: '1', extra: 'x' }],
      ['multi-repo-change', { repositories: 'https://github.com/acme/a', change: 'x' }],
      ['ship-feature', { repositoryUrl: 'https://github.com/acme/app', feature: 'x'.repeat(2001) }]
    ];
    for (const [name, args] of bad) await expect(client.getPrompt({ name, arguments: args }), `${name} ${JSON.stringify(args)}`).rejects.toThrow();
  });
});

describe('MCP context resources', () => {
  it('lists the three workspace templates next to no concrete context resource', async () => {
    const client = await session();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((template) => template.uriTemplate)).toEqual([
      'cloudharness://workspaces/{workspaceId}/summary',
      'cloudharness://workspaces/{workspaceId}/git-status',
      'cloudharness://workspaces/{workspaceId}/agents'
    ]);
    const { resources } = await client.listResources();
    expect(resources.every((resource) => resource.uri.startsWith('ui://'))).toBe(true);
  });

  it('reads a workspace summary as an allowlisted projection through the session principal', async () => {
    const calls: Call[] = [];
    const body = json(await (await session(calls)).readResource({ uri: contextResourceUri(OWNED, 'summary') }));
    expect(body).toEqual({
      workspace: { workspaceId: OWNED, status: 'ACTIVE', ref: 'main', repositoryUrl: 'https://github.com/acme/app', networkProfile: 'dependency-access' },
      repositories: []
    });
    expect(calls.map((call) => [call.operation, call.principal])).toEqual([['workspace_status', owner]]);
  });

  it('summarizes Git status and diff sizes', async () => {
    const body = json(await (await session()).readResource({ uri: contextResourceUri(OWNED, 'git-status') }));
    expect(body).toMatchObject({
      workspaceId: OWNED,
      branch: 'main...origin/main [ahead 1]',
      clean: false,
      counts: { staged: 1, unstaged: 1, untracked: 1, conflicted: 1 },
      omittedPaths: 0,
      diff: { unstaged: { bytes: null, tooLarge: true }, staged: { bytes: 12 } }
    });
  });

  it('reports agent state without budgets, usage, or free-form reasons', async () => {
    const body = json(await (await session()).readResource({ uri: contextResourceUri(OWNED, 'agents') }));
    expect(body).toEqual({ workspaceId: OWNED, agents: [{ agentId: 'agt_1', status: 'RUNNING', profileId: 'mp_1' }], more: true });
  });

  it('refuses another principal\'s workspace as not found, without echoing the runner text', async () => {
    const calls: Call[] = [];
    const client = await session(calls);
    for (const kind of ['summary', 'git-status', 'agents'] as const) {
      const error = await client.readResource({ uri: contextResourceUri(FOREIGN, kind) }).then(() => undefined, (caught: unknown) => caught as Error);
      expect(error, kind).toBeInstanceOf(Error);
      expect(error!.message).toContain('Resource not found');
      expect(error!.message).not.toContain(FOREIGN_OWNER);
    }
    // Ownership is checked first, so no Git or agent read ran for the foreign workspace.
    expect(calls.map((call) => call.operation)).toEqual(['workspace_status', 'workspace_status', 'workspace_status']);
  });

  it('refuses every read without an authenticated principal and never reaches the runner', async () => {
    const calls: Call[] = [];
    const client = await session(calls, null);
    await expect(client.readResource({ uri: contextResourceUri(OWNED, 'summary') })).rejects.toThrow('Resource not found');
    expect(calls).toEqual([]);
  });

  it('rejects malformed context URIs before any runner call', async () => {
    const calls: Call[] = [];
    const client = await session(calls);
    for (const uri of [
      `cloudharness://workspaces/${OWNED}/secrets`,
      `cloudharness://workspaces/${OWNED}/summary?x=1`,
      'cloudharness://workspaces/../summary',
      `cloudharness://workspaces/${OWNED}/summary/../../agents`
    ]) await expect(client.readResource({ uri }), uri).rejects.toThrow('Invalid resource URI');
    expect(calls).toEqual([]);
  });

  it('serves context resources and prompts on an MCP Apps server without the Skills extension, and neither without resources', async () => {
    const calls: Call[] = [];
    const stub = runnerStub(calls);
    const backend: OperationBackend = { apps: true, call: async (operation, input, signal) => await stub.call(operation, input, owner, signal) };
    const client = await connect(createCloudHarnessServer(backend));
    expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(3);
    expect(json(await client.readResource({ uri: contextResourceUri(OWNED, 'summary') }))).toHaveProperty('workspace.status', 'ACTIVE');
    await expect(client.readResource({ uri: contextResourceUri(FOREIGN, 'summary') })).rejects.toThrow('Resource not found');
    const bare = await connect(createCloudHarnessServer({ call: backend.call }));
    expect(bare.getServerCapabilities()?.resources).toBeUndefined();
    expect(bare.getServerCapabilities()?.prompts).toBeUndefined();
    expect((await client.listPrompts()).prompts).toHaveLength(MCP_PROMPT_SPECS.length);
  });
});

describe('Git status summary', () => {
  it('bounds the path list and the length of each path', () => {
    const many = Array.from({ length: CONTEXT_RESOURCE_LIMITS.maxChangedPaths + 5 }, (_, index) => `?? f${index}.ts`).join('\n');
    const summary = summarizeGitStatus(`## main\n${many}\n M ${'x'.repeat(2000)}\n`);
    expect((summary.changedPaths as unknown[]).length).toBe(CONTEXT_RESOURCE_LIMITS.maxChangedPaths);
    expect(summary.omittedPaths).toBe(6);
    expect(summarizeGitStatus(` M ${'x'.repeat(2000)}`).changedPaths).toEqual([{ status: ' M', path: `${'x'.repeat(CONTEXT_RESOURCE_LIMITS.maxPathChars - 1)}…` }]);
    expect(summarizeGitStatus('## main\n')).toMatchObject({ clean: true, branch: 'main' });
  });
});
