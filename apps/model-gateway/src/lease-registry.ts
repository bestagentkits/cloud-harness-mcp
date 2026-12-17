import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { saturatingAdd } from './budget.js';
import type { GatewayProfile, LeaseGrant, LeaseIssueInput, LeaseSettlement, UpstreamFault } from './types.js';

const AGENT_ID_PATTERN = /^agent_[A-Za-z0-9_-]{20,80}$/;
const LEASE_PATTERN = /^[A-Za-z0-9_-]{43,256}$/;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** How long a revoked or expired lease stays known: replay is refused and its settlement can be read again. */
const RETENTION_MS = 86_400_000;

interface RetiredLease {
  retiredAt: number;
  reason: LeaseSettlement['reason'];
  grant: LeaseGrant;
  /** Set once the lease's in-flight requests have drained; never recomputed after that. */
  frozen?: Readonly<LeaseSettlement>;
}

export function createLeaseGrant(input: {
  agentId: string;
  profileId: string;
  expiresAt: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  failoverProfileIds?: readonly string[] | undefined;
}): LeaseGrant {
  return {
    failoverProfileIds: Object.freeze([...(input.failoverProfileIds ?? [])]),
    upstreamFaults: { sequence: 0, entries: [] },
    agentId: input.agentId,
    profileId: input.profileId,
    expiresAt: input.expiresAt,
    remainingInputTokens: input.inputTokens,
    remainingOutputTokens: input.outputTokens,
    remainingCostMicros: input.costMicros,
    accounting: {
      initialInputTokens: input.inputTokens,
      initialOutputTokens: input.outputTokens,
      initialCostMicros: input.costMicros,
      overrunCostMicros: 0,
      unabsorbedOverrunCostMicros: 0,
      promptTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      requests: 0,
      requestsWithoutUsage: 0
    }
  };
}

/**
 * A settlement is read from the retired grant, so a request that was still
 * draining when the lease retired is counted at whatever it finally charged:
 * its reservation if it failed or was cancelled.
 */
function settlementOf(leaseId: string, retired: RetiredLease): LeaseSettlement {
  const { grant, reason, retiredAt } = retired;
  const { accounting } = grant;
  return {
    leaseId,
    reason,
    settledAt: retiredAt,
    initialInputTokens: accounting.initialInputTokens,
    initialOutputTokens: accounting.initialOutputTokens,
    initialCostMicros: accounting.initialCostMicros,
    costMicros: saturatingAdd(accounting.initialCostMicros - grant.remainingCostMicros, accounting.unabsorbedOverrunCostMicros),
    overrunCostMicros: accounting.overrunCostMicros,
    promptTokens: accounting.promptTokens,
    cacheReadTokens: accounting.cacheReadTokens,
    cacheWriteTokens: accounting.cacheWriteTokens,
    outputTokens: accounting.outputTokens,
    reasoningTokens: accounting.reasoningTokens,
    requests: accounting.requests,
    requestsWithoutUsage: accounting.requestsWithoutUsage
  };
}

/** Failover profiles one lease may name, so a request makes at most this many plus one attempts. */
export const MAX_FAILOVER_PROFILES = 2;
/** Provider faults kept per lease; older ones are dropped, never the newest. */
export const MAX_UPSTREAM_FAULTS = 32;

/**
 * Records one provider status on a lease. A 5xx is kept as a fault; a 2xx means the provider
 * answered that profile again, so its faults not read yet are dropped and an outage the agent's
 * own retry already got past is never counted later. Any other status changes nothing.
 */
export function recordUpstreamStatus(grant: LeaseGrant, profileId: string, status: number, at: number): void {
  const log = grant.upstreamFaults;
  if (Number.isInteger(status) && status >= 200 && status <= 299) {
    log.entries = log.entries.filter((entry) => entry.profileId !== profileId);
    return;
  }
  if (!Number.isInteger(status) || status < 500 || status > 599) return;
  log.sequence += 1;
  log.entries.push({ sequence: log.sequence, profileId, status, at });
  if (log.entries.length > MAX_UPSTREAM_FAULTS) log.entries.splice(0, log.entries.length - MAX_UPSTREAM_FAULTS);
}

/**
 * Validates a lease's failover profiles: each one known, distinct, not the lease's own, for the
 * same provider, model and route (ADR 0016 section 3 compatibility, so a failover never silently
 * substitutes a model), and paid by a different credential, because failing over to the same
 * account cannot help. Throws when failover is disabled and any is named.
 */
function failoverProfiles(
  input: LeaseIssueInput,
  profile: GatewayProfile,
  resolve: ((profileId: string) => GatewayProfile | undefined) | undefined,
  enabled: boolean
): string[] {
  const ids = input.failoverProfileIds;
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.length > MAX_FAILOVER_PROFILES) throw new Error('failoverProfileIds is invalid');
  if (ids.length === 0) return [];
  if (!enabled || resolve === undefined) throw new Error('pre-commit failover is disabled');
  const seen = new Set<string>([profile.id]);
  const credentials = new Set<string>([credentialIdentity(profile)]);
  for (const id of ids) {
    if (typeof id !== 'string' || seen.has(id)) throw new Error('failoverProfileIds is invalid');
    const candidate = resolve(id);
    if (!candidate || !failoverCompatible(profile, candidate)) throw new Error('failover profile is unknown or incompatible');
    const identity = credentialIdentity(candidate);
    if (credentials.has(identity)) throw new Error('failover profile uses the same credential');
    seen.add(id);
    credentials.add(identity);
  }
  return [...ids];
}

/** Same provider, model and route; a profile changed by a later snapshot is checked again per request. */
export function failoverCompatible(profile: GatewayProfile, candidate: GatewayProfile): boolean {
  return candidate.provider === profile.provider && candidate.model === profile.model && candidate.downstreamPath === profile.downstreamPath;
}

/** A comparable identity of the credential a profile pays with; a digest, so no secret is held twice. */
function credentialIdentity(profile: GatewayProfile): string {
  const source = profile.credentialSecret !== undefined ? `secret\u0000${profile.credentialSecret}` : `file\u0000${profile.credentialFile}`;
  return `${profile.upstream.origin}\u0000${digest(source).toString('hex')}`;
}

function boundedInteger(value: number, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} is out of bounds`);
  return value;
}

export class LeaseRegistry {
  readonly #leases = new Map<string, LeaseGrant>();
  readonly #active = new Map<string, LeaseGrant>();
  readonly #used = new Map<string, RetiredLease>();
  readonly #keysByLeaseId = new Map<string, string>();
  readonly #leaseIdsByKey = new Map<string, string>();
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(options: { maxEntries?: number; now?: () => number } = {}) {
    this.#maxEntries = options.maxEntries ?? 10_000;
    this.#now = options.now ?? Date.now;
  }

  activeCount(): number {
    this.#prune();
    return this.#leases.size + this.#active.size;
  }
  issue(
    input: LeaseIssueInput,
    profile: GatewayProfile,
    failover: { enabled: boolean; resolve: (profileId: string) => GatewayProfile | undefined } | undefined = undefined
  ): string {
    this.#prune();
    if (this.#leases.size + this.#active.size + this.#used.size >= this.#maxEntries) throw new Error('lease capacity reached');
    if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(input.leaseId)) throw new Error('leaseId is invalid');
    if (this.#keysByLeaseId.has(input.leaseId)) throw new Error('leaseId already registered');
    if (!AGENT_ID_PATTERN.test(input.agentId)) throw new Error('agentId is invalid');
    if (input.profileId !== profile.id) throw new Error('profile mismatch');
    const failoverProfileIds = failoverProfiles(input, profile, failover?.resolve, failover?.enabled === true);
    let lease = randomBytes(48).toString('base64url');
    let key = digest(lease).toString('hex');
    while (this.#leases.has(key) || this.#active.has(key) || this.#used.has(key)) {
      lease = randomBytes(48).toString('base64url');
      key = digest(lease).toString('hex');
    }
    const ttlMs = boundedInteger(input.ttlMs, 'ttlMs', 1_000, 86_400_000);
    this.#leases.set(key, createLeaseGrant({
      agentId: input.agentId,
      profileId: input.profileId,
      expiresAt: this.#now() + ttlMs,
      inputTokens: Math.min(boundedInteger(input.maxInputTokens, 'maxInputTokens', 1, 10_000_000), profile.limits.maxInputTokens),
      outputTokens: Math.min(boundedInteger(input.maxOutputTokens, 'maxOutputTokens', 1, 2_000_000), profile.limits.maxOutputTokens),
      costMicros: Math.min(boundedInteger(input.maxCostMicros, 'maxCostMicros', 0, 1_000_000_000_000), profile.limits.maxCostMicros),
      failoverProfileIds
    }));
    this.#keysByLeaseId.set(input.leaseId, key);
    this.#leaseIdsByKey.set(key, input.leaseId);
    return lease;
  }

  consume(lease: string, agentId: string, profileId: string): LeaseGrant {
    this.#prune();
    if (!LEASE_PATTERN.test(lease)) throw new Error('invalid lease');
    const candidate = digest(lease);
    const key = candidate.toString('hex');
    const pendingGrant = this.#leases.get(key);
    const grant = pendingGrant ?? this.#active.get(key);
    if (!grant) {
      for (const usedKey of this.#used.keys()) {
        const used = Buffer.from(usedKey, 'hex');
        if (used.length === candidate.length && timingSafeEqual(used, candidate)) throw new Error('lease revoked or expired');
      }
      throw new Error('invalid lease');
    }
    if (grant.expiresAt <= this.#now()) {
      this.#retire(key, grant, 'expired');
      throw new Error('lease expired');
    }
    if (grant.agentId !== agentId || grant.profileId !== profileId) throw new Error('lease binding mismatch');
    if (pendingGrant) {
      this.#leases.delete(key);
      this.#active.set(key, grant);
    }
    return grant;
  }

  /** The grant behind a lease id, live or retired, so requests still draining on it can be found. */
  bindingFor(leaseId: string): LeaseGrant | undefined {
    const key = this.#keysByLeaseId.get(leaseId);
    return key === undefined ? undefined : this.#leases.get(key) ?? this.#active.get(key) ?? this.#used.get(key)?.grant;
  }

  /**
   * The provider faults recorded on a lease after `after`, live or retired, with the latest
   * sequence. Undefined for a lease this gateway does not know (never issued, or past retention).
   */
  upstreamFaultsFor(leaseId: string, after: number): { sequence: number; faults: UpstreamFault[] } | undefined {
    this.#prune();
    const grant = this.bindingFor(leaseId);
    if (grant === undefined) return undefined;
    const log = grant.upstreamFaults;
    return { sequence: log.sequence, faults: log.entries.filter((entry) => entry.sequence > after).map((entry) => ({ ...entry })) };
  }

  /**
   * Retires a live lease. Returns false when the lease is unknown or already
   * retired; a retired lease's settlement stays readable through settlementFor.
   */
  revoke(leaseId: string): boolean {
    this.#prune();
    const key = this.#keysByLeaseId.get(leaseId);
    if (key === undefined) return false;
    const grant = this.#leases.get(key) ?? this.#active.get(key);
    if (grant === undefined) return false;
    this.#retire(key, grant, 'revoked');
    return true;
  }

  /**
   * The settlement of a revoked or expired lease, kept for the replay-retention
   * horizon. Until it is frozen it is read live, so it reflects requests still
   * draining.
   */
  settlementFor(leaseId: string): Readonly<LeaseSettlement> | undefined {
    this.#prune();
    const retired = this.#retired(leaseId);
    return retired === undefined ? undefined : retired.frozen ?? settlementOf(leaseId, retired);
  }

  /**
   * Freezes a retired lease's settlement. Call it only after the lease's
   * in-flight requests have drained; every later read returns the same object.
   * It cannot freeze a live lease: it reads only retired leases, and the
   * control revoke path calls it after revoke(), which retires the lease
   * synchronously before the drain starts. An unknown or live lease id
   * returns undefined.
   */
  freezeSettlement(leaseId: string): Readonly<LeaseSettlement> | undefined {
    this.#prune();
    const retired = this.#retired(leaseId);
    if (retired === undefined) return undefined;
    retired.frozen ??= Object.freeze(settlementOf(leaseId, retired));
    return retired.frozen;
  }

  #retired(leaseId: string): RetiredLease | undefined {
    const key = this.#keysByLeaseId.get(leaseId);
    return key === undefined ? undefined : this.#used.get(key);
  }

  #retire(key: string, grant: LeaseGrant, reason: RetiredLease['reason']): void {
    this.#leases.delete(key);
    this.#active.delete(key);
    this.#used.set(key, { retiredAt: this.#now(), reason, grant });
  }

  #prune(): void {
    const now = this.#now();
    for (const [key, grant] of this.#leases) if (grant.expiresAt <= now) this.#retire(key, grant, 'expired');
    for (const [key, grant] of this.#active) if (grant.expiresAt <= now) this.#retire(key, grant, 'expired');
    const horizon = now - RETENTION_MS;
    for (const [key, retired] of this.#used) {
      if (retired.retiredAt < horizon) {
        this.#used.delete(key);
        this.#removeLeaseId(key);
      }
    }
  }

  #removeLeaseId(key: string): void {
    const leaseId = this.#leaseIdsByKey.get(key);
    if (leaseId !== undefined) this.#keysByLeaseId.delete(leaseId);
    this.#leaseIdsByKey.delete(key);
  }
}
