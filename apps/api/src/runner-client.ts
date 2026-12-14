import {
  AgentApprovalsRunnerRequestSchema,
  AgentApprovalsRunnerResponseSchema,
  AgentPoliciesRunnerRequestSchema,
  ApprovalFeedRunnerRequestSchema,
  ApprovalFeedRunnerResponseSchema,
  AgentPoliciesRunnerResponseSchema,
  AutomationsRunnerRequestSchema,
  AutomationsRunnerResponseSchema,
  InternalRunnerRequestSchema,
  InternalRunnerResponseSchema,
  McpEventsRunnerRequestSchema,
  McpEventsRunnerResponseSchema,
  MetadataRunnerRequestSchema,
  NotificationsRunnerRequestSchema,
  NotificationsRunnerResponseSchema,
  ApiKeyAuthenticationRequestSchema,
  ApiKeyAuthenticationResponseSchema,
  ApiKeyManagementRequestSchema,
  ApiKeyManagementResponseSchema,
  RUNNER_REQUEST_BUDGET_HEADER,
  RunnerRequestSchema,
  RunnerResponseSchema,
  type ApiConfig,
  type ApiKeyAuthenticationResponse,
  type ApiKeyManagementOperation,
  type ApiKeyManagementResponse,
  type AgentApprovalsRunnerRequest,
  type AgentApprovalsRunnerResponse,
  type AgentPoliciesRunnerRequest,
  type ApprovalFeedRunnerRequest,
  type ApprovalFeedRunnerResponse,
  type AgentPoliciesRunnerResponse,
  type AutomationsRunnerRequest,
  type AutomationsRunnerResponse,
  type InternalRunnerOperation,
  type McpEventsRunnerRequest,
  type McpEventsRunnerResponse,
  type MetadataRunnerOperation,
  type NotificationsRunnerRequest,
  type NotificationsRunnerResponse,
  type RunnerOperation,
  type RunnerPrincipalSelector,
  type RunnerResponse
} from '@cloud-harness/contracts';

export class RunnerClient {
  constructor(private readonly config: ApiConfig) {}

  async call(operation: RunnerOperation, input: Record<string, unknown>, principal: RunnerPrincipalSelector, signal?: AbortSignal): Promise<RunnerResponse> {
    return await this.request('/v1/operations', RunnerRequestSchema.parse({ version: 2, principal, operation, input }), RunnerResponseSchema, signal);
  }

  async callInternal(operation: InternalRunnerOperation | MetadataRunnerOperation, input: Record<string, unknown>, principal: RunnerPrincipalSelector, signal?: AbortSignal): Promise<RunnerResponse> {
    const candidate = { version: 2, principal, operation, input };
    const request = InternalRunnerRequestSchema.safeParse(candidate).success
      ? InternalRunnerRequestSchema.parse(candidate)
      : MetadataRunnerRequestSchema.parse(candidate);
    return await this.request('/v1/internal/dashboard-operations', request, InternalRunnerResponseSchema, signal);
  }

  async closeWorkspaceFenced(workspaceId: string, expectedGeneration: number, principal: RunnerPrincipalSelector, signal?: AbortSignal): Promise<RunnerResponse> {
    return await this.callInternal('workspace_close_fenced', { workspaceId, expectedGeneration }, principal, signal);
  }

  async callApiKeys(operation: ApiKeyManagementOperation, input: Record<string, unknown>, principal: RunnerPrincipalSelector): Promise<ApiKeyManagementResponse> {
    const request = ApiKeyManagementRequestSchema.parse({ version: 1, principal, operation, input });
    return await this.requestJson('/v1/internal/api-keys', request, ApiKeyManagementResponseSchema, () => ({
      ok: false, message: 'Runner is unavailable',
      error: { code: 'UNAVAILABLE', message: 'Runner is unavailable', retryable: true }, truncated: false
    }));
  }

  async authenticateApiKey(apiKey: string): Promise<ApiKeyAuthenticationResponse> {
    const request = ApiKeyAuthenticationRequestSchema.safeParse({ version: 1, apiKey });
    if (!request.success) return { ok: false, error: 'authentication_failed' };
    return await this.requestJson('/v1/internal/api-keys', request.data, ApiKeyAuthenticationResponseSchema, () => ({
      ok: false, error: 'authentication_failed'
    }));
  }

  /** MCP Events subscription and delivery-queue operations; principal scoping travels in the request. */
  async callEvents(request: McpEventsRunnerRequest, signal?: AbortSignal): Promise<McpEventsRunnerResponse> {
    return await this.requestJson('/v1/internal/events', McpEventsRunnerRequestSchema.parse(request), McpEventsRunnerResponseSchema, () => ({
      ok: false, error: { code: 'UNAVAILABLE', message: 'Runner is unavailable' }
    }), signal);
  }

  /** Automation webhook ingest and owner-scoped management; principal scoping travels in the request. */
  async callAutomations(request: AutomationsRunnerRequest, signal?: AbortSignal): Promise<AutomationsRunnerResponse> {
    return await this.requestJson('/v1/internal/automations', AutomationsRunnerRequestSchema.parse(request), AutomationsRunnerResponseSchema, () => ({
      ok: false, error: { code: 'UNAVAILABLE', message: 'Runner is unavailable' }
    }), signal);
  }

  /** Owner-scoped agent execution policies and the gate simulation; principal scoping travels in the request. */
  async callAgentPolicies(request: AgentPoliciesRunnerRequest, signal?: AbortSignal): Promise<AgentPoliciesRunnerResponse> {
    return await this.requestJson('/v1/internal/agent-policies', AgentPoliciesRunnerRequestSchema.parse(request), AgentPoliciesRunnerResponseSchema, () => ({
      ok: false, error: { code: 'UNAVAILABLE', message: 'Runner is unavailable' }
    }), signal);
  }

  /** Owner approvals of held coding workflow steps; principal scoping travels in the request. */
  async callAgentApprovals(request: AgentApprovalsRunnerRequest, signal?: AbortSignal): Promise<AgentApprovalsRunnerResponse> {
    return await this.requestJson('/v1/internal/agent-approvals', AgentApprovalsRunnerRequestSchema.parse(request), AgentApprovalsRunnerResponseSchema, () => ({
      ok: false, error: { code: 'UNAVAILABLE', message: 'Runner is unavailable' }
    }), signal);
  }

  /** The unified owner approval feed; principal scoping travels in the request. */
  async callApprovalFeed(request: ApprovalFeedRunnerRequest, signal?: AbortSignal): Promise<ApprovalFeedRunnerResponse> {
    return await this.requestJson('/v1/internal/approvals', ApprovalFeedRunnerRequestSchema.parse(request), ApprovalFeedRunnerResponseSchema, () => ({
      ok: false, error: { code: 'UNAVAILABLE', message: 'Runner is unavailable' }
    }), signal);
  }

  async callNotifications(request: NotificationsRunnerRequest, signal?: AbortSignal): Promise<NotificationsRunnerResponse> {
    return await this.requestJson('/v1/internal/notifications', NotificationsRunnerRequestSchema.parse(request), NotificationsRunnerResponseSchema, () => ({
      ok: false, error: { code: 'UNAVAILABLE', message: 'Runner is unavailable' }
    }), signal);
  }

  private async request(
    path: string,
    body: unknown,
    schema: typeof RunnerResponseSchema,
    signal?: AbortSignal
  ): Promise<RunnerResponse> {
    return await this.requestJson(path, body, schema, (error) => {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      const message = timedOut ? 'Runner request timed out' : 'Runner is unavailable';
      return { ok: false, message, error: { code: timedOut ? 'TIMEOUT' : 'UNAVAILABLE', message, retryable: true }, truncated: false };
    }, signal);
  }

  private async requestJson<T>(
    path: string,
    body: unknown,
    schema: { parse(value: unknown): T },
    fallback: (error: unknown) => T,
    signal?: AbortSignal
  ): Promise<T> {
    const timeout = AbortSignal.timeout(this.config.requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetch(new URL(path, this.config.runnerUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.runnerToken}`,
          'content-type': 'application/json',
          // How long this request is waited for, so the runner can answer with partial results inside it.
          [RUNNER_REQUEST_BUDGET_HEADER]: String(this.config.requestTimeoutMs)
        },
        body: JSON.stringify(body),
        signal: combined
      });
      const responseBody: unknown = await response.json();
      return schema.parse(responseBody);
    } catch (error) {
      return fallback(error);
    }
  }

  async ready(): Promise<boolean> {
    try {
      const response = await fetch(new URL('/healthz', this.config.runnerUrl), { signal: AbortSignal.timeout(2_000) });
      return response.ok;
    } catch { return false; }
  }
}
