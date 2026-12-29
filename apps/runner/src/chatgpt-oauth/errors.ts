/**
 * Every failure of the ChatGPT plan lane. Messages are written here, never copied from a provider
 * response, so a token or an account detail echoed upstream cannot reach output or logs.
 */
export type ChatGptPlanErrorCode =
  | 'not_eligible'
  | 'not_connected'
  | 'reauthorization_required'
  | 'authorization_denied'
  | 'authorization_invalid'
  | 'authorization_expired'
  | 'authorization_replayed'
  | 'scope_not_granted'
  | 'identity_invalid'
  | 'unsupported_request'
  | 'provider_unauthorized'
  | 'provider_forbidden'
  | 'quota_exceeded'
  | 'provider_unavailable'
  | 'provider_error'
  | 'response_failed'
  | 'stream_interrupted';

export class ChatGptPlanError extends Error {
  readonly status: number | undefined;
  /** The provider's machine-readable code, when it sent a well-formed one. */
  readonly providerCode: string | undefined;
  readonly requestId: string | undefined;

  constructor(
    readonly code: ChatGptPlanErrorCode,
    message: string,
    details: { status?: number | undefined; providerCode?: string | undefined; requestId?: string | undefined } = {}
  ) {
    super(message);
    this.name = 'ChatGptPlanError';
    this.status = details.status;
    this.providerCode = details.providerCode;
    this.requestId = details.requestId;
  }
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9_.:-]{1,128}$/u;

export function safeIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_IDENTIFIER.test(value) ? value : undefined;
}

/**
 * Recovery per https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery.
 * Nothing here retries or falls back to another billing path.
 */
export function classifyProviderFailure(input: {
  status?: number | undefined;
  providerCode?: unknown;
  requestId?: string | undefined;
  streamed?: boolean;
}): ChatGptPlanError {
  const providerCode = safeIdentifier(input.providerCode);
  const details = { status: input.status, providerCode, requestId: input.requestId };
  if (providerCode === 'subscription_sharing_usage_limit_exceeded' || input.status === 429) {
    return new ChatGptPlanError('quota_exceeded', 'ChatGPT plan usage limit reached. Stop sending requests and check https://chatgpt.com/settings/usage.', details);
  }
  if (providerCode === 'subscription_sharing_usage_unavailable' || providerCode === 'subscription_sharing_user_unavailable' || input.status === 503) {
    return new ChatGptPlanError('provider_unavailable', 'ChatGPT plan usage is temporarily unavailable. Try again later.', details);
  }
  if (providerCode === 'subscription_sharing_unsupported_capability') {
    return new ChatGptPlanError('unsupported_request', 'The request uses a model, tool or field that ChatGPT plan usage does not support.', details);
  }
  if (providerCode === 'subscription_sharing_invalid_user' || input.status === 401) {
    return new ChatGptPlanError('provider_unauthorized', 'OpenAI did not accept this sign-in. Check the account; reconnect if access was revoked.', details);
  }
  if (input.status === 403 || providerCode === 'subscription_sharing_user_not_eligible' ||
      providerCode === 'subscription_sharing_route_not_supported' || providerCode?.startsWith('chatpass_v2_')) {
    return new ChatGptPlanError('provider_forbidden', 'OpenAI refused ChatGPT plan usage for this account, workspace, region or client.', details);
  }
  return input.streamed
    ? new ChatGptPlanError('response_failed', 'The response failed while streaming.', details)
    : new ChatGptPlanError('provider_error', 'OpenAI returned an error.', details);
}
