import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentProxyOperation } from '../protocol-schemas.js';
import type { ProxyToolBroker } from '../proxy-tools.js';
import type { Redactor } from '../redaction.js';

/** One request line from the MCP bridge process to the driver. */
export type BridgeRequest =
  | { readonly id: number; readonly method: 'list' }
  | { readonly id: number; readonly method: 'call'; readonly name: string; readonly arguments: unknown };

export type BridgeTool = { readonly name: string; readonly description: string; readonly inputSchema: unknown };
export type BridgeCallResult = { readonly content: Array<{ type: 'text'; text: string }>; readonly isError: boolean };

/** A bridge line is bounded like a protocol record. */
export const MAX_BRIDGE_LINE_BYTES = 8 * 1024 * 1024;

export interface ToolCallObserver {
  started(toolCallId: string, operation: AgentProxyOperation): void;
  ended(toolCallId: string, operation: AgentProxyOperation, isError: boolean): void;
}

export interface ToolBridge {
  readonly socketPath: string;
  close(): Promise<void>;
}

/**
 * The driver's end of the harness tool bridge: a run-private Unix socket that the MCP bridge
 * process, started by the CLI, connects to. Each call goes through the run's proxy tool broker, so
 * it reaches the runner as an ordinary `tool_request` and is decided, executed in the workspace
 * executor, and bounded exactly as a Pi tool call is. Only the operations the start record grants
 * are listed or callable.
 */
export async function startToolBridge(options: {
  readonly socketPath: string;
  readonly broker: ProxyToolBroker;
  readonly operations: readonly AgentProxyOperation[];
  readonly redactor: Redactor;
  readonly observer: ToolCallObserver;
}): Promise<ToolBridge> {
  const definitions = new Map<string, { operation: AgentProxyOperation; definition: ToolDefinition }>();
  options.broker.createDefinitions(options.operations).forEach((definition, index) => {
    definitions.set(definition.name, { operation: options.operations[index]!, definition });
  });
  const tools: BridgeTool[] = [...definitions.values()].map(({ definition }) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: JSON.parse(JSON.stringify(definition.parameters)) as unknown
  }));
  const aborts = new Set<AbortController>();
  const sockets = new Set<Socket>();

  const call = async (name: string, input: unknown): Promise<BridgeCallResult> => {
    const entry = definitions.get(name);
    if (!entry) return { content: [{ type: 'text', text: `tool ${options.redactor.text(name, 128)} is not available to this agent` }], isError: true };
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return { content: [{ type: 'text', text: 'tool arguments must be an object' }], isError: true };
    }
    const toolCallId = `cli_${randomBytes(12).toString('hex')}`;
    const abort = new AbortController();
    aborts.add(abort);
    options.observer.started(toolCallId, entry.operation);
    try {
      // `as never`: the definition's parameter type is its TypeBox schema's static type, which the
      // broker re-validates (BoundedJsonSchema) before proxying; the last argument is Pi's session
      // context, which a CLI run does not have, so request IDs fall back to issue order.
      const result = await entry.definition.execute(toolCallId, input as never, abort.signal, undefined, undefined as never);
      const content = result.content.flatMap((item) => item.type === 'text' ? [{ type: 'text' as const, text: item.text }] : []);
      options.observer.ended(toolCallId, entry.operation, false);
      return { content, isError: false };
    } catch (error) {
      options.observer.ended(toolCallId, entry.operation, true);
      return { content: [{ type: 'text', text: options.redactor.error(error) }], isError: true };
    } finally {
      aborts.delete(abort);
    }
  };

  const serve = (socket: Socket): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      if (Buffer.byteLength(buffered) > MAX_BRIDGE_LINE_BYTES) {
        socket.destroy();
        return;
      }
      for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        void answer(socket, line);
      }
    });
    socket.on('error', () => socket.destroy());
  };

  const answer = async (socket: Socket, line: string): Promise<void> => {
    let request: BridgeRequest;
    try {
      request = JSON.parse(line) as BridgeRequest;
      if (typeof request.id !== 'number') throw new Error('bridge request has no id');
    } catch {
      socket.destroy();
      return;
    }
    const result = request.method === 'list'
      ? { tools }
      : request.method === 'call' && typeof request.name === 'string'
        ? await call(request.name, request.arguments)
        : undefined;
    if (!socket.destroyed) socket.write(`${JSON.stringify(result === undefined ? { id: request.id, error: 'unknown bridge method' } : { id: request.id, result })}\n`);
  };

  const server: Server = createServer(serve);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    socketPath: options.socketPath,
    async close() {
      for (const abort of aborts) abort.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
