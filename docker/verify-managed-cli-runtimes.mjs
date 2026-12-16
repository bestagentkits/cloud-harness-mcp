// Build-time smoke check for the opt-in managed coding CLIs (ADR 0015). Runs in the agent image
// build stage without network: it executes each pinned CLI with `--version` only (no credentials,
// no model call) and fails the build unless the reported version lies inside the range of the
// checked-in compatibility manifest. For Codex it also checks the driver's tool lockdown against the
// installed CLI: every feature the driver disables must be one the CLI knows, and a dry run with the
// driver's exact arguments against a loopback stub provider must offer the model no shell, exec,
// patch or web tool. For Claude Code a dry run with the driver's exact arguments against a loopback
// stub must call only the Messages route and offer the model only the harness bridge's MCP tools.
// Usage: node verify-managed-cli-runtimes.mjs <manifest> <prefix>
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ManagedCliRuntimeManifestSchema, isManagedCliVersionSupported, parseManagedCliReportedVersion } from '@cloud-harness/contracts';

const [manifestPath, prefix] = process.argv.slice(2);
if (!manifestPath || !prefix) {
  console.error('usage: verify-managed-cli-runtimes.mjs <manifest> <install-prefix>');
  process.exit(2);
}

/** A minimal stdio MCP server standing in for the harness tool bridge during the dry run. */
const STUB_MCP = `let b='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>{b+=c;for(let i=b.indexOf('\\n');i>=0;i=b.indexOf('\\n')){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(m.id===undefined)continue;const r=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'cloudharness',version:'1'}}:m.method==='tools/list'?{tools:[{name:'files_read',description:'read',inputSchema:{type:'object'}}]}:{};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n');}});`;

/**
 * The installed CLI. npm's `.bin` entry is a POSIX shell shim on win32, so there the package's own
 * native executable is run instead, which lets the check run on a Windows development host.
 */
function executable(runtime) {
  const shim = join(prefix, 'node_modules', '.bin', runtime.command);
  if (process.platform !== 'win32') return shim;
  const packageDir = join(prefix, 'node_modules', ...runtime.package.name.split('/'));
  if (!existsSync(join(packageDir, 'package.json'))) return shim;
  const bin = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).bin;
  const target = typeof bin === 'string' ? bin : bin?.[runtime.command];
  return target !== undefined && /\.exe$/iu.test(target) ? join(packageDir, target) : shim;
}

const manifest = ManagedCliRuntimeManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
let failed = false;
for (const runtime of manifest.runtimes) {
  const command = executable(runtime);
  if (!existsSync(command)) {
    console.error(`${runtime.id}: ${command} is not installed`);
    failed = true;
    continue;
  }
  // An empty HOME and no inherited secrets: the version probe must not read or create any login.
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', DISABLE_AUTOUPDATER: '1', CI: '1' }
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const version = parseManagedCliReportedVersion(output);
  const range = `>=${runtime.supportedVersions.min} <${runtime.supportedVersions.maxExclusive}`;
  if (result.status !== 0 || version === undefined || !isManagedCliVersionSupported(runtime.supportedVersions, version)) {
    console.error(`${runtime.id}: --version exited ${result.status ?? result.signal ?? result.error?.message} and reported ${version ?? 'no exact version'}; manifest range is ${range}`);
    failed = true;
    continue;
  }
  console.log(`${runtime.id}: ${version} is inside ${range}`);
  if (runtime.id === 'codex') {
    const problems = await checkCodexLockdown(command);
    for (const problem of problems) console.error(`codex: ${problem}`);
    if (problems.length > 0) failed = true;
    else console.log('codex: every disabled feature is known and no shell, exec, patch or web tool is offered');
  }
  if (runtime.id === 'claude-code') {
    const problems = await checkClaudeCodeLockdown(command);
    for (const problem of problems) console.error(`claude-code: ${problem}`);
    if (problems.length > 0) failed = true;
    else console.log('claude-code: only the Messages route is called and only the harness tools are offered');
  }
}
process.exit(failed ? 1 : 0);

/** Returns what is wrong with the driver's Codex tool lockdown on the installed CLI. */
async function checkCodexLockdown(command) {
  const descriptorsUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'agent-runtime', 'dist', 'managed-cli', 'descriptors.js')).href;
  const { CODEX_DISABLED_FEATURES, CODEX_FORBIDDEN_TOOL_PATTERN, MANAGED_CLI_DESCRIPTORS } = await import(descriptorsUrl);
  const home = mkdtempSync(join(tmpdir(), 'codex-verify-'));
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: home, CODEX_HOME: home, CI: '1' };
  const problems = [];
  try {
    const listed = spawnSync(command, ['features', 'list'], { encoding: 'utf8', timeout: 30_000, env });
    if (listed.status !== 0) return [`features list exited ${listed.status ?? listed.signal}`];
    const known = new Set(listed.stdout.split('\n').map((line) => line.trim().split(/\s+/u)[0]).filter(Boolean));
    for (const feature of CODEX_DISABLED_FEATURES) if (!known.has(feature)) problems.push(`the driver disables ${feature}, which this CLI does not know`);

    const offered = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        if (!request.url?.endsWith('/responses')) { response.writeHead(404).end('{}'); return; }
        try {
          for (const tool of JSON.parse(body).tools ?? []) offered.push(String(tool.name ?? tool.type));
        } catch {
          problems.push('the model request body was not JSON');
        }
        const id = 'resp_verify';
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end([
          { type: 'response.created', response: { id } },
          { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg_verify', content: [{ type: 'output_text', text: 'ok' }] } },
          { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }
        ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const launch = MANAGED_CLI_DESCRIPTORS.codex.launch({
        start: {
          type: 'start', requestId: 'verify', agentId: `agent_${'a'.repeat(24)}`, prompt: 'say ok', tools: ['files_read'],
          gateway: { profile: 'verify', lease: 'x'.repeat(43) },
          model: { id: 'verify-model', name: 'verify', api: 'openai-responses', reasoning: false, contextWindow: 100_000, maxTokens: 1_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
          limits: { deadlineMs: 60_000, maxEvents: 100, maxOutputBytes: 100_000, maxEventBytes: 8_000, maxToolResultBytes: 10_000 },
          runtime: 'codex'
        },
        relayBaseUrl: `http://127.0.0.1:${server.address().port}`, relayKey: 'verify-relay-key',
        toolServer: { command: process.execPath, args: ['-e', STUB_MCP], env: {} },
        workDir: home, homeDir: home
      });
      const child = spawn(command, launch.args, { cwd: home, env: { ...launch.env, PATH: env.PATH }, stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.stdin.end(launch.stdin);
      const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
      const code = await new Promise((resolve) => child.on('close', resolve));
      clearTimeout(timer);
      if (code !== 0) problems.push(`the dry run exited ${code}: ${stderr.slice(-500)}`);
    } finally {
      server.close();
    }
    if (offered.length === 0) problems.push('the dry run sent no model request with a tool list');
    if (!offered.includes(`mcp__cloudharness`) && !offered.some((name) => name.includes('files_read'))) problems.push(`the harness tools were not offered (${offered.join(', ')})`);
    for (const name of offered) if (CODEX_FORBIDDEN_TOOL_PATTERN.test(name)) problems.push(`the model is still offered ${name}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return problems;
}

/** Returns what is wrong with the driver's Claude Code tool lockdown on the installed CLI. */
async function checkClaudeCodeLockdown(command) {
  const descriptorsUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'agent-runtime', 'dist', 'managed-cli', 'descriptors.js')).href;
  const { CLAUDE_CODE_ALLOWED_TOOL_PATTERN, MANAGED_CLI_DESCRIPTORS } = await import(descriptorsUrl);
  const descriptor = MANAGED_CLI_DESCRIPTORS['claude-code'];
  const home = mkdtempSync(join(tmpdir(), 'claude-code-verify-'));
  const problems = [];
  const offered = [];
  let modelRequests = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      // The relay forwards only the descriptor's route; the CLI may add a query string to it.
      if (request.method !== 'POST' || request.url?.split('?')[0] !== descriptor.gatewayPath) {
        problems.push(`the CLI called ${request.method} ${request.url?.split('?')[0]}, which the relay does not forward`);
        response.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"not found"}}');
        return;
      }
      modelRequests += 1;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        problems.push('the model request body was not JSON');
      }
      for (const tool of parsed?.tools ?? []) {
        if (tool.type !== undefined && tool.type !== 'custom') problems.push(`the model is offered the provider tool ${String(tool.type)}`);
        offered.push(String(tool.name));
      }
      const usage = { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([
        { type: 'message_start', message: { id: 'msg_verify', type: 'message', role: 'assistant', model: parsed?.model, content: [], stop_reason: null, stop_sequence: null, usage } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' }
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const launch = descriptor.launch({
      start: {
        type: 'start', requestId: 'verify', agentId: `agent_${'a'.repeat(24)}`, prompt: 'say ok', tools: ['files_read'],
        gateway: { profile: 'verify', lease: 'x'.repeat(43) },
        model: { id: 'verify-model', name: 'verify', api: 'anthropic-messages', reasoning: false, contextWindow: 100_000, maxTokens: 1_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        limits: { deadlineMs: 60_000, maxEvents: 100, maxOutputBytes: 100_000, maxEventBytes: 8_000, maxToolResultBytes: 10_000 },
        runtime: 'claude-code'
      },
      relayBaseUrl: `http://127.0.0.1:${server.address().port}`, relayKey: 'verify-relay-key',
      toolServer: { command: process.execPath, args: ['-e', STUB_MCP], env: {} },
      workDir: home, homeDir: home
    });
    for (const file of launch.files) writeFileSync(file.path, file.content, { mode: 0o600 });
    const env = { ...launch.env, PATH: process.env.PATH ?? launch.env.PATH, ...(process.platform === 'win32' ? { USERPROFILE: home, SystemRoot: process.env.SystemRoot ?? '' } : {}) };
    const child = spawn(command, launch.args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.end(launch.stdin);
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    const code = await new Promise((resolve) => child.on('close', resolve));
    clearTimeout(timer);
    if (code !== 0) problems.push(`the dry run exited ${code}: ${stderr.slice(-500)}`);
    // The init event lists every tool the session may use, including built-ins that never reach a request.
    for (const line of stdout.split('\n')) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event?.type === 'system' && event.subtype === 'init') for (const name of event.tools ?? []) offered.push(String(name));
    }
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
  if (modelRequests === 0) problems.push('the dry run sent no model request');
  if (!offered.some((name) => name.endsWith('__files_read'))) problems.push(`the harness tools were not offered (${offered.join(', ')})`);
  for (const name of new Set(offered)) if (!CLAUDE_CODE_ALLOWED_TOOL_PATTERN.test(name)) problems.push(`the model is still offered ${name}`);
  return problems;
}
