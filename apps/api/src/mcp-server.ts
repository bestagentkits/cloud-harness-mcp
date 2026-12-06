import { McpServer, type AuthInfo, type CallToolResult, type McpRequestContext } from '@modelcontextprotocol/server';
import {
  APP_TOOL_SPECS,
  AUTOMATION_TOOL_SPECS,
  ApiKeyIdSchema,
  TOOL_SPECS,
  ToolResultSchema,
  WorkspaceIdSchema,
  type RunnerOperation,
  type RunnerPrincipalSelector,
  type RunnerResponse,
  type ToolResult,
  type ToolSpec,
  type WorkspaceId
} from '@cloud-harness/contracts';
import { principalFromAuthInfo } from './auth.js';
import { RunnerClient } from './runner-client.js';
import type { OperationBackend, SkillsExtensionOperation } from './operation-backend.js';
import { formatToolResultText } from './mcp-response-text.js';
import { withRemediation, type RemediationContext } from './mcp-remediation.js';
import { registerSkillsExtension, supportsSkillsExtension } from './skills-extension.js';
import { registerEventsExtension, type EventsBackend } from './events/events-extension.js';
import type { WebhookSender } from './events/webhook-sender.js';
import { callAutomationTool, type AutomationsBackend } from './automations/automation-tools.js';
import { callAppTool, registerAppResources } from './mcp-apps/app-tools.js';
import { appResources } from './mcp-apps/workspace-explorer-resource.js';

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
    surface: SurfaceOptions = {}
  ) {
    this.dashboard = surface.dashboard === true;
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

  const server = new McpServer(
    { name: 'cloud-harness-mcp', version: '2.7.0-beta.15' },
    { instructions }
  );

  const dashboard = backend.dashboard === true;
  for (const spec of TOOL_SPECS) {
    registerSpecTool(server, spec, dashboard, async (input, signal) => await backend.call(spec.name, input, signal));
  }
  const automations = backend.automations;
  if (automations) {
    for (const spec of AUTOMATION_TOOL_SPECS) {
      registerSpecTool(server, spec, dashboard, async (input, signal) => await callAutomationTool(automations, spec, input, signal));
    }
  }
  if (backend.apps) {
    for (const spec of APP_TOOL_SPECS) {
      registerSpecTool(server, spec, dashboard, async (input, signal) => await callAppTool(backend, spec, input, signal), { ui: { resourceUri: spec.resourceUri } });
    }
  }
  if (supportsSkillsExtension(backend)) registerSkillsExtension(server, backend, backend.apps ? appResources : undefined);
  else if (backend.apps) registerAppResources(server);
  if (backend.events) registerEventsExtension(server, backend.events);
  return server;
}

function registerSpecTool(
  server: McpServer,
  spec: Omit<ToolSpec, 'name'> & { name: string },
  dashboard: boolean,
  call: (input: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult>,
  meta?: Record<string, unknown>
): void {
  server.registerTool(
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
    client, principalFromAuthInfo(context.authInfo), undefined, eventsFor(context.authInfo, events), automationsFor(context.authInfo, automations), surface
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
      client, principalFromAuthInfo(context.authInfo), workspaceId.data, eventsFor(context.authInfo, events), automationsFor(context.authInfo, automations), surface
    ));
  };
}
