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
    return await this.requestJson(path, body, schema, (error) => runnerFailure(error), signal);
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
    let response: Response;
    try {
      response = await fetch(new URL(path, this.config.runnerUrl), {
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
    } catch (error) {
      return fallback(new RunnerTransportError(transportKind(error, signal), error));
    }
    let responseBody: unknown;
    try {
      responseBody = await response.json();
    } catch (error) {
      // A body that is not JSON came from something in front of the runner; a body that stopped
      // mid-read (undici "terminated") means the runner answered, so the operation ran.
      const kind = timedOut(error) ? 'timeout' : callerCancelled(signal) ? 'cancelled' : error instanceof SyntaxError ? 'bad_gateway' : 'connection_lost';
      return fallback(new RunnerTransportError(kind, error, response.status, retryAfterMs(response)));
    }
    try {
      return schema.parse(responseBody);
    } catch (error) {
      return fallback(new RunnerTransportError(unparsedKind(response.status), error, response.status, retryAfterMs(response)));
    }
  }

  async ready(): Promise<boolean> {
    try {
      const response = await fetch(new URL('/healthz', this.config.runnerUrl), { signal: AbortSignal.timeout(2_000) });
      return response.ok;
    } catch { return false; }
  }
}

/** Why an API-to-runner request produced no usable answer. */
export type RunnerTransportKind =
  | 'refused' | 'connection_lost' | 'timeout' | 'cancelled' | 'bad_gateway' | 'contract_mismatch' | 'unauthorized';

export class RunnerTransportError extends Error {
  constructor(
    readonly kind: RunnerTransportKind,
    override readonly cause?: unknown,
    readonly status?: number,
    readonly retryAfterMs?: number
  ) {
    super(`Runner request failed: ${kind}`);
    this.name = 'RunnerTransportError';
  }
}

/** How long a caller waits before retrying a transient runner failure that sent no Retry-After. */
export const RUNNER_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

const REFUSED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function timedOut(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

function callerCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function transportKind(error: unknown, signal: AbortSignal | undefined): RunnerTransportKind {
  if (timedOut(error)) return 'timeout';
  if (callerCancelled(signal)) return 'cancelled';
  const cause = error instanceof Error ? (error as Error & { cause?: { code?: unknown } }).cause : undefined;
  const code = typeof cause?.code === 'string' ? cause.code : undefined;
  return code && REFUSED_CODES.has(code) ? 'refused' : 'connection_lost';
}

// A JSON answer outside the runner contract: the runner refusing the API's token (a persistent
// misconfiguration), a version skew on success, or an error page from something in front of it.
function unparsedKind(status: number): RunnerTransportKind {
  if (status === 401 || status === 403) return 'unauthorized';
  return status >= 200 && status < 300 ? 'contract_mismatch' : 'bad_gateway';
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header || !/^\d+$/.test(header.trim())) return undefined;
  return Math.min(Number(header.trim()) * 1_000, MAX_RETRY_AFTER_MS);
}

/**
 * A typed result for a runner request that produced no usable answer. Only failures that a later
 * attempt can fix are retryable, and they carry retryAfterMs. A response that is well-formed HTTP
 * but does not match the runner contract is an API/runner version skew, never a runner outage.
 */
export function runnerFailure(error: unknown): RunnerResponse {
  const failure = error instanceof RunnerTransportError ? error : new RunnerTransportError('connection_lost', error);
  const retryAfter = failure.retryAfterMs ?? RUNNER_RETRY_AFTER_MS;
  const result = (code: 'UNAVAILABLE' | 'TIMEOUT' | 'CANCELLED' | 'INTERNAL_ERROR', message: string, retryable: boolean): RunnerResponse => ({
    ok: false, message, truncated: false,
    error: { code, message, retryable, ...(retryable ? { retryAfterMs: retryAfter } : {}) }
  });
  switch (failure.kind) {
    case 'refused':
      return result('UNAVAILABLE', 'Runner is unavailable: the connection was refused, so the request was not delivered', true);
    case 'connection_lost':
      return result('UNAVAILABLE', 'Runner is unavailable: the connection closed before an answer; a mutation may have been applied, so re-read its state before retrying it', true);
    case 'timeout':
      return result('TIMEOUT', 'Runner request timed out', true);
    case 'cancelled':
      return result('CANCELLED', 'Runner request was cancelled by the caller', false);
    case 'bad_gateway':
      return result('UNAVAILABLE', `Runner is unavailable: HTTP ${failure.status ?? 'error'} without a runner answer`, true);
    case 'unauthorized':
      return result('INTERNAL_ERROR', 'Runner refused the API credential (the API and runner tokens differ)', false);
    case 'contract_mismatch':
      return result('INTERNAL_ERROR', 'Runner response does not match the API contract (API and runner versions differ)', false);
  }
}
