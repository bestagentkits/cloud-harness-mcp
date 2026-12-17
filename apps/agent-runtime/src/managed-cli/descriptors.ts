import type { StartRecord } from '../protocol-schemas.js';
import { claudeCodeEventTranslator, codexEventTranslator, type CliEventTranslator } from './cli-events.js';

/**
 * Where the opt-in agent image build installs the pinned CLIs (`docker/agent.Dockerfile`). It must
 * stay identical to `MANAGED_CLI_BIN_DIR` in apps/runner/src/managed-cli-runtime-adapter.ts.
 */
export const MANAGED_CLI_BIN_DIR = '/opt/managed-cli-runtimes/node_modules/.bin';

export type ManagedCliKind = 'codex' | 'claude-code';

/** The name the harness tool bridge is registered under in the CLI's MCP configuration. */
export const TOOL_SERVER_NAME = 'cloudharness';

/** What the driver prepared for one run, which a descriptor turns into the CLI invocation. */
export interface CliLaunchContext {
  readonly start: StartRecord;
  /** Base URL of the in-container relay to the Model Gateway, with no trailing slash. */
  readonly relayBaseUrl: string;
  /** A per-run key the relay requires; it is not a provider key and not the gateway lease. */
  readonly relayKey: string;
  /** The command and arguments that start the harness MCP tool bridge. */
  readonly toolServer: { readonly command: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> };
  /** An empty, run-private working directory; the workspace is reached only through the tool bridge. */
  readonly workDir: string;
  /** A run-private home for the CLI's own configuration and caches. */
  readonly homeDir: string;
}

export interface CliLaunch {
  readonly command: string;
  readonly args: readonly string[];
  /** The child's whole environment; nothing of the agent container's environment is inherited. */
  readonly env: Readonly<Record<string, string>>;
  /** Written to the CLI's standard input and closed: the prompt, never on the command line. */
  readonly stdin: string;
  /** Files written before the CLI starts, inside the run's home directory. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}

export interface ManagedCliDescriptor {
  readonly kind: ManagedCliKind;
  readonly displayName: string;
  /** The Model Gateway route the relay forwards, or undefined when the gateway has none for this CLI. */
  readonly gatewayPath: '/v1/responses' | '/v1/messages' | undefined;
  /** The model API the start record must name. */
  readonly modelApi: StartRecord['model']['api'] | undefined;
  launch(context: CliLaunchContext): CliLaunch;
  /** `nativeLogin`: the run is on the owner's own subscription login, so usage-limit events are read. */
  translator(options?: { readonly nativeLogin: boolean }): CliEventTranslator;
}

export const BASE_ENV = Object.freeze({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  NO_COLOR: '1',
  CI: '1'
});

/**
 * The Codex CLI features the driver turns off: its own shell, exec, image, browser, computer and
 * app tools. Feature names change between releases, and an unknown name would silently leave a
 * tool on, so the list is pinned to the manifest range it was checked against. The agent image
 * build (`docker/verify-managed-cli-runtimes.mjs`) fails when the installed CLI does not know a
 * name or still exposes such a tool; a unit test fails when the manifest range moves without
 * this range moving with it.
 */
export const CODEX_DISABLED_FEATURES = Object.freeze(['shell_tool', 'unified_exec', 'view_image', 'browser_use', 'computer_use', 'apps'] as const);
export const CODEX_DISABLED_FEATURES_CHECKED_FOR = Object.freeze({ min: '0.178.0', maxExclusive: '0.179.0' });
/** Tool names a Codex model request must not offer once the features above are off. */
export const CODEX_FORBIDDEN_TOOL_PATTERN = /shell|exec|apply_patch|patch|web_search|browser|computer|view_image|image_gen/iu;

/** A TOML basic string; JSON string escaping is a subset TOML accepts for the values used here. */
function toml(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map(toml).join(', ')}]`;
}

function tomlTable(values: Readonly<Record<string, string>>): string {
  return `{ ${Object.entries(values).map(([key, value]) => `${key} = ${toml(value)}`).join(', ')} }`;
}

/**
 * Codex CLI in API-key mode: its only model provider is the in-container relay to the Model
 * Gateway on the Responses API, and its built-in shell, image and browser tools are turned off, so
 * the workspace is reached only through the harness tools. Its sandbox is read-only and its
 * approval policy never asks, because nothing can answer a prompt in a noninteractive run.
 */
const codex: ManagedCliDescriptor = {
  kind: 'codex',
  displayName: 'Codex CLI',
  gatewayPath: '/v1/responses',
  modelApi: 'openai-responses',
  launch(context) {
    const { start } = context;
    const args = [
      'exec', '--json', '--color', 'never', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
      '--sandbox', 'read-only', '--cd', context.workDir, '--model', start.model.id,
      ...CODEX_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
      '-c', `model_provider=${toml('cloudharness')}`,
      '-c', `model_providers.cloudharness.name=${toml('Cloud Harness Model Gateway')}`,
      '-c', `model_providers.cloudharness.base_url=${toml(`${context.relayBaseUrl}/v1`)}`,
      '-c', `model_providers.cloudharness.wire_api=${toml('responses')}`,
      '-c', `model_providers.cloudharness.env_key=${toml('CLOUD_HARNESS_RELAY_KEY')}`,
      '-c', `approval_policy=${toml('never')}`,
      '-c', `web_search=${toml('disabled')}`,
      '-c', `mcp_servers.${TOOL_SERVER_NAME}.command=${toml(context.toolServer.command)}`,
      '-c', `mcp_servers.${TOOL_SERVER_NAME}.args=${tomlArray(context.toolServer.args)}`,
      '-c', `mcp_servers.${TOOL_SERVER_NAME}.env=${tomlTable(context.toolServer.env)}`,
      '-c', `mcp_servers.${TOOL_SERVER_NAME}.tool_timeout_sec=${Math.ceil(start.limits.deadlineMs / 1_000)}`,
      ...(start.model.thinkingLevel ? ['-c', `model_reasoning_effort=${toml(start.model.thinkingLevel)}`] : []),
      '-'
    ];
    return {
      command: `${MANAGED_CLI_BIN_DIR}/codex`,
      args,
      env: { ...BASE_ENV, HOME: context.homeDir, CODEX_HOME: context.homeDir, CLOUD_HARNESS_RELAY_KEY: context.relayKey },
      stdin: start.prompt,
      files: []
    };
  },
  translator: codexEventTranslator
};

/**
 * The Claude Code flags that leave the model only the harness tools: `--tools ""` turns every
 * built-in tool off (shell, file, web, notebook, task), `--strict-mcp-config` ignores every MCP
 * server but the harness bridge, and `--allowedTools` admits only the bridge's tools. Flag
 * behaviour changes between releases, so the set is pinned to the manifest range it was checked
 * against: the agent image build (`docker/verify-managed-cli-runtimes.mjs`) runs the installed CLI
 * with these exact arguments against a loopback stub and fails when the model is offered any other
 * tool, and a unit test fails when the manifest range moves without this range moving with it.
 */
export const CLAUDE_CODE_TOOL_LOCKDOWN_CHECKED_FOR = Object.freeze({ min: '2.1.348', maxExclusive: '2.2.0' });
/** The only tool names a Claude Code model request may offer: the harness bridge's MCP tools. */
export const CLAUDE_CODE_ALLOWED_TOOL_PATTERN = new RegExp(`^mcp__${TOOL_SERVER_NAME}__[A-Za-z0-9_-]+$`, 'u');

/**
 * Claude Code in API-key mode: its only model endpoint is the in-container relay to the Model
 * Gateway's Anthropic Messages route, its built-in tools are off, the harness tool bridge is its
 * only MCP server, and only that server's tools are allowed. Nonessential traffic (telemetry,
 * update and error reporting) is off, so the relay is the only network peer it needs.
 */
const claudeCode: ManagedCliDescriptor = {
  kind: 'claude-code',
  displayName: 'Claude Code',
  gatewayPath: '/v1/messages',
  modelApi: 'anthropic-messages',
  launch(context) {
    const { start } = context;
    const mcpConfig = `${context.homeDir}/mcp.json`;
    return {
      command: `${MANAGED_CLI_BIN_DIR}/claude`,
      args: [
        '--print', '--output-format', 'stream-json', '--verbose', '--input-format', 'text',
        '--tools', '', '--mcp-config', mcpConfig, '--strict-mcp-config',
        '--allowedTools', `mcp__${TOOL_SERVER_NAME}`, '--no-session-persistence', '--model', start.model.id
      ],
      env: {
        ...BASE_ENV,
        HOME: context.homeDir,
        CLAUDE_CONFIG_DIR: context.homeDir,
        ANTHROPIC_BASE_URL: context.relayBaseUrl,
        ANTHROPIC_API_KEY: context.relayKey,
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        // Deferred tool loading adds a placeholder tool and, for some models, a provider-run search tool.
        ENABLE_TOOL_SEARCH: 'false'
      },
      stdin: start.prompt,
      files: [{
        path: mcpConfig,
        content: JSON.stringify({
          mcpServers: { [TOOL_SERVER_NAME]: { type: 'stdio', command: context.toolServer.command, args: context.toolServer.args, env: context.toolServer.env } }
        })
      }]
    };
  },
  translator: claudeCodeEventTranslator
};

export const MANAGED_CLI_DESCRIPTORS: Readonly<Record<ManagedCliKind, ManagedCliDescriptor>> = Object.freeze({ codex, 'claude-code': claudeCode });

export function isManagedCliKind(value: unknown): value is ManagedCliKind {
  return value === 'codex' || value === 'claude-code';
}
