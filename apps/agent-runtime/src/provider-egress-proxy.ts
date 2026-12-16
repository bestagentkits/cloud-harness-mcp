import { BlockList, connect, isIP, type Socket } from 'node:net';
import http from 'node:http';
import { lookup } from 'node:dns/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The per-agent provider egress proxy of a native-login run (ADR 0016 section 1a). The runner starts
 * it from the agent image as its own container, with no mount and no secret, on an egress bridge and
 * the agent's internal network. It tunnels HTTPS (CONNECT) to the exact provider hosts the runner
 * passed in ALLOWED_HOSTS, on port 443, and only to public addresses. Everything else is refused: a
 * plain HTTP request, another port, a subdomain, an IP literal, or a name that resolves to a private,
 * loopback, link-local or otherwise reserved address. It reads no traffic it tunnels.
 */

const HOST_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/u;

/** Parses the runner's host list: lowercase DNS names only, exactly as given. */
export function parseAllowedHosts(raw: string | undefined): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const entry of (raw ?? '').split(',')) {
    const host = entry.trim().toLowerCase();
    if (host && HOST_PATTERN.test(host) && isIP(host) === 0) hosts.add(host);
  }
  return hosts;
}

const FORBIDDEN = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) FORBIDDEN.addSubnet(network, prefix, 'ipv4');

/**
 * Whether an address must never be reached: not a public IPv4 address. The egress bridge has IPv6
 * disabled, so every IPv6 address (including IPv4-mapped and NAT64 forms) is refused outright.
 */
export function isForbiddenAddress(address: string): boolean {
  if (isIP(address) !== 4) return true;
  return FORBIDDEN.check(address, 'ipv4');
}

export type Resolver = (host: string) => Promise<readonly { address: string }[]>;

// IPv4 only: the egress bridge has IPv6 disabled.
const defaultResolver: Resolver = async (host) => await lookup(host, { all: true, family: 4 });

/**
 * The address to tunnel to, or undefined to refuse. Every resolved address must be public, so a
 * name cannot be pointed partly at an internal service.
 */
export async function resolveTarget(target: string, allowed: ReadonlySet<string>, resolve: Resolver = defaultResolver): Promise<string | undefined> {
  const match = /^([^:\s]+):(\d{1,5})$/u.exec(target);
  if (!match) return undefined;
  const host = match[1]!.toLowerCase();
  if (match[2] !== '443' || !allowed.has(host)) return undefined;
  let addresses: readonly { address: string }[];
  try {
    addresses = await resolve(host);
  } catch {
    return undefined;
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isForbiddenAddress(address))) return undefined;
  return addresses[0]!.address;
}

function refuse(socket: Socket, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n`);
}

export interface ProviderEgressLimits {
  /** Tunnels open at once; a further CONNECT is refused with 503. */
  readonly maxConnections: number;
  /** Time allowed to resolve and reach the provider before the tunnel is refused. */
  readonly connectTimeoutMs: number;
  /** A tunnel with no traffic in either direction for this long is closed. */
  readonly idleTimeoutMs: number;
}

export const DEFAULT_EGRESS_LIMITS: ProviderEgressLimits = Object.freeze({ maxConnections: 64, connectTimeoutMs: 15_000, idleTimeoutMs: 300_000 });

export function createProviderEgressProxy(
  allowed: ReadonlySet<string>,
  resolve: Resolver = defaultResolver,
  limits: ProviderEgressLimits = DEFAULT_EGRESS_LIMITS
): http.Server {
  let open = 0;
  const server = http.createServer((_request, response) => {
    response.writeHead(403, { 'Content-Type': 'text/plain', Connection: 'close' });
    response.end('Forbidden: only HTTPS tunnels to the provider hosts are permitted\n');
  });
  server.on('connect', (request: http.IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    if (open >= limits.maxConnections) {
      refuse(client, '503 Service Unavailable');
      return;
    }
    open += 1;
    client.once('close', () => { open -= 1; });
    // Until the tunnel is up, the whole setup must finish within the connect timeout.
    const deadline = setTimeout(() => {
      if (client.writable) refuse(client, '504 Gateway Timeout');
      client.destroy();
    }, limits.connectTimeoutMs);
    client.once('close', () => clearTimeout(deadline));
    void (async () => {
      const address = await resolveTarget(request.url ?? '', allowed, resolve);
      if (client.destroyed) return;
      if (address === undefined) {
        clearTimeout(deadline);
        refuse(client, '403 Forbidden');
        return;
      }
      const upstream = connect({ host: address, port: 443 }, () => {
        clearTimeout(deadline);
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        // Either side idle for the idle timeout ends the tunnel.
        client.setTimeout(limits.idleTimeoutMs, () => client.destroy());
        upstream.setTimeout(limits.idleTimeoutMs, () => upstream.destroy());
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => {
        if (client.writable) refuse(client, '502 Bad Gateway');
        client.destroy();
      });
      upstream.on('close', () => client.destroy());
      client.on('close', () => upstream.destroy());
    })();
  });
  return server;
}

const isEntryPoint = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  const allowed = parseAllowedHosts(process.env.ALLOWED_HOSTS);
  const port = Number(process.env.PROXY_PORT ?? 3128);
  if (allowed.size === 0 || !Number.isInteger(port) || port < 1 || port > 65_535) {
    process.stderr.write('provider egress proxy: no valid ALLOWED_HOSTS or PROXY_PORT\n');
    process.exit(1);
  }
  const server = createProviderEgressProxy(allowed);
  server.listen(port, '0.0.0.0');
  const shutdown = (): void => { server.close(() => process.exit(0)); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
