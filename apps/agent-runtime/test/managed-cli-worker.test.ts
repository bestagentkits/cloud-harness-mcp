import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeCodeEventTranslator, codexEventTranslator, usageFromCliTokens } from '../src/managed-cli/cli-events.js';
import {
  CLAUDE_CODE_ALLOWED_TOOL_PATTERN,
  CLAUDE_CODE_TOOL_LOCKDOWN_CHECKED_FOR,
  CODEX_DISABLED_FEATURES,
  CODEX_DISABLED_FEATURES_CHECKED_FOR,
  CODEX_FORBIDDEN_TOOL_PATTERN,
  MANAGED_CLI_DESCRIPTORS
} from '../src/managed-cli/descriptors.js';
import { startGatewayRelay } from '../src/managed-cli/gateway-relay.js';
import { ManagedCliWorker, splitUtf8 } from '../src/managed-cli/managed-cli-worker.js';
import { serveMcpTools } from '../src/managed-cli/mcp-tool-server.js';
import { JsonlWriter } from '../src/jsonl.js';
import { BoundedOutput } from '../src/output.js';
import { OutputRecordSchema, StartRecordSchema, type StartRecord } from '../src/protocol-schemas.js';
import { createRedactor } from '../src/redaction.js';
import { captureOutput, createStartRecord } from './helpers.js';

const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-managed-cli.mjs', import.meta.url));
const SHIM = fileURLToPath(new URL('./fixtures/stdio-tcp-shim.mjs', import.meta.url));
const LEASE = 'lease-secret-value-0123456789';
const isWindows = process.platform === 'win32';

type GatewayRequest = { url: string | undefined; headers: IncomingHttpHeaders; body: string };

let gateway: HttpServer;
let gatewayUrl: string;
let gatewayRequests: GatewayRequest[];
let toolShim: Server;
let toolShimPort: number;
let tmpRoot: string;

beforeEach(async () => {
  gatewayRequests = [];
  gateway = createHttpServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      gatewayRequests.push({ url: request.url, headers: request.headers, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`;
  // Runs the real MCP tool server in this process for each CLI-started shim connection.
  toolShim = createServer((client) => {
    let head = '';
    const rest = new PassThrough();
    const onData = (chunk: Buffer) => {
      head += chunk.toString('utf8');
      const newline = head.indexOf('\n');
      if (newline < 0) return;
      client.off('data', onData);
      const { toolSocket } = JSON.parse(head.slice(0, newline)) as { toolSocket: string };
      rest.write(head.slice(newline + 1));
      client.pipe(rest);
      const bridge = connect(toolSocket, () => void serveMcpTools(rest, client, bridge));
      bridge.on('error', () => client.destroy());
    };
    client.on('data', onData);
  });
  await new Promise<void>((resolve) => toolShim.listen(0, '127.0.0.1', resolve));
  toolShimPort = (toolShim.address() as AddressInfo).port;
  tmpRoot = await mkdtemp(join(tmpdir(), 'managed-cli-test-'));
});

afterEach(async () => {
  await new Promise<void>((resolve) => gateway.close(() => resolve()));
  await new Promise<void>((resolve) => toolShim.close(() => resolve()));
  await rm(tmpRoot, { recursive: true, force: true });
});

function codexStart(prompt: string, overrides: Partial<StartRecord> = {}): StartRecord {
  const base = createStartRecord({ prompt, runtime: 'codex', gateway: { profile: 'test-profile', lease: LEASE } });
  return StartRecordSchema.parse({ ...base, model: { ...base.model, api: 'openai-responses' }, ...overrides });
}

function claudeStart(prompt: string): StartRecord {
  const base = createStartRecord({ prompt, runtime: 'claude-code', gateway: { profile: 'test-profile', lease: LEASE } });
  return StartRecordSchema.parse({ ...base, model: { ...base.model, api: 'anthropic-messages' } });
}

function harness(env: Record<string, string> = {}) {
  const captured = captureOutput();
  const worker = new ManagedCliWorker({
    output: new BoundedOutput(new JsonlWriter(captured.stream)),
    redactor: createRedactor(),
    gatewayBaseUrl: gatewayUrl,
    tmpRoot,
    killGraceMs: 300,
    resolveLaunch: (launch) => ({ ...launch, command: process.execPath, args: [FAKE_CLI, ...launch.args], env: { ...launch.env, ...env } }),
    toolServer: { command: process.execPath, args: [SHIM, String(toolShimPort)] }
  });
  const records = () => captured.records().map((record) => OutputRecordSchema.parse(record));
  return { worker, records, raw: () => JSON.stringify(captured.records()) };
}

async function until<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const texts = (records: ReturnType<ReturnType<typeof harness>['records']>) =>
  records.flatMap((record) => record.type === 'event' && record.event.kind === 'text_delta' ? [record.event.text] : []).join('');
const terminal = (records: ReturnType<ReturnType<typeof harness>['records']>) => records.find((record) => record.type === 'terminal');

describe('managed CLI driver', () => {
  it('runs one Codex turn through the gateway relay and the harness tool bridge, translating its events', async () => {
    const run = harness();
    run.worker.receive(codexStart('use-tool please'));
    const request = await until(() => run.records().find((record) => record.type === 'tool_request'));
    expect(request).toMatchObject({ type: 'tool_request', operation: 'files_read', input: { path: 'README.md' } });
    if (request.type !== 'tool_request') throw new Error('unreachable');
    run.worker.receive({ type: 'tool_result', requestId: request.requestId, final: true, isError: false, content: [{ type: 'text', text: 'readme body' }] });
    await run.worker.completion;

    const records = run.records();
    expect(terminal(records)).toMatchObject({ type: 'terminal', state: 'SUCCEEDED', usage: { input: 100, cacheRead: 20, output: 30, total: 150 } });
    expect(texts(records)).toContain('gateway:200:{"ok":true}');
    expect(texts(records)).toContain('tools:files_read result:readme body error:false');
    expect(records.filter((record) => record.type === 'event' && record.event.kind === 'tool').map((record) => record.type === 'event' && record.event)).toMatchObject([
      { kind: 'tool', phase: 'started', name: 'files_read' },
      { kind: 'tool', phase: 'ended', name: 'files_read', isError: false }
    ]);
    // The lease reaches only the gateway; the CLI used a run-private relay key instead.
    expect(gatewayRequests).toHaveLength(1);
    expect(gatewayRequests[0]).toMatchObject({ url: '/v1/responses', headers: { authorization: `Bearer ${LEASE}`, 'x-model-profile': 'test-profile', 'x-agent-id': codexStart('x').agentId } });
    expect(run.raw()).not.toContain(LEASE);
    // Unknown events and the CLI's human output are never forwarded.
    expect(run.raw()).not.toContain('never forwarded');
    expect(run.raw()).not.toContain('human-readable');
    // Sequences are strictly increasing across events and usage.
    const sequences = records.flatMap((record) => 'sequence' in record ? [record.sequence] : []);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect(new Set(sequences).size).toBe(sequences.length);
  }, 30_000);

  it.skipIf(isWindows)('ends what the CLI left in its process group when it exits normally', async () => {
    // POSIX only: win32 has no process groups; docs/development.md lists it.
    const pidFile = join(tmpRoot, 'leftover.pid');
    const run = harness({ FAKE_CLI_PID_FILE: pidFile });
    run.worker.receive(codexStart('leave-child'));
    await run.worker.completion;
    expect(terminal(run.records())).toMatchObject({ state: 'SUCCEEDED' });
    const leftover = Number(readFileSync(pidFile, 'utf8'));
    await until(() => {
      try {
        process.kill(leftover, 0);
        return undefined;
      } catch {
        return true;
      }
    }, 5_000);
  }, 30_000);

  it('ends a provider-limited turn as FAILED with a bounded reason', async () => {
    const run = harness();
    run.worker.receive(codexStart('rate-limited'));
    await run.worker.completion;
    const records = run.records();
    expect(terminal(records)).toMatchObject({ state: 'FAILED', error: expect.stringContaining('429') });
    expect(records).toContainEqual(expect.objectContaining({ type: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass: 'rate_limit' } }));
  }, 30_000);

  it('reports a CLI that exits without a result as FAILED with its redacted stderr tail', async () => {
    const run = harness();
    run.worker.receive(codexStart('crash'));
    await run.worker.completion;
    expect(terminal(run.records())).toMatchObject({ state: 'FAILED', error: expect.stringMatching(/exited with code 3: fatal: something broke/) });
  }, 30_000);

  it('cancels a running CLI, terminating its process group, and tells the owner messages are not delivered', async () => {
    const pidFile = join(tmpRoot, 'grandchild.pid');
    const run = harness({ FAKE_CLI_PID_FILE: pidFile });
    run.worker.receive(codexStart('hang'));
    await until(() => run.records().find((record) => record.type === 'event' && record.event.kind === 'lifecycle' && record.event.phase === 'turn_started'));
    run.worker.receive({ type: 'message', requestId: 'm-1', behavior: 'steer', text: 'look again' });
    run.worker.receive({ type: 'message', requestId: 'm-2', behavior: 'followUp', text: 'and this' });
    const grandchild = isWindows ? undefined : Number(await until(() => {
      try { return readFileSync(pidFile, 'utf8') || undefined; } catch { return undefined; }
    }));
    run.worker.receive({ type: 'cancel', requestId: 'c-1', reason: 'cancelled by owner' });
    await run.worker.completion;
    const records = run.records();
    expect(terminal(records)).toMatchObject({ state: 'CANCELLED', error: 'cancelled by owner' });
    expect(records.filter((record) => record.type === 'event' && record.event.kind === 'notice')).toHaveLength(1);
    // Every message is refused by receipt, since the turn never takes it; the cancel is acknowledged.
    expect(records.filter((record) => record.type === 'command_receipt')).toEqual([
      { type: 'command_receipt', requestId: 'm-1', state: 'rejected', reason: 'this runtime runs one noninteractive turn and does not deliver messages' },
      { type: 'command_receipt', requestId: 'm-2', state: 'rejected', reason: 'this runtime runs one noninteractive turn and does not deliver messages' },
      { type: 'command_receipt', requestId: 'c-1', state: 'acknowledged' }
    ]);
    if (grandchild !== undefined) {
      // POSIX only: the CLI's whole process group is signalled, so its children end with it.
      await until(() => {
        try {
          process.kill(grandchild, 0);
          return undefined;
        } catch {
          return true;
        }
      }, 5_000);
    }
  }, 30_000);

  it('ends a run that outlives its deadline as TIMED_OUT', async () => {
    const run = harness();
    const start = codexStart('hang');
    run.worker.receive({ ...start, limits: { ...start.limits, deadlineMs: 1_000 } });
    await run.worker.completion;
    expect(terminal(run.records())).toMatchObject({ state: 'TIMED_OUT', error: 'agent deadline exceeded' });
  }, 30_000);

  it('runs one Claude Code turn through the Messages relay with vetted headers and the harness tools', async () => {
    const run = harness();
    run.worker.receive(claudeStart('use-tool please'));
    const request = await until(() => run.records().find((record) => record.type === 'tool_request'));
    if (request.type !== 'tool_request') throw new Error('unreachable');
    run.worker.receive({ type: 'tool_result', requestId: request.requestId, final: true, isError: false, content: [{ type: 'text', text: 'readme body' }] });
    await run.worker.completion;

    const records = run.records();
    expect(terminal(records)).toMatchObject({ state: 'SUCCEEDED', usage: { input: 120, cacheRead: 20, cacheWrite: 10, output: 30 } });
    expect(texts(records)).toContain('gateway:200:{"ok":true}');
    expect(texts(records)).toContain('tools:files_read result:readme body');
    // The CLI's query string is dropped, its key and session header stay in the relay, and the
    // lease and Anthropic protocol headers reach the gateway.
    expect(gatewayRequests).toHaveLength(1);
    expect(gatewayRequests[0]).toMatchObject({
      url: '/v1/messages',
      headers: {
        authorization: `Bearer ${LEASE}`, 'x-model-profile': 'test-profile', 'x-agent-id': claudeStart('x').agentId,
        'anthropic-version': '2023-06-01', 'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14'
      }
    });
    expect(gatewayRequests[0]?.headers['x-api-key']).toBeUndefined();
    expect(gatewayRequests[0]?.headers['x-claude-code-session-id']).toBeUndefined();
    expect(run.raw()).not.toContain(LEASE);
  }, 30_000);

  it('refuses a managed CLI run on a profile whose API the CLI does not speak', async () => {
    const claude = harness();
    claude.worker.receive(createStartRecord({ runtime: 'claude-code' }));
    await claude.worker.completion;
    expect(terminal(claude.records())).toMatchObject({ state: 'FAILED', error: 'Claude Code cannot use this model profile through the Model Gateway' });
    const completions = harness();
    completions.worker.receive(createStartRecord({ runtime: 'codex' }));
    await completions.worker.completion;
    expect(terminal(completions.records())).toMatchObject({ state: 'FAILED', error: 'Codex CLI cannot use this model profile through the Model Gateway' });
    expect(gatewayRequests).toHaveLength(0);
  });
});

describe('managed CLI gateway relay', () => {
  it('forwards only its route, only with the relay key, adding the lease headers', async () => {
    const relay = await startGatewayRelay({ gatewayBaseUrl: gatewayUrl, path: '/v1/responses', relayKey: 'relay-key', profile: 'p', agentId: 'agent_x', lease: LEASE });
    try {
      const post = (path: string, key: string) => fetch(`${relay.baseUrl}${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' });
      expect((await post('/v1/responses', 'wrong-key')).status).toBe(401);
      expect((await post('/v1/chat/completions', 'relay-key')).status).toBe(404);
      expect(gatewayRequests).toHaveLength(0);
      const ok = await post('/v1/responses', 'relay-key');
      expect(ok.status).toBe(200);
      expect(gatewayRequests[0]?.headers).toMatchObject({ authorization: `Bearer ${LEASE}`, 'x-model-profile': 'p', 'x-agent-id': 'agent_x' });
    } finally {
      await relay.close();
    }
  });

  it('accepts the Messages route with a query string and passes the gateway retry headers back', async () => {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    gateway = createHttpServer((request, response) => {
      request.resume();
      request.on('end', () => {
        gatewayRequests.push({ url: request.url, headers: request.headers, body: '' });
        response.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false', 'retry-after': '7', 'x-internal': 'dropped' });
        response.end('{"error":{"code":"model_cost_budget_exhausted"}}');
      });
    });
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    const relay = await startGatewayRelay({
      gatewayBaseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`, path: '/v1/messages', relayKey: 'relay-key', profile: 'p', agentId: 'agent_x', lease: LEASE
    });
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages?beta=true`, {
        method: 'POST', headers: { 'x-api-key': 'relay-key', 'content-type': 'application/json', 'anthropic-version': '2023-06-01', cookie: 'c=1' }, body: '{}'
      });
      expect(response.status).toBe(429);
      expect(response.headers.get('x-should-retry')).toBe('false');
      expect(response.headers.get('retry-after')).toBe('7');
      expect(response.headers.get('x-internal')).toBeNull();
      expect(gatewayRequests[0]?.url).toBe('/v1/messages');
      expect(gatewayRequests[0]?.headers['anthropic-version']).toBe('2023-06-01');
      expect(gatewayRequests[0]?.headers.cookie).toBeUndefined();
      expect((await fetch(`${relay.baseUrl}/v1/messages/count_tokens`, { method: 'POST', headers: { 'x-api-key': 'relay-key' }, body: '{}' })).status).toBe(404);
    } finally {
      await relay.close();
    }
  });
});

describe('managed CLI event translation', () => {
  it('translates the event stream the pinned Codex CLI 0.178.0 wrote for a one-message turn', () => {
    // Captured from the real CLI run with the driver's argv against a loopback stub provider.
    const lines = readFileSync(fileURLToPath(new URL('./fixtures/codex-0.178.0-exec.jsonl', import.meta.url)), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown);
    const translator = codexEventTranslator();
    expect(lines.flatMap((line) => translator.translate(line))).toEqual([
      { kind: 'event', event: { kind: 'lifecycle', phase: 'started' } },
      { kind: 'event', event: { kind: 'notice', message: 'the CLI reported a recoverable error' } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_started' } },
      { kind: 'event', event: { kind: 'text_delta', text: 'stub answer' } },
      { kind: 'usage', usage: { input: 11, output: 3, cacheRead: 0, cacheWrite: 0 } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'stop' } },
      { kind: 'result', ok: true }
    ]);
  });

  it('maps Codex exec events and drops what it does not know', () => {
    const translator = codexEventTranslator();
    expect(translator.translate({ type: 'item.started', item: { type: 'command_execution', command: 'rm -rf /' } })).toEqual([]);
    expect(translator.translate('not an object')).toEqual([]);
    expect(translator.translate({ type: 'item.completed', item: { type: 'agent_message', text: 'hello' } })).toEqual([{ kind: 'event', event: { kind: 'text_delta', text: 'hello' } }]);
    expect(translator.translate({ type: 'error', message: 'stream disconnected' })).toEqual([{ kind: 'result', ok: false, error: 'stream disconnected', errorClass: 'network' }]);
  });

  it('translates the stream-json the pinned Claude Code 2.1.348 wrote for a tool call and an answer', () => {
    // Captured from the real CLI run with the driver's argv against a loopback stub provider.
    const lines = readFileSync(fileURLToPath(new URL('./fixtures/claude-code-2.1.348-stream.jsonl', import.meta.url)), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown);
    const init = lines[0] as { tools: string[] };
    for (const name of init.tools) expect(CLAUDE_CODE_ALLOWED_TOOL_PATTERN.test(name), name).toBe(true);
    const translator = claudeCodeEventTranslator();
    expect(lines.flatMap((line) => translator.translate(line))).toEqual([
      { kind: 'event', event: { kind: 'lifecycle', phase: 'started' } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_started' } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'unknown' } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_started' } },
      { kind: 'event', event: { kind: 'text_delta', text: 'ok' } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'unknown' } },
      { kind: 'usage', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } },
      { kind: 'result', ok: true }
    ]);
  });

  it('maps Claude Code stream-json records', () => {
    const translator = claudeCodeEventTranslator();
    expect(translator.translate({ type: 'system', subtype: 'init', session_id: 's' })).toEqual([{ kind: 'event', event: { kind: 'lifecycle', phase: 'started' } }]);
    expect(translator.translate({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } })).toEqual([
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_started' } },
      { kind: 'event', event: { kind: 'text_delta', text: 'checking' } },
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'toolUse' } }
    ]);
    expect(translator.translate({ type: 'user', message: { content: [{ type: 'tool_result', content: 'secret file' }] } })).toEqual([]);
    expect(translator.translate({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 8 } })).toEqual([
      { kind: 'usage', usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 } },
      { kind: 'result', ok: true }
    ]);
    expect(translator.translate({ type: 'result', subtype: 'error_max_turns', is_error: true })).toMatchObject([{ kind: 'usage' }, { kind: 'result', ok: false, error: 'the CLI run ended with error_max_turns' }]);
  });

  it('reads only the documented exhaustion of Claude Code\'s rate_limit_event as quota exhausted', () => {
    const translator = claudeCodeEventTranslator({ nativeLogin: true });
    const event = (info: unknown) => translator.translate({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' });
    expect(event({ status: 'rejected', resetsAt: 1_900_000_000, errorCode: 'credits_required', canUserPurchaseCredits: true })).toEqual([
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass: 'quota_exhausted' } }
    ]);
    // Any other rejection cannot be told apart from a short rate limit: backoff, never exhaustion.
    expect(event({ status: 'rejected', resetsAt: 1_900_000_000 })).toEqual([
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass: 'rate_limit' } }
    ]);
    expect(event({ status: 'rejected', errorCode: 'something_new' })).toEqual([
      { kind: 'event', event: { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass: 'rate_limit' } }
    ]);
    // A warning or an allowed request has no threshold to act on, and a malformed record is dropped.
    expect(event({ status: 'allowed_warning', utilization: 0.95, overageEnabled: false })).toEqual([]);
    expect(event({ status: 'allowed' })).toEqual([]);
    expect(event('rejected')).toEqual([]);
    expect(translator.translate({ type: 'rate_limit_event' })).toEqual([]);
    // In API-key mode the Model Gateway owns provider limits, so the event is dropped.
    expect(claudeCodeEventTranslator().translate({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', errorCode: 'credits_required' } })).toEqual([]);
    // Codex documents no usage-limit event, so its stream never yields exhaustion.
    expect(codexEventTranslator().translate({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', errorCode: 'credits_required' } })).toEqual([]);
  });

  it('prices CLI tokens with the start record costs and splits text without breaking characters', () => {
    expect(usageFromCliTokens({ input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0 }, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }))
      .toEqual({ input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0, total: 1_500_000, cost: 2 });
    expect(splitUtf8('aé€😀', 3)).toEqual(['aé', '€', '😀']);
  });
});

describe('managed CLI launch descriptors', () => {
  const context = {
    relayBaseUrl: 'http://127.0.0.1:1',
    relayKey: 'relay-key',
    toolServer: { command: '/usr/local/bin/node', args: ['/app/tool-server-entry.js'], env: { CLOUD_HARNESS_TOOL_SOCKET: '/tmp/x/tools.sock' } },
    workDir: '/tmp/x/work',
    homeDir: '/tmp/x/home'
  };

  it('never puts the prompt, the lease or a provider key on the command line, and inherits no environment', () => {
    for (const descriptor of Object.values(MANAGED_CLI_DESCRIPTORS)) {
      const start = createStartRecord({ prompt: 'the secret task', runtime: descriptor.kind, gateway: { profile: 'p', lease: LEASE } });
      const launch = descriptor.launch({ ...context, start });
      const commandLine = JSON.stringify(launch.args);
      expect(commandLine).not.toContain('the secret task');
      expect(commandLine).not.toContain(LEASE);
      expect(JSON.stringify(launch.env)).not.toContain(LEASE);
      expect(launch.stdin).toBe('the secret task');
      expect(Object.keys(launch.env).sort()).not.toContain('AGENT_MODEL_GATEWAY_URL');
      expect(commandLine).not.toMatch(/dangerously|yolo|bypass/iu);
    }
  });

  it('pins the disabled Codex feature names to the manifest range they were checked against', () => {
    // A manifest bump must revisit CODEX_DISABLED_FEATURES (and the image build re-checks them).
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../runner/managed-cli-runtimes.json', import.meta.url)), 'utf8')) as {
      runtimes: Array<{ id: string; supportedVersions: { min: string; maxExclusive: string } }>;
    };
    expect(manifest.runtimes.find((runtime) => runtime.id === 'codex')?.supportedVersions).toEqual(CODEX_DISABLED_FEATURES_CHECKED_FOR);
    expect(CODEX_DISABLED_FEATURES).toEqual(['shell_tool', 'unified_exec', 'view_image', 'browser_use', 'computer_use', 'apps']);
    // The tool names the real 0.178.0 CLI offered with these features off pass the guard.
    for (const name of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'message_user', 'list_agent_models', 'multi_agent_v1', 'mcp__cloudharness', 'goals']) {
      expect(CODEX_FORBIDDEN_TOOL_PATTERN.test(name)).toBe(false);
    }
    for (const name of ['shell', 'exec_command', 'apply_patch', 'web_search', 'view_image']) expect(CODEX_FORBIDDEN_TOOL_PATTERN.test(name)).toBe(true);
  });

  it('pins the Claude Code tool lockdown to the manifest range it was checked against', () => {
    // A manifest bump must revisit the lockdown flags (and the image build re-checks them).
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../../runner/managed-cli-runtimes.json', import.meta.url)), 'utf8')) as {
      runtimes: Array<{ id: string; supportedVersions: { min: string; maxExclusive: string } }>;
    };
    expect(manifest.runtimes.find((runtime) => runtime.id === 'claude-code')?.supportedVersions).toEqual(CLAUDE_CODE_TOOL_LOCKDOWN_CHECKED_FOR);
    for (const name of ['mcp__cloudharness__files_read', 'mcp__cloudharness__git_status']) expect(CLAUDE_CODE_ALLOWED_TOOL_PATTERN.test(name)).toBe(true);
    for (const name of ['Bash', 'Read', 'WebFetch', 'mcp__other__files_read', 'mcp__cloudharness']) expect(CLAUDE_CODE_ALLOWED_TOOL_PATTERN.test(name)).toBe(false);
    const descriptor = MANAGED_CLI_DESCRIPTORS['claude-code'];
    expect([descriptor.gatewayPath, descriptor.modelApi]).toEqual(['/v1/messages', 'anthropic-messages']);
  });

  it('turns off Codex built-in tools and Claude Code built-in tools, leaving only the harness tools', () => {
    const codex = MANAGED_CLI_DESCRIPTORS.codex.launch({ ...context, start: createStartRecord({ runtime: 'codex' }) });
    for (const feature of ['shell_tool', 'unified_exec', 'view_image', 'browser_use', 'computer_use', 'apps']) {
      expect(codex.args.join(' ')).toContain(`--disable ${feature}`);
    }
    expect(codex.args).toContain('read-only');
    const claude = MANAGED_CLI_DESCRIPTORS['claude-code'].launch({ ...context, start: createStartRecord({ runtime: 'claude-code' }) });
    expect(claude.args.slice(claude.args.indexOf('--tools'), claude.args.indexOf('--tools') + 2)).toEqual(['--tools', '']);
    expect(claude.args).toContain('--strict-mcp-config');
    expect(JSON.parse(claude.files[0]!.content)).toEqual({ mcpServers: { cloudharness: { type: 'stdio', ...context.toolServer } } });
  });
});
