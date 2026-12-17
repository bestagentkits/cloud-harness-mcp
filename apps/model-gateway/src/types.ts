export type GatewayMode = 'production' | 'test';

/** The routes the gateway serves: OpenAI Chat Completions and Responses, and the Anthropic Messages API. */
export const GATEWAY_DOWNSTREAM_PATHS = Object.freeze(['/v1/chat/completions', '/v1/responses', '/v1/messages'] as const);
export type GatewayDownstreamPath = typeof GATEWAY_DOWNSTREAM_PATHS[number];

export function isGatewayDownstreamPath(value: unknown): value is GatewayDownstreamPath {
  return typeof value === 'string' && (GATEWAY_DOWNSTREAM_PATHS as readonly string[]).includes(value);
}

export interface ProfileLimits {
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxHeaderBytes: number;
  maxHeaders: number;
  deadlineMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCostMicros: number;
  maxStreamLineBytes: number;
}

export interface GatewayProfile {
  id: string;
  provider: string;
  model: string;
  downstreamPath: GatewayDownstreamPath;
  upstream: URL;
  credentialFile: string;
  credentialSecret?: string | undefined;
  credentialHeader: 'authorization' | 'x-api-key';
  credentialScheme: '' | 'Bearer';
  inputMicrosPerMillionTokens: number;
  outputMicrosPerMillionTokens: number;
  /** Price of prompt tokens served from the provider cache; absent means the input price. */
  cacheReadMicrosPerMillionTokens?: number | undefined;
  /** Price of prompt tokens written to the provider cache; absent means the input price. */
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  /**
   * Long-context price tiers, ascending by `minPromptTokens`. A tier applies when
   * the prompt total reaches its threshold; below the first tier the base prices
   * apply. Prices never fall from one tier to the next.
   */
  tiers?: readonly PriceTier[] | undefined;
  limits: ProfileLimits;
  testOnly: boolean;
  allowPrivateUpstream: boolean;
  tlsCaFile?: string | undefined;
  /**
   * The provider's own session header, from the runner snapshot. It takes precedence
   * over the instance-wide `GatewayConfig.sessionHeader`; the value is the agent id.
   */
  sessionHeader?: string | undefined;
}

export interface TokenPrices {
  inputMicrosPerMillionTokens: number;
  outputMicrosPerMillionTokens: number;
  cacheReadMicrosPerMillionTokens: number;
  cacheWriteMicrosPerMillionTokens: number;
}

export interface PriceTier extends TokenPrices {
  minPromptTokens: number;
}

export interface GatewayConfig {
  mode: GatewayMode;
  host: string;
  port: number;
  controlSocket: string;
  profiles: ReadonlyMap<string, GatewayProfile>;
  tlsCaFile?: string | undefined;
  /**
   * Optional provider session header. Some OpenAI-compatible providers ask clients
   * to send a stable conversation identifier (OpenCode asks for
   * `x-opencode-session`). When set, the gateway
   * sends this header with the calling agent's id, which is stable for one agent
   * conversation, and always identifies itself through `user-agent`. A profile's
   * own `sessionHeader` takes precedence; this is the fallback for every other
   * profile, such as a Custom route to a provider that needs one.
   */
  sessionHeader?: string | undefined;
  /**
   * `MODEL_GATEWAY_PRECOMMIT_FAILOVER_ENABLED`, default off. Off, a lease naming failover profiles
   * is refused at issue and every request makes a single upstream attempt.
   */
  preCommitFailover?: boolean | undefined;
}

/** Running totals for one lease, kept so a revoked or expired lease can be settled. */
export interface LeaseAccounting {
  initialInputTokens: number;
  initialOutputTokens: number;
  initialCostMicros: number;
  /** Every micro charged beyond a request's reservation. */
  overrunCostMicros: number;
  /** The part of the overrun that the lease's remaining budget could not absorb. */
  unabsorbedOverrunCostMicros: number;
  promptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  requests: number;
  requestsWithoutUsage: number;
}

export interface LeaseGrant {
  agentId: string;
  profileId: string;
  expiresAt: number;
  remainingInputTokens: number;
  remainingOutputTokens: number;
  remainingCostMicros: number;
  accounting: LeaseAccounting;
  /**
   * Profiles the gateway may fail over to, in order, when the lease's own profile fails before
   * anything was committed downstream. Empty unless pre-commit failover is enabled.
   */
  failoverProfileIds: readonly string[];
  /** Provider 5xx statuses seen on this lease, newest last, for the runner to read. */
  upstreamFaults: UpstreamFaultLog;
}

/** One provider 5xx the gateway itself received; `sequence` increases per lease. */
export interface UpstreamFault {
  sequence: number;
  profileId: string;
  status: number;
  at: number;
}

export interface UpstreamFaultLog {
  /** The sequence of the latest fault recorded, 0 when none. */
  sequence: number;
  /** The latest faults, at most `MAX_UPSTREAM_FAULTS`. */
  entries: UpstreamFault[];
}

/**
 * What a lease consumed, reported when it is revoked or expires. `costMicros`
 * counts failed and still-running requests at their reservation and adds any
 * overrun the remaining budget could not absorb.
 */
export interface LeaseSettlement {
  leaseId: string;
  reason: 'revoked' | 'expired';
  settledAt: number;
  initialInputTokens: number;
  initialOutputTokens: number;
  initialCostMicros: number;
  costMicros: number;
  overrunCostMicros: number;
  promptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  requests: number;
  requestsWithoutUsage: number;
}

export interface LeaseIssueInput {
  leaseId: string;
  agentId: string;
  profileId: string;
  ttlMs: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCostMicros: number;
  /** Ordered failover profiles; accepted only when pre-commit failover is enabled. */
  failoverProfileIds?: readonly string[] | undefined;
}

export interface Usage {
  /** Prompt total, including tokens read from or written to the provider cache. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Output total, including reasoning tokens. */
  outputTokens: number;
  reasoningTokens: number;
  costMicros: number;
}

export interface BudgetReservation {
  lease: LeaseGrant;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
}

export interface GatewayLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}
