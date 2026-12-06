import { McpServer, type AuthInfo, type CallToolResult, type McpRequestContext, type RegisteredTool } from '@modelcontextprotocol/server';
import {
  APP_TOOL_SPECS,
  AUTOMATION_TOOL_SPECS,
  ApiKeyIdSchema,
  CORE_PROFILE_TOOL_NAMES,
  TOOLS_DISCOVER_SPEC,
  TOOL_SPECS,
  ToolsDiscoverInputSchema,
  ToolResultSchema,
  WorkspaceIdSchema,
  type RunnerOperation,
  type RunnerPrincipalSelector,
  type RunnerResponse,
  type ToolResult,
  type McpToolProfile,
  type ToolSpec,
  type WorkspaceId
} from '@cloud-harness/contracts';
import { discoverTools, presentToolSubset, toolProfileFrom, type ToolCatalogEntry } from './mcp-tool-profiles.js';
import { principalFromAuthInfo } from './auth.js';
import { RunnerClient } from './runner-client.js';
import type { OperationBackend, SkillsExtensionOperation } from './operation-backend.js';
import { formatToolResultText } from './mcp-response-text.js';
import { dashboardLinksFor, withRemediation, type RemediationContext } from './mcp-remediation.js';
import { registerSkillsExtension, supportsSkillsExtension } from './skills-extension.js';
import { registerEventsExtension, type EventsBackend } from './events/events-extension.js';
import type { WebhookSender } from './events/webhook-sender.js';
import { callAutomationTool, type AutomationsBackend } from './automations/automation-tools.js';
import { callAppTool, registerAppResources } from './mcp-apps/app-tools.js';
import { appResources } from './mcp-apps/workspace-explorer-resource.js';
import { contextResources } from './mcp-context-resources.js';
import { registerPrompts } from './mcp-prompts.js';

/** MCP Events wiring; absent (no `events` capability) unless the API runs its delivery egress. */
export type EventsOptions = { sender: WebhookSender };
/**
 * Automation management tools; absent (no automation tools) on backends without the runner's
 * automations channel. When the instance has automations off the tools stay listed and answer
 * UNAVAILABLE.
 */
export type AutomationsOptions = { enabled: boolean };
/** Request-independent facts about the serving instance. */
export type SurfaceOptions = {
  /** The instance serves the operator Dashboard, so remediation may link to it. */
  dashboard?: boolean;
};
/** Per-request presentation choices, taken from the server-side request context. */
export type BackendOptions = SurfaceOptions & {
  /** What `tools/list` presents; never changes what a call may do. */
  toolProfile?: McpToolProfile;
};

/**
 * Every tool result leaves through here, so a failed result gains its structured remediation in one
 * place. The remediation is derived from the error code and server-side context only.
 */
export function resultToMcp(result: ToolResult, context: RemediationContext = {}): CallToolResult {
  const enriched = withRemediation(result, context);
  return {
    content: [{ type: 'text', text: formatToolResultText(enriched) }],
    structuredContent: enriched,
    isError: !enriched.ok
  };
}

export class RunnerOperationBackend implements OperationBackend {
  /**
   * `skillsWorkspaceId` binds the Skills extension to one workspace. It comes only from the
   * workspace-bound endpoint's URL path and is applied after the request input, so no client
   * parameter can override it. The runner reauthorizes the binding on every call.
   */
  constructor(
    private readonly client: RunnerClient,
    private readonly principal?: RunnerPrincipalSelector,
    private readonly skillsWorkspaceId?: WorkspaceId,
    eventsOptions?: EventsOptions & { apiKeyId?: string | undefined },
    automationsOptions?: AutomationsOptions & { scopes: readonly string[] },
    options: BackendOptions = {}
  ) {
    this.dashboard = options.dashboard === true;
    this.toolProfile = options.toolProfile ?? 'full';
    if (automationsOptions) {
      this.automations = {
        principal: this.principal,
        scopes: automationsOptions.scopes,
        enabled: automationsOptions.enabled,
        callAutomations: async (request, signal) => await client.callAutomations(request, signal)
      };
    }
    if (eventsOptions) {
      const principal = this.principal;
      this.events = {
        sender: eventsOptions.sender,
        authenticated: principal !== undefined,
        apiKeyId: eventsOptions.apiKeyId,
        call: async (operation, input, signal) => {
          if (!principal) return { ok: false, error: { code: 'FORBIDDEN', message: 'Authentication context unavailable' } };
          return await client.callEvents({ version: 1, principal, operation, input } as Parameters<RunnerClient['callEvents']>[0], signal);
        }
      };
    }
  }

  readonly events?: EventsBackend;
  readonly automations?: AutomationsBackend;
  readonly apps = true;
  readonly dashboard: boolean;
  readonly toolProfile: McpToolProfile;

  get boundWorkspaceId(): WorkspaceId | undefined {
    return this.skillsWorkspaceId;
  }

  async call(operation: RunnerOperation, input: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    if (!this.principal) return unauthenticated();
    return await this.client.call(operation, input, this.principal, signal);
  }

  async callSkillsExtension(operation: SkillsExtensionOperation, input: Record<string, unknown>, signal?: AbortSignal): Promise<RunnerResponse> {
    if (!this.principal) return unauthenticated();
    const scoped: Record<string, unknown> = { ...input };
    delete scoped.workspaceId;
    if (this.skillsWorkspaceId !== undefined) scoped.workspaceId = this.skillsWorkspaceId;
    return await this.client.callInternal(operation, scoped, this.principal, signal);
  }
}

function unauthenticated(): RunnerResponse {
  return {
    ok: false,
    message: 'Authentication context unavailable',
    error: { code: 'AUTHENTICATION_FAILED', message: 'Authentication context unavailable', retryable: false },
    truncated: false
  };
}

const CORE_PROFILE_INSTRUCTIONS = ' This session lists a core tool set. Call tools_discover to find other tools (skills, git, GitHub, '
  + 'memory, packages, and more); every tool it returns is callable by name.';

const DEFAULT_INSTRUCTIONS = 'Open an owner-bound workspace first, pass its opaque workspaceId to later tools, and close it when finished. '
  + 'Before planning work, call skills_list and read the matching skill with skills_read; skills that ship a script are run through skills_run with the digest that skills_list returned.';

export function createCloudHarnessServer(
  backendOrClient: OperationBackend | RunnerClient,
  principalOrInstructions?: RunnerPrincipalSelector | string,
  maybeInstructions?: string
): McpServer {
  let backend: OperationBackend;
  let instructions = DEFAULT_INSTRUCTIONS;

  if (backendOrClient instanceof RunnerClient) {
    const principal = typeof principalOrInstructions === 'object' && principalOrInstructions !== null ? principalOrInstructions : undefined;
    instructions = typeof maybeInstructions === 'string' ? maybeInstructions : (typeof principalOrInstructions === 'string' ? principalOrInstructions : DEFAULT_INSTRUCTIONS);
    backend = new RunnerOperationBackend(backendOrClient, principal);
  } else {
    backend = backendOrClient;
    instructions = typeof principalOrInstructions === 'string' ? principalOrInstructions : (backend.getInstructions?.() ?? DEFAULT_INSTRUCTIONS);
  }

  const profile = backend.toolProfile ?? 'full';
  const server = new McpServer(
    { name: 'cloud-harness-mcp', version: '2.7.0-beta.17' },
    { instructions: profile === 'core' ? instructions + CORE_PROFILE_INSTRUCTIONS : instructions }
  );

  const dashboard = backend.dashboard === true;
  const registered = new Map<string, RegisteredTool>();
  const catalog: ToolCatalogEntry[] = [];
  const add = (spec: { name: string; title: string; description: string }, tool: RegisteredTool, available = true): void => {
    registered.set(spec.name, tool);
    catalog.push({ name: spec.name, title: spec.title, description: spec.description, available });
  };
  for (const spec of TOOL_SPECS) {
    add(spec, registerSpecTool(server, spec, dashboard, async (input, signal) => await backend.call(spec.name, input, signal)));
  }
  const automations = backend.automations;
  if (automations) {
    for (const spec of AUTOMATION_TOOL_SPECS) {
      // Listed in full whatever the scopes or switch, as before; discovery offers only callable ones.
      const available = automations.enabled && automations.scopes.includes(spec.requiredScope);
      add(spec, registerSpecTool(server, spec, dashboard, async (input, signal) => await callAutomationTool(automations, spec, input, signal)), available);
    }
  }
  if (backend.apps) {
    for (const spec of APP_TOOL_SPECS) {
      add(spec, registerSpecTool(server, spec, dashboard, async (input, signal) => await callAppTool(backend, spec, input, signal), { ui: { resourceUri: spec.resourceUri } }));
    }
  }
  if (profile === 'core') {
    // Only the core profile registers tools_discover, so the full profile's tools/list is unchanged.
    const listed = new Set(CORE_PROFILE_TOOL_NAMES);
    registered.set(TOOLS_DISCOVER_SPEC.name, registerSpecTool(server, TOOLS_DISCOVER_SPEC, dashboard, async (input) => {
      return discoverTools(catalog, listed, profile, ToolsDiscoverInputSchema.parse(input));
    }));
    presentToolSubset(server, registered, CORE_PROFILE_TOOL_NAMES);
  }
  // Context resources and prompts ride on the servers that already serve resources (the runner-backed
  // ones). The local backends advertise neither: they serve no resources, and every prompt starts with
  // workspace_open, which local mode refuses. Both read and suggest only through the session's own
  // tool path.
  if (supportsSkillsExtension(backend) || backend.apps) {
    const context = contextResources(backend);
    if (supportsSkillsExtension(backend)) registerSkillsExtension(server, backend, backend.apps ? appResources : undefined, context);
    else registerAppResources(server, context);
    registerPrompts(server);
  }
  if (backend.events) registerEventsExtension(server, backend.events);
  return server;
}

function registerSpecTool(
  server: McpServer,
  spec: Omit<ToolSpec, 'name'> & { name: string },
  dashboard: boolean,
  call: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>,
  meta?: Record<string, unknown>
): RegisteredTool {
  return server.registerTool(
    spec.name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      outputSchema: ToolResultSchema,
      annotations: {
        readOnlyHint: spec.readOnly,
        destructiveHint: spec.destructive,
        idempotentHint: spec.idempotent,
        openWorldHint: spec.openWorld
      },
      ...(meta ? { _meta: meta } : {})
    },
    async (input, context) => {
      const args = input as Record<string, unknown>;
      return resultToMcp(await call(args, context.mcpReq.signal), { toolName: spec.name, input: args, dashboard });
    }
  );
}

/** Managed API key behind the request, set only by the API-key authentication lane. */
function eventsFor(authInfo: AuthInfo | undefined, events: EventsOptions | undefined): (EventsOptions & { apiKeyId?: string }) | undefined {
  if (!events) return undefined;
  const apiKeyId = ApiKeyIdSchema.safeParse(authInfo?.extra?.apiKeyId);
  return apiKeyId.success ? { ...events, apiKeyId: apiKeyId.data } : events;
}

/** Scopes come only from the server-side authentication context, never from tool input. */
function automationsFor(authInfo: AuthInfo | undefined, automations: AutomationsOptions | undefined): (AutomationsOptions & { scopes: readonly string[] }) | undefined {
  return automations ? { ...automations, scopes: authInfo?.scopes ?? [] } : undefined;
}

export function createCloudHarnessServerFactory(
  client: RunnerClient, events?: EventsOptions, automations?: AutomationsOptions, surface: SurfaceOptions = {}
): (context: McpRequestContext) => McpServer {
  return (context) => createCloudHarnessServer(new RunnerOperationBackend(
    client, principalFromAuthInfo(context.authInfo), undefined, eventsFor(context.authInfo, events), automationsFor(context.authInfo, automations),
    { ...surface, dashboard: dashboardLinksFor(surface.dashboard, context.authInfo), toolProfile: toolProfileFrom(context.authInfo) }
  ));
}

/**
 * The workspace binding travels with the request's server-side authentication context: the API
 * sets it from the validated URL path after authentication, and clients cannot reach `authInfo`.
 * Each request carries its own copy, so concurrent requests never share a binding.
 */
const WORKSPACE_BINDING_KEY = 'cloudHarnessSkillsWorkspace';

export function bindWorkspace(authInfo: AuthInfo, workspaceId: WorkspaceId): AuthInfo {
  return { ...authInfo, extra: { ...authInfo.extra, [WORKSPACE_BINDING_KEY]: workspaceId } };
}

/**
 * Serves the same tools as the unbound endpoint, with the Skills extension bound to the workspace
 * named by the endpoint path. A request without a valid binding fails closed instead of falling
 * back to the unbound skill set.
 */
export function createWorkspaceBoundServerFactory(
  client: RunnerClient, events?: EventsOptions, automations?: AutomationsOptions, surface: SurfaceOptions = {}
): (context: McpRequestContext) => McpServer {
  return (context) => {
    const workspaceId = WorkspaceIdSchema.safeParse(context.authInfo?.extra?.[WORKSPACE_BINDING_KEY]);
    if (!workspaceId.success) throw new Error('Workspace binding unavailable');
    return createCloudHarnessServer(new RunnerOperationBackend(
      client, principalFromAuthInfo(context.authInfo), workspaceId.data, eventsFor(context.authInfo, events), automationsFor(context.authInfo, automations),
      { ...surface, dashboard: dashboardLinksFor(surface.dashboard, context.authInfo), toolProfile: toolProfileFrom(context.authInfo) }
    ));
  };
}
