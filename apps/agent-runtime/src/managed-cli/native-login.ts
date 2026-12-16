import { join, relative, isAbsolute } from 'node:path';
import type { StartRecord } from '../protocol-schemas.js';
import { BASE_ENV, CODEX_DISABLED_FEATURES, MANAGED_CLI_BIN_DIR, TOOL_SERVER_NAME, type CliLaunch, type ManagedCliKind } from './descriptors.js';

/**
 * Native subscription login (ADR 0016 section 1a): the runner mounted this connection's own
 * credential home into the agent container and gave it an egress proxy that reaches only the
 * provider's hosts. The CLI authenticates itself from that home and never sees the Model Gateway.
 */
export interface NativeLoginOptions {
  /** The mounted credential home; the CLI keeps and refreshes its login there. */
  readonly homeDir: string;
  /** The per-agent provider egress proxy, the container's only route out. */
  readonly proxyUrl: string;
}

export interface NativeLaunchContext {
  readonly start: StartRecord;
  readonly toolServer: { readonly command: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> };
  /** An empty, run-private working directory. */
  readonly workDir: string;
  /** A run-private home for everything that is not the login: caches, and the run's own files. */
  readonly runHome: string;
  readonly native: NativeLoginOptions;
}

function toml(value: string): string {
  return JSON.stringify(value);
}

function proxyEnv(proxyUrl: string): Record<string, string> {
  return { HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' };
}

/**
 * Whether a path sits inside the mounted credential home. A run writes nothing there itself: its
 * configuration travels on the command line or in the run-private home, so a run cannot leave a
 * file behind that a later run of the same connection would load.
 */
export function insideNativeHome(nativeHome: string, path: string): boolean {
  const fromHome = relative(nativeHome, path);
  return fromHome === '' || (!fromHome.startsWith('..') && !isAbsolute(fromHome));
}

/**
 * The CLI invocation for a native-login run. It keeps every restriction of API-key mode (built-in
 * tools off, only the harness tool bridge, no approval prompts) and only swaps where the model and
 * the login come from. Codex is told to keep its login in a file in the mounted home, never an OS
 * keyring the container does not have, and to ignore any user configuration found there.
 */
export function nativeCliLaunch(kind: ManagedCliKind, context: NativeLaunchContext): CliLaunch {
  const { start, native } = context;
  if (kind === 'codex') {
    return {
      command: `${MANAGED_CLI_BIN_DIR}/codex`,
      args: [
        'exec', '--json', '--color', 'never', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
        '--sandbox', 'read-only', '--cd', context.workDir, '--model', start.model.id,
        ...CODEX_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
        '-c', `cli_auth_credentials_store=${toml('file')}`,
        '-c', `approval_policy=${toml('never')}`,
        '-c', `web_search=${toml('disabled')}`,
        '-c', `mcp_servers.${TOOL_SERVER_NAME}.command=${toml(context.toolServer.command)}`,
        '-c', `mcp_servers.${TOOL_SERVER_NAME}.args=${JSON.stringify(context.toolServer.args)}`,
        '-c', `mcp_servers.${TOOL_SERVER_NAME}.env={ ${Object.entries(context.toolServer.env).map(([key, value]) => `${key} = ${toml(value)}`).join(', ')} }`,
        '-c', `mcp_servers.${TOOL_SERVER_NAME}.tool_timeout_sec=${Math.ceil(start.limits.deadlineMs / 1_000)}`,
        ...(start.model.thinkingLevel ? ['-c', `model_reasoning_effort=${toml(start.model.thinkingLevel)}`] : []),
        '-'
      ],
      env: { ...BASE_ENV, ...proxyEnv(native.proxyUrl), HOME: context.runHome, CODEX_HOME: native.homeDir },
      stdin: start.prompt,
      files: []
    };
  }
  const mcpConfig = join(context.runHome, 'mcp.json');
  return {
    command: `${MANAGED_CLI_BIN_DIR}/claude`,
    args: [
      '--print', '--output-format', 'stream-json', '--verbose', '--input-format', 'text',
      '--tools', '', '--mcp-config', mcpConfig, '--strict-mcp-config',
      '--allowedTools', `mcp__${TOOL_SERVER_NAME}`, '--no-session-persistence', '--model', start.model.id
    ],
    env: {
      ...BASE_ENV,
      ...proxyEnv(native.proxyUrl),
      HOME: context.runHome,
      CLAUDE_CONFIG_DIR: native.homeDir,
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
    },
    stdin: start.prompt,
    files: [{
      path: mcpConfig,
      content: JSON.stringify({
        mcpServers: { [TOOL_SERVER_NAME]: { type: 'stdio', command: context.toolServer.command, args: context.toolServer.args, env: context.toolServer.env } }
      })
    }]
  };
}
