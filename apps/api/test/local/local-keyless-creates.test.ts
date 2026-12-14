import { mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalWorkspaceBackend } from '../../src/local/local-workspace-backend.js';
import { createCloudHarnessServer } from '../../src/mcp-server.js';
import type { CliOptions } from '../../src/cli-options.js';

type ToolData = Record<string, unknown>;

describe('local mode MCP server', () => {
  let root: string;
  let backend: LocalWorkspaceBackend;
  let client: Client;

  beforeEach(async () => {
    root = join(tmpdir(), `ch-local-keyless-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(root, { recursive: true });
    const canonical = await realpath(root);
    const options: CliOptions = { transport: 'stdio', workspace: canonical, gitNetwork: false, gitPush: false, env: [], help: false, version: false };
    backend = new LocalWorkspaceBackend(canonical, options);
    const server = createCloudHarnessServer(backend);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'local-keyless-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    await client.close();
    await backend.close();
    await rm(root, { recursive: true, force: true });
  });

  async function call(name: string, args: Record<string, unknown>): Promise<ToolData> {
    const result = await client.callTool({ name, arguments: { workspaceId: backend.workspaceId, ...args } });
    const content = result.structuredContent as { ok: boolean; data?: ToolData; error?: unknown };
    expect(content.ok, `${name}: ${JSON.stringify(content.error)}`).toBe(true);
    return content.data ?? {};
  }

  async function finished(taskId: unknown): Promise<ToolData> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const data = await call('tasks_status', { taskId });
      if (data.status !== 'running' && data.status !== 'queued') return data;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('task did not finish');
  }

  it('advertises no workflow prompts, since each starts with workspace_open, which local mode refuses', () => {
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
  });

  it('runs each keyless tasks_run as its own task', async () => {
    const first = await call('tasks_run', { command: 'echo first-keyless' });
    const second = await call('tasks_run', { command: 'echo second-keyless' });
    expect(second.taskId).not.toBe(first.taskId);
    expect(String((await finished(first.taskId)).output)).toContain('first-keyless');
    expect(String((await finished(second.taskId)).output)).toContain('second-keyless');
  });

  it('opens a new shell and a new session for each keyless call', async () => {
    const shells = [await call('shell_open', {}), await call('shell_open', {})];
    expect(shells[1]!.shellId).not.toBe(shells[0]!.shellId);
    const sessions = [await call('sessions_open', { name: 'one' }), await call('sessions_open', { name: 'two' })];
    expect(sessions[1]!.sessionId).not.toBe(sessions[0]!.sessionId);
    for (const shell of shells) await call('shell_close', { shellId: shell.shellId });
    for (const session of sessions) await call('sessions_close', { sessionId: session.sessionId });
  });

  it('still replays a call that repeats its own key', async () => {
    const first = await call('tasks_run', { command: 'echo keyed', idempotencyKey: 'local-replay-1' });
    const replay = await call('tasks_run', { command: 'echo keyed', idempotencyKey: 'local-replay-1' });
    expect(replay.taskId).toBe(first.taskId);
    await finished(first.taskId);
  });
});
