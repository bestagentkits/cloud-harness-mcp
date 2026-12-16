import { connect, type Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { MAX_BRIDGE_LINE_BYTES } from './tool-bridge.js';

/** The MCP protocol revision answered when the client names none. */
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

type JsonRpcRequest = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

/**
 * The harness tools as a stdio MCP server, the only tool server a managed CLI is configured with.
 * It holds no state and no credential: every list and call is forwarded over the run-private
 * socket to the driver, which proxies it to the runner. Newline-delimited JSON-RPC per the MCP
 * stdio transport.
 */
export function serveMcpTools(input: Readable, output: Writable, socket: Socket): Promise<void> {
  let nextId = 1;
  const pending = new Map<number, (value: { result?: unknown; error?: unknown }) => void>();
  let fromDriver = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    fromDriver += chunk;
    if (Buffer.byteLength(fromDriver) > MAX_BRIDGE_LINE_BYTES) socket.destroy();
    for (let newline = fromDriver.indexOf('\n'); newline >= 0; newline = fromDriver.indexOf('\n')) {
      const line = fromDriver.slice(0, newline);
      fromDriver = fromDriver.slice(newline + 1);
      try {
        const reply = JSON.parse(line) as { id: number; result?: unknown; error?: unknown };
        pending.get(reply.id)?.(reply);
        pending.delete(reply.id);
      } catch {
        socket.destroy();
      }
    }
  });
  const closed = new Promise<void>((resolve) => socket.once('close', () => {
    for (const settle of pending.values()) settle({ error: 'the agent runtime closed the tool bridge' });
    pending.clear();
    resolve();
  }));

  const ask = (request: Record<string, unknown>): Promise<{ result?: unknown; error?: unknown }> => {
    if (socket.destroyed) return Promise.resolve({ error: 'the agent runtime closed the tool bridge' });
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      socket.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  };

  const reply = (id: unknown, body: { result: unknown } | { error: { code: number; message: string } }): void => {
    output.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
  };

  const handle = async (message: JsonRpcRequest): Promise<void> => {
    const { id, method } = message;
    const params = typeof message.params === 'object' && message.params !== null ? message.params as Record<string, unknown> : {};
    if (id === undefined || id === null) return; // A notification needs no answer.
    switch (method) {
      case 'initialize':
        reply(id, {
          result: {
            protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'cloudharness', version: '1.0.0' }
          }
        });
        return;
      case 'ping':
        reply(id, { result: {} });
        return;
      case 'tools/list': {
        const answer = await ask({ method: 'list' });
        if (answer.error !== undefined) reply(id, { error: { code: -32603, message: String(answer.error) } });
        else reply(id, { result: answer.result });
        return;
      }
      case 'tools/call': {
        const answer = await ask({ method: 'call', name: params.name, arguments: params.arguments ?? {} });
        if (answer.error !== undefined) reply(id, { result: { content: [{ type: 'text', text: String(answer.error) }], isError: true } });
        else reply(id, { result: answer.result });
        return;
      }
      default:
        reply(id, { error: { code: -32601, message: 'method not found' } });
    }
  };

  let fromClient = '';
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    fromClient += chunk;
    if (Buffer.byteLength(fromClient) > MAX_BRIDGE_LINE_BYTES) {
      socket.destroy();
      return;
    }
    for (let newline = fromClient.indexOf('\n'); newline >= 0; newline = fromClient.indexOf('\n')) {
      const line = fromClient.slice(0, newline).trim();
      fromClient = fromClient.slice(newline + 1);
      if (line.length === 0) continue;
      let message: JsonRpcRequest;
      try {
        message = JSON.parse(line) as JsonRpcRequest;
      } catch {
        reply(null, { error: { code: -32700, message: 'parse error' } });
        continue;
      }
      void handle(message);
    }
  });
  input.once('end', () => socket.end());
  return closed;
}

/** Entry point when the CLI starts this module as its MCP server. */
export async function main(): Promise<void> {
  const socketPath = process.env.CLOUD_HARNESS_TOOL_SOCKET;
  if (!socketPath) {
    process.stderr.write('CLOUD_HARNESS_TOOL_SOCKET is not set\n');
    process.exitCode = 1;
    return;
  }
  const socket = connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  await serveMcpTools(process.stdin, process.stdout, socket);
}
