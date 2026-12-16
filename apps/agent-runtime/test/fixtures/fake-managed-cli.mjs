#!/usr/bin/env node
/* global process, setInterval, fetch */
// A stand-in for a managed coding CLI in tests: no credentials, no network beyond the loopback
// relay and tool bridge the driver hands it. It reads its task from standard input and acts on
// keywords in it, writing events in the pinned Codex CLI `exec --json` format.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const config = new Map();
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '-c') {
    const [key, ...rest] = args[index + 1].split('=');
    config.set(key, rest.join('='));
    index += 1;
  }
}
const toml = (value) => (value === undefined ? undefined : JSON.parse(value.replace(/^\{ (.*) \}$/u, (_, body) => `{${body.replace(/(\w+) = /gu, '"$1": ')}}`)));
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;

async function callTool(name, input) {
  const server = spawn(toml(config.get('mcp_servers.cloudharness.command')), toml(config.get('mcp_servers.cloudharness.args')), {
    env: { ...toml(config.get('mcp_servers.cloudharness.env')), PATH: process.env.PATH },
    stdio: ['pipe', 'pipe', 'inherit']
  });
  const replies = new Map();
  let buffered = '';
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk) => {
    buffered += chunk;
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const message = JSON.parse(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      replies.get(message.id)?.(message);
    }
  });
  const request = (id, method, params) => new Promise((resolve) => {
    replies.set(id, resolve);
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } });
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const list = await request(2, 'tools/list', {});
  const call = await request(3, 'tools/call', { name, arguments: input });
  server.stdin.end();
  return { tools: list.result.tools.map((tool) => tool.name), call: call.result };
}

emit({ type: 'thread.started', thread_id: 'thread-fake' });
emit({ type: 'turn.started' });
process.stdout.write('this human-readable line is not an event\n');
emit({ type: 'item.completed', item: { id: 'unknown', type: 'future_item_kind', secret: 'never forwarded' } });

if (prompt.includes('hang')) {
  // A grandchild in the same process group, so a test can see the whole tree terminated.
  // Only where the driver signals the whole process group; on win32 it would outlive the test.
  const grandchild = process.platform === 'win32' ? undefined : spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (grandchild && process.env.FAKE_CLI_PID_FILE) writeFileSync(process.env.FAKE_CLI_PID_FILE, String(grandchild.pid));
  setInterval(() => {}, 1000);
} else if (prompt.includes('rate-limited')) {
  emit({ type: 'turn.failed', error: { message: 'unexpected status 429 Too Many Requests' } });
  process.exit(1);
} else if (prompt.includes('crash')) {
  process.stderr.write('fatal: something broke\n');
  process.exit(3);
} else {
  const baseUrl = toml(config.get('model_providers.cloudharness.base_url'));
  const keyName = toml(config.get('model_providers.cloudharness.env_key'));
  const response = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env[keyName]}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fake', input: prompt })
  });
  const gateway = await response.text();
  const tool = prompt.includes('use-tool') ? await callTool('files_read', { path: 'README.md' }) : undefined;
  emit({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: `gateway:${response.status}:${gateway}` } });
  if (tool) emit({ type: 'item.completed', item: { id: 'msg-2', type: 'agent_message', text: `tools:${tool.tools.join(',')} result:${tool.call.content[0].text} error:${tool.call.isError}` } });
  emit({ type: 'turn.completed', usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30 } });
  if (prompt.includes('leave-child') && process.platform !== 'win32') {
    // A child left running in the CLI's process group after a normal exit.
    const leftover = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    leftover.unref();
    if (process.env.FAKE_CLI_PID_FILE) writeFileSync(process.env.FAKE_CLI_PID_FILE, String(leftover.pid));
  }
}
