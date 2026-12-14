import { AuthModeSchema, type AuthMode, type EnvironmentSource } from '@cloud-harness/contracts';

/**
 * `cloud-harness connect <client>`: prints the exact MCP client configuration for this instance.
 * It reads only non-secret settings (auth mode, public hosts, the API-key gateway URL) and never
 * reads, prints or embeds a token: every credential appears as a reference to the
 * `CLOUD_HARNESS_MCP_TOKEN` environment variable the user sets on their own machine.
 */
export const CONNECT_CLIENTS = ['claude', 'codex', 'cursor', 'gemini', 'chatgpt'] as const;
export type ConnectClient = (typeof CONNECT_CLIENTS)[number];

/**
 * `oauth`: the instance host, where Cloudflare Access Managed OAuth signs the client in.
 * `api-key`: the Dashboard-managed API-key gateway host, with a static bearer header.
 * `bearer`: an `owner-bearer` instance, with the owner token as a static bearer header.
 */
export const CONNECT_LANES = ['oauth', 'api-key', 'bearer'] as const;
export type ConnectLane = (typeof CONNECT_LANES)[number];

export const TOKEN_ENV_VAR = 'CLOUD_HARNESS_MCP_TOKEN';
const SERVER_NAME = 'cloudharness';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export type ConnectOptions = {
  client: ConnectClient;
  /** Overrides the lane chosen from the instance settings. */
  lane?: ConnectLane;
  /** Overrides the instance origin derived from `API_PUBLIC_HOSTS` (or the gateway URL). */
  url?: string;
  /** `core` (default) lists the curated tool set; `full` lists every tool. */
  toolProfile?: 'core' | 'full';
};

export type ConnectPlan = {
  client: ConnectClient;
  lane: ConnectLane;
  endpoint: string;
  /** The configuration text to paste or the command to run. */
  config: string;
  /** Short follow-up steps; never contains a credential. */
  notes: string[];
};

export class ConnectError extends Error {}

/** OAuth-only clients cannot send a static header; header-only clients cannot complete Access OAuth. */
const SUPPORTED_LANES: Readonly<Record<ConnectClient, readonly ConnectLane[]>> = {
  claude: ['api-key', 'oauth', 'bearer'],
  codex: ['oauth', 'api-key', 'bearer'],
  cursor: ['api-key', 'bearer'],
  gemini: ['api-key', 'bearer'],
  chatgpt: ['oauth']
};

function authModeOf(environment: EnvironmentSource): AuthMode {
  const parsed = AuthModeSchema.safeParse(environment.AUTH_MODE || 'owner-bearer');
  if (!parsed.success) throw new ConnectError(`AUTH_MODE must be one of ${AuthModeSchema.options.join(', ')}`);
  return parsed.data;
}

function defaultLane(client: ConnectClient, environment: EnvironmentSource): ConnectLane {
  const authMode = authModeOf(environment);
  if (authMode === 'owner-bearer') return 'bearer';
  if (authMode === 'oidc') return client === 'chatgpt' || client === 'codex' ? 'oauth' : 'bearer';
  const apiKeys = environment.API_KEY_AUTH_ENABLED === 'true';
  const preferred = SUPPORTED_LANES[client].find((lane) => lane === 'oauth' || (lane === 'api-key' && apiKeys));
  if (!preferred) throw new ConnectError(`${client} needs the API-key gateway on this instance (API_KEY_AUTH_ENABLED=true)`);
  return preferred;
}

/** A credential-free https origin, or http only for a loopback host. */
export function normalizeOrigin(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.includes('://') ? value : `https://${value}`);
  } catch {
    throw new ConnectError('the instance URL is not a valid URL');
  }
  if (parsed.username || parsed.password) throw new ConnectError('the instance URL must not contain credentials');
  if (parsed.search || parsed.hash) throw new ConnectError('the instance URL must not contain a query or fragment');
  const loopback = LOOPBACK.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new ConnectError('the instance URL must use https (http is accepted only for a loopback host)');
  }
  const path = parsed.pathname.replace(/\/+$/u, '').replace(/\/mcp$/u, '');
  return `${parsed.origin}${path}`;
}

function instanceOrigin(lane: ConnectLane, environment: EnvironmentSource): string {
  if (lane === 'api-key') {
    const gateway = environment.API_KEY_GATEWAY_PUBLIC_URL;
    if (!gateway) throw new ConnectError('API_KEY_GATEWAY_PUBLIC_URL is not set; pass --url with the API-key gateway origin');
    return normalizeOrigin(gateway);
  }
  const hosts = (environment.API_PUBLIC_HOSTS ?? '').split(',').map((host) => host.trim()).filter(Boolean);
  const host = hosts.find((entry) => !LOOPBACK.has(entry.replace(/:\d+$/u, '')));
  if (!host) throw new ConnectError('API_PUBLIC_HOSTS names no public host; pass --url with the instance origin');
  return normalizeOrigin(host);
}

const quoteShell = (value: string): string => `'${value.replace(/'/gu, `'\\''`)}'`;
const tomlString = (value: string): string => JSON.stringify(value);

function render(client: ConnectClient, lane: ConnectLane, endpoint: string): Pick<ConnectPlan, 'config' | 'notes'> {
  const header = lane !== 'oauth';
  const tokenNote = lane === 'api-key'
    ? `Create an API key on the Dashboard API keys page and export it on your machine as ${TOKEN_ENV_VAR}; it is never written into this configuration.`
    : `Export the owner bearer token on your machine as ${TOKEN_ENV_VAR}; it is never written into this configuration.`;
  const notes = header ? [tokenNote] : [];
  switch (client) {
    case 'claude': {
      const config = header
        ? `claude mcp add ${SERVER_NAME} --scope user --transport http ${quoteShell(endpoint)} \\\n  --header "Authorization: Bearer $${TOKEN_ENV_VAR}"`
        : `claude mcp add ${SERVER_NAME} --scope user --transport http ${quoteShell(endpoint)}`;
      if (!header) notes.push('Run /mcp in Claude Code and choose Authenticate to complete the browser sign-in.');
      return { config, notes };
    }
    case 'codex': {
      const config = header
        ? `[mcp_servers.${SERVER_NAME}]\nenabled = true\nurl = ${tomlString(endpoint)}\nbearer_token_env_var = ${tomlString(TOKEN_ENV_VAR)}`
        : `mcp_oauth_callback_port = 3118\n\n[mcp_servers.${SERVER_NAME}]\nenabled = true\nurl = ${tomlString(endpoint)}\n[mcp_servers.${SERVER_NAME}.oauth]\ncallback_port = 3118`;
      notes.unshift('Add this to ~/.codex/config.toml.');
      if (!header) notes.push(`Then run: codex mcp login ${SERVER_NAME}`);
      return { config, notes };
    }
    case 'cursor': {
      const config = JSON.stringify({
        mcpServers: { [SERVER_NAME]: { url: endpoint, headers: { Authorization: `Bearer \${env:${TOKEN_ENV_VAR}}` } } }
      }, null, 2);
      notes.unshift('Add this to ~/.cursor/mcp.json (or .cursor/mcp.json in a project).');
      return { config, notes };
    }
    case 'gemini': {
      const config = `gemini mcp add ${SERVER_NAME} --transport http ${quoteShell(endpoint)} \\\n  --header "Authorization: Bearer $${TOKEN_ENV_VAR}"`;
      return { config, notes };
    }
    case 'chatgpt': {
      notes.push(
        'In ChatGPT open Settings, Apps, Create (Developer mode must be on), paste the Server URL above and choose OAuth.',
        'Complete the Cloudflare Access sign-in in the popup.'
      );
      return { config: endpoint, notes };
    }
  }
}

export function planClientConnection(options: ConnectOptions, environment: EnvironmentSource): ConnectPlan {
  const { client } = options;
  if (!CONNECT_CLIENTS.includes(client)) throw new ConnectError(`unknown client; use one of ${CONNECT_CLIENTS.join(', ')}`);
  const lane = options.lane ?? defaultLane(client, environment);
  if (!SUPPORTED_LANES[client].includes(lane)) {
    throw new ConnectError(`${client} does not support the ${lane} lane; use ${SUPPORTED_LANES[client].join(' or ')}`);
  }
  if (lane === 'oauth' && !options.url && authModeOf(environment) === 'owner-bearer') {
    throw new ConnectError('the oauth lane needs AUTH_MODE=cloudflare-access or oidc; pass --url to target another instance');
  }
  const origin = options.url ? normalizeOrigin(options.url) : instanceOrigin(lane, environment);
  const profile = options.toolProfile ?? 'core';
  const endpoint = profile === 'core' ? `${origin}/mcp?profile=core` : `${origin}/mcp`;
  const rendered = render(client, lane, endpoint);
  rendered.notes.push('Install the cloudharness agent skill: npx skills add bestagentkits/cloud-harness-mcp --skill cloudharness --global');
  return { client, lane, endpoint, ...rendered };
}
