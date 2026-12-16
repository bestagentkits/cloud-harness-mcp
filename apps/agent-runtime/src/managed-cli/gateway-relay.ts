import { timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/** The request body bound, aligned with the protocol record limit. */
const MAX_RELAY_BODY_BYTES = 8 * 1024 * 1024;

export interface GatewayRelayOptions {
  /** The Model Gateway base URL ending in `/v1`, as the agent container receives it. */
  readonly gatewayBaseUrl: string;
  /** The only route the relay forwards, for example `/v1/responses`. */
  readonly path: string;
  /** The key the CLI presents; any other caller is refused. */
  readonly relayKey: string;
  readonly profile: string;
  readonly agentId: string;
  readonly lease: string;
}

export interface GatewayRelay {
  /** `http://127.0.0.1:<port>`, with no trailing slash. */
  readonly baseUrl: string;
  close(): Promise<void>;
}

function presentedKey(request: IncomingMessage): string {
  const bearer = /^Bearer (\S+)$/u.exec(request.headers.authorization ?? '')?.[1];
  const apiKey = request.headers['x-api-key'];
  return bearer ?? (typeof apiKey === 'string' ? apiKey : '');
}

function sameKey(presented: string, expected: string): boolean {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function refuse(response: ServerResponse, status: number, code: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: { type: code, message: code } }));
}

/**
 * A loopback relay from the CLI to the Model Gateway. The CLI is configured with the relay as its
 * provider and a per-run relay key; the relay forwards one route only and adds the run's gateway
 * lease, profile and agent headers, so the CLI never holds the lease and no provider key exists in
 * the agent container. The gateway still enforces the lease's budget and the profile's limits.
 */
export async function startGatewayRelay(options: GatewayRelayOptions): Promise<GatewayRelay> {
  const upstream = new URL(`${options.gatewayBaseUrl.replace(/\/+$/u, '')}${options.path.replace(/^\/v1/u, '')}`);
  const sockets = new Set<Socket>();

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    if (request.method !== 'POST' || request.url !== options.path) return refuse(response, 404, 'unsupported_relay_route');
    if (!sameKey(presentedKey(request), options.relayKey)) return refuse(response, 401, 'invalid_relay_key');
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_RELAY_BODY_BYTES) {
        tooLarge = true;
        request.destroy();
        refuse(response, 413, 'request_too_large');
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', () => response.destroy());
    request.on('end', () => {
      if (tooLarge) return;
      const body = Buffer.concat(chunks, bytes);
      const forward = httpRequest(upstream, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(body.length),
          accept: request.headers.accept ?? 'application/json',
          authorization: `Bearer ${options.lease}`,
          'x-model-profile': options.profile,
          'x-agent-id': options.agentId
        }
      }, (upstreamResponse) => {
        const headers: Record<string, string> = { 'cache-control': 'no-store' };
        const contentType = upstreamResponse.headers['content-type'];
        if (typeof contentType === 'string') headers['content-type'] = contentType;
        response.writeHead(upstreamResponse.statusCode ?? 502, headers);
        upstreamResponse.pipe(response);
        upstreamResponse.on('error', () => response.destroy());
      });
      forward.on('error', () => refuse(response, 502, 'gateway_unreachable'));
      response.on('close', () => forward.destroy());
      forward.end(body);
    });
  };

  const server: Server = createServer(handle);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
