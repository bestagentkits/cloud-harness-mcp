import type { DatabaseSync } from 'node:sqlite';
import {
  QuotaObservationSchema,
  type AccountConnection,
  type AccountReasonCode,
  type QuotaObservation
} from '@cloud-harness/contracts';

/**
 * Quota and health signals for runtime accounts (ADR 0016 section 5). Health is tracked per provider
 * (circuit breaker), per connection (cooldown) and per model (lockout: a model-scoped exhausted quota
 * observation, which refuses that model only). Every state is stored as absolute timestamps and is
 * derived from the clock on read, so evaluation and route preview stay side-effect-free and a restart
 * reads the same state. Only `record*` and `forgetConnection` write.
 *
 * Both tables are side tables, bounded in rows and pruned on write. A release before them never reads
 * them, so a rollback needs no migration.
 *
 * The thresholds below are harness parameters, not provider limits: no vendor quota or rate limit is
 * assumed anywhere. Quota numbers come only from observations a documented source produced.
 */
export interface AccountHealthPolicy {
  /** An observation older than this is stale: labelled quota-unknown, never refused on. */
  staleAfterMs: number;
  /** First cooldown after a reported rate limit; doubles per consecutive one, up to `cooldownMaxMs`. */
  cooldownBaseMs: number;
  cooldownMaxMs: number;
  /** A failure streak (rate limits or provider faults) older than this starts over. */
  streakResetMs: number;
  /** Consecutive provider faults, each from a different run, that open the provider's circuit. */
  breakerThreshold: number;
  /** How long an open circuit refuses; admissions then resume and the next fault reopens it at once. */
  breakerOpenMs: number;
  maxQuotaRows: number;
  /** Windows kept per connection, so one connection's observations can never evict another's. */
  maxQuotaRowsPerConnection: number;
  maxHealthRows: number;
}

export const DEFAULT_ACCOUNT_HEALTH_POLICY: Readonly<AccountHealthPolicy> = Object.freeze({
  staleAfterMs: 15 * 60_000,
  cooldownBaseMs: 30_000,
  cooldownMaxMs: 15 * 60_000,
  streakResetMs: 15 * 60_000,
  breakerThreshold: 3,
  breakerOpenMs: 2 * 60_000,
  maxQuotaRows: 256,
  maxQuotaRowsPerConnection: 16,
  maxHealthRows: 1024
});

/** A model turn's bounded end, as the agent runtime reports it; the provider's error text never reaches here. */
export interface AccountTurnSignal {
  outcome: string | undefined;
  errorClass: string | undefined;
  /**
   * The provider's own HTTP status, as the Model Gateway recorded it on the run's lease and the
   * runner read it over the gateway control socket. It is never derived from error text or taken
   * from the agent's own report, and the gateway's own refusals (including its own 502 or 503) never
   * carry it.
   */
  upstreamStatus?: number | undefined;
}

/** What one reported turn does to health. Exported for the classification fixtures. */
export type AccountHealthEffect = 'success' | 'throttled' | 'exhausted' | 'provider-fault' | 'none';

/** The connection fields a turn's effect depends on. */
export type AccountHealthConnection = Pick<AccountConnection, 'connectionId' | 'provider'> & Partial<Pick<AccountConnection, 'authMode'>>;

/**
 * The one window an exhaustion report stores: account scope, no model and no window length, so it
 * never replaces a documented window and a later report replaces it.
 */
const EXHAUSTION_WINDOW_SECONDS = 0;

const SUCCESS_OUTCOMES = new Set(['stop', 'toolUse', 'length']);

/**
 * Maps a reported turn end to its health effect. The turn's error class is lossy, so it is read
 * conservatively:
 * - `rate_limit` is throttling: a connection cooldown, never exhaustion. It cannot tell a short rate
 *   limit from a spent quota, so no `remaining: 0` is ever made up from it.
 * - `quota_exhausted` comes only from a CLI's documented structured usage-limit event (Claude Code's
 *   `rate_limit_event` with `credits_required`), never from error text: the account's included usage
 *   is spent.
 * - Only a structured `upstreamStatus` in 500..599 counts toward the provider's breaker, which needs
 *   several runs in a row. The `server` class is a pattern match over free text that cannot tell the
 *   provider from the gateway or an adapter, so it is never counted; nor are `network` and `timeout`.
 * - `auth` also covers the gateway's own lease refusals, so it never marks the connection signed out.
 * - `budget` is the harness's own budget; `aborted`, `invalid_request`, `context_length` and `other`
 *   are local cancellation, request faults or adapter faults. None changes upstream health.
 */
export function classifyTurnForHealth(signal: AccountTurnSignal): AccountHealthEffect {
  if (signal.outcome === 'aborted') return 'none';
  const status = signal.upstreamStatus;
  if (status !== undefined && Number.isInteger(status) && status >= 500 && status <= 599) return 'provider-fault';
  if (signal.errorClass === undefined) return signal.outcome !== undefined && SUCCESS_OUTCOMES.has(signal.outcome) ? 'success' : 'none';
  if (signal.errorClass === 'rate_limit') return 'throttled';
  if (signal.errorClass === 'quota_exhausted') return 'exhausted';
  return 'none';
}

/**
 * An observation as admission must read it at `now`: its freshness is recomputed from its age (a
 * stored or reported `fresh` is never trusted), and one whose reset has passed says nothing about the
 * new window, so its numbers are dropped and it is unknown.
 */
export function observationAt(observation: QuotaObservation, now: number, staleAfterMs: number): QuotaObservation {
  if (observation.resetAt !== null && observation.resetAt <= now) {
    return { ...observation, used: null, remaining: null, freshness: 'unknown' };
  }
  const freshness = observation.observedAt > now ? 'unknown' : now - observation.observedAt > staleAfterMs ? 'stale' : 'fresh';
  return { ...observation, freshness };
}

/** True when a read observation proves nothing is left until its reset. */
function exhausted(observation: QuotaObservation): boolean {
  return observation.freshness === 'fresh' && observation.remaining === 0;
}

/**
 * The single observation admission decides on, among one connection's windows (for example a
 * five-hour and a weekly one) and the model-scoped ones for `model`. A fresh exhausted window wins
 * over any healthier one, the latest reset first, because nothing is admitted before every exhausted
 * window has reset. Otherwise the freshest fresh one, so the attribution names real evidence.
 * Model-scoped observations of another model never apply. Undefined when none is fresh.
 */
export function decisiveObservation(observations: readonly QuotaObservation[], model: string | null): QuotaObservation | undefined {
  const applicable = observations.filter((observation) => observation.scope !== 'model' || (model !== null && observation.model === model));
  const blocking = applicable.filter(exhausted).sort((a, b) => (b.resetAt ?? Number.MAX_SAFE_INTEGER) - (a.resetAt ?? Number.MAX_SAFE_INTEGER));
  if (blocking[0]) return blocking[0];
  return applicable.filter((observation) => observation.freshness === 'fresh').sort((a, b) => b.observedAt - a.observedAt)[0];
}

export function initializeAccountHealthSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_account_quota (
      connection_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      model TEXT NOT NULL,
      window_seconds INTEGER NOT NULL,
      observation TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      reset_at INTEGER,
      exhausted INTEGER NOT NULL,
      PRIMARY KEY (connection_id, scope, model, window_seconds)
    );
    CREATE TABLE IF NOT EXISTS runtime_account_health (
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      failures INTEGER NOT NULL,
      last_failure_at INTEGER NOT NULL,
      last_run TEXT NOT NULL,
      until INTEGER NOT NULL,
      PRIMARY KEY (scope, key)
    );
  `);
}

type HealthScope = 'provider' | 'connection';

interface HealthRow { failures: number; last_failure_at: number; last_run: string; until: number }

/**
 * The breaker's key: per principal and provider. A fault comes from the gateway, but the agent
 * container, which runs repository code, can still cause real provider errors with its own requests
 * or report successes that close the circuit, so a principal's runs only ever affect that
 * principal's own spawns. `custom` is any endpoint the owner configured, so its circuit is kept per
 * connection and unrelated endpoints never share it.
 */
function breakerKey(connection: Pick<AccountConnection, 'connectionId' | 'provider'>, principalId: string): string {
  return connection.provider === 'custom' ? `custom\u0000${connection.connectionId}` : `${principalId}\u0000${connection.provider}`;
}

/** What `RuntimeAccountHealth.state` reports; null means no active cooldown or a closed circuit. */
export interface AccountHealthState {
  cooldownUntil: number | null;
  circuitFailures: number;
  circuitOpenUntil: number | null;
}

export interface RuntimeAccountHealthOptions {
  database: DatabaseSync;
  policy?: Partial<AccountHealthPolicy> | undefined;
  now?: (() => number) | undefined;
}

export class RuntimeAccountHealth {
  private readonly database: DatabaseSync;
  private readonly policy: AccountHealthPolicy;
  private readonly now: () => number;

  constructor(options: RuntimeAccountHealthOptions) {
    this.database = options.database;
    this.policy = { ...DEFAULT_ACCOUNT_HEALTH_POLICY, ...options.policy };
    this.now = options.now ?? Date.now;
    for (const [name, value] of Object.entries(this.policy)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`account health policy ${name} must be a positive integer`);
    }
    initializeAccountHealthSchema(this.database);
  }

  /**
   * Stores one normalized observation from a documented source. It must parse as the contract
   * schema; the latest observation per connection, scope, model and window replaces older ones, and
   * an older one never overwrites a newer. Returns false when it was ignored.
   */
  recordObservation(input: unknown): boolean {
    const observation = QuotaObservationSchema.parse(input);
    if (observation.observedAt > this.now()) return false;
    const model = observation.model ?? '';
    const windowSeconds = observation.windowSeconds ?? 0;
    const stored = JSON.stringify({ ...observation, freshness: 'fresh' });
    const known = this.database.prepare('SELECT 1 FROM runtime_account_quota WHERE connection_id = ? AND scope = ? AND model = ? AND window_seconds = ?')
      .get(observation.connectionId, observation.scope, model, windowSeconds);
    if (!known && !this.makeQuotaRoom(observation.connectionId)) return false;
    const result = this.database.prepare(`INSERT INTO runtime_account_quota
      (connection_id, scope, model, window_seconds, observation, observed_at, reset_at, exhausted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (connection_id, scope, model, window_seconds) DO UPDATE SET observation = excluded.observation,
        observed_at = excluded.observed_at, reset_at = excluded.reset_at, exhausted = excluded.exhausted
      WHERE excluded.observed_at >= runtime_account_quota.observed_at`)
      .run(observation.connectionId, observation.scope, model, windowSeconds, stored, observation.observedAt, observation.resetAt,
        observation.remaining === 0 ? 1 : 0);
    return Number(result.changes) > 0;
  }

  /** Every stored window of one connection, read at the current time. */
  observations(connectionId: string): QuotaObservation[] {
    const now = this.now();
    const rows = this.database.prepare('SELECT observation FROM runtime_account_quota WHERE connection_id = ?').all(connectionId) as Array<{ observation: string }>;
    const read: QuotaObservation[] = [];
    for (const row of rows) {
      // A row this release cannot read (written by a newer one) is ignored, never trusted.
      let raw: unknown;
      try { raw = JSON.parse(row.observation); } catch { continue; }
      const parsed = QuotaObservationSchema.safeParse(raw);
      if (parsed.success) read.push(observationAt(parsed.data, now, this.policy.staleAfterMs));
    }
    return read;
  }

  /** The observation admission decides on for this connection and model; undefined means quota-unknown. */
  quota(connectionId: string, model: string | null): QuotaObservation | undefined {
    return decisiveObservation(this.observations(connectionId), model);
  }

  /**
   * The health refusal for a candidate, or undefined. An open provider circuit is
   * `PROVIDER_UNAVAILABLE`; a connection in cooldown after a reported rate limit is `RATE_LIMITED`
   * (backoff, not exhaustion). Read-only.
   */
  reason(connection: Pick<AccountConnection, 'connectionId' | 'provider'>, principalId: string): AccountReasonCode | undefined {
    const state = this.state(connection, principalId);
    if (state.circuitOpenUntil !== null) return 'PROVIDER_UNAVAILABLE';
    if (state.cooldownUntil !== null) return 'RATE_LIMITED';
    return undefined;
  }

  /**
   * The read-only health state `reason` decides on, for display: the connection's active cooldown,
   * and `principalId`'s own circuit for the connection's provider (its failure streak and, while
   * open, until when). Neither the breaker key nor the run that last failed is returned.
   */
  state(connection: Pick<AccountConnection, 'connectionId' | 'provider'>, principalId: string): AccountHealthState {
    const now = this.now();
    const provider = this.row('provider', breakerKey(connection, principalId));
    const streak = provider && now - provider.last_failure_at <= this.policy.streakResetMs ? provider.failures : 0;
    const open = provider !== undefined && provider.failures >= this.policy.breakerThreshold && provider.until > now;
    const cooldown = this.row('connection', connection.connectionId);
    return {
      cooldownUntil: cooldown && cooldown.until > now ? cooldown.until : null,
      circuitFailures: open ? provider.failures : streak,
      circuitOpenUntil: open ? provider.until : null
    };
  }

  /**
   * Applies one reported turn of the run `run` (an opaque per-run key) of `principalId` admitted on
   * `connection`. Success closes that principal's circuit for the provider and ends the connection's cooldown. Throttling extends the
   * connection's cooldown with exponential backoff. A provider fault counts toward the breaker, which
   * opens at the threshold; once its open window ends admissions resume, and the next fault reopens
   * it at once. A run's own retries repeat one failure, so a further failure from the run that
   * caused the last one restarts that cooldown or open window without growing the streak.
   * Everything else changes nothing.
   */
  recordTurn(
    connection: AccountHealthConnection, principalId: string, signal: AccountTurnSignal, run: string
  ): AccountHealthEffect {
    const effect = classifyTurnForHealth(signal);
    const now = this.now();
    if (effect === 'success') {
      this.database.prepare("DELETE FROM runtime_account_health WHERE (scope = 'provider' AND key = ?) OR (scope = 'connection' AND key = ?)")
        .run(breakerKey(connection, principalId), connection.connectionId);
      // A turn that went through on a native login shows its included usage is no longer spent. Only the
      // exhaustion evidence this class wrote goes; any other observation of the connection stays.
      if (connection.authMode === 'native-subscription') {
        this.database.prepare(`DELETE FROM runtime_account_quota WHERE connection_id = ? AND scope = 'account' AND model = ''
          AND window_seconds = ? AND exhausted = 1 AND json_extract(observation, '$.source') = 'cli-status'
          AND json_extract(observation, '$.windowType') = 'unknown' AND json_extract(observation, '$.resetAt') IS NULL`)
          .run(connection.connectionId, EXHAUSTION_WINDOW_SECONDS);
      }
    } else if (effect === 'exhausted') {
      return this.recordExhaustion(connection, now) ? effect : 'none';
    } else if (effect === 'throttled') {
      const failures = this.failures('connection', connection.connectionId, now, run);
      const delay = Math.min(this.policy.cooldownMaxMs, this.policy.cooldownBaseMs * 2 ** Math.min(failures - 1, 30));
      this.write('connection', connection.connectionId, failures, now, run, now + delay);
    } else if (effect === 'provider-fault') {
      const key = breakerKey(connection, principalId);
      const failures = this.failures('provider', key, now, run);
      this.write('provider', key, failures, now, run, failures >= this.policy.breakerThreshold ? now + this.policy.breakerOpenMs : 0);
    }
    return effect;
  }

  /**
   * Stores a reported exhaustion as quota evidence. The report comes from the agent container, which
   * runs repository code, so only a native-subscription connection takes it: such a connection is
   * personal and never granted, so the report can only refuse its own principal's next spawns on it.
   * The reset time is unknown, so the evidence refuses until it goes stale and no window is assumed.
   */
  private recordExhaustion(connection: AccountHealthConnection, now: number): boolean {
    if (connection.authMode !== 'native-subscription') return false;
    return this.recordObservation({
      connectionId: connection.connectionId, scope: 'account', model: null, windowType: 'unknown', windowSeconds: null,
      used: null, remaining: 0, unit: 'unknown', resetAt: null, source: 'cli-status', observedAt: now, freshness: 'fresh', confidence: 'high'
    });
  }

  /** Drops a revoked or deleted connection's cooldown and quota; provider health is shared and kept. */
  forgetConnection(connectionId: string): void {
    this.database.prepare("DELETE FROM runtime_account_health WHERE scope = 'connection' AND key = ?").run(connectionId);
    this.database.prepare('DELETE FROM runtime_account_quota WHERE connection_id = ?').run(connectionId);
  }

  private row(scope: HealthScope, key: string): HealthRow | undefined {
    return this.database.prepare('SELECT failures, last_failure_at, last_run, until FROM runtime_account_health WHERE scope = ? AND key = ?')
      .get(scope, key) as HealthRow | undefined;
  }

  /** The streak after one more failure from `run`: lapsed streaks start over, and the same run is counted once. */
  private failures(scope: HealthScope, key: string, now: number, run: string): number {
    const row = this.row(scope, key);
    if (!row || now - row.last_failure_at > this.policy.streakResetMs) return 1;
    return row.last_run === run ? row.failures : row.failures + 1;
  }

  private write(scope: HealthScope, key: string, failures: number, at: number, run: string, until: number): void {
    if (!this.row(scope, key) && !this.makeHealthRoom(at)) return;
    this.database.prepare(`INSERT INTO runtime_account_health (scope, key, failures, last_failure_at, last_run, until) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope, key) DO UPDATE SET failures = excluded.failures, last_failure_at = excluded.last_failure_at,
        last_run = excluded.last_run, until = excluded.until`)
      .run(scope, key, failures, at, run, until);
  }

  private count(sql: string, ...values: Array<string | number>): number {
    return Number((this.database.prepare(sql).get(...values) as { count: number }).count);
  }

  /**
   * Frees a row for a new health key, or returns false. Only a row whose cooldown or open circuit has
   * ended is evicted, the lapsed and the oldest first. An open circuit or an active cooldown is never
   * evicted: when only live rows remain, the new signal is dropped instead.
   */
  private makeHealthRoom(now: number): boolean {
    this.database.prepare('DELETE FROM runtime_account_health WHERE until <= ? AND last_failure_at < ?').run(now, now - this.policy.streakResetMs);
    const excess = this.count('SELECT count(*) AS count FROM runtime_account_health') - this.policy.maxHealthRows + 1;
    if (excess > 0) {
      this.database.prepare(`DELETE FROM runtime_account_health WHERE rowid IN (
        SELECT rowid FROM runtime_account_health WHERE until <= ? ORDER BY last_failure_at ASC LIMIT ?)`).run(now, excess);
    }
    return this.count('SELECT count(*) AS count FROM runtime_account_health') < this.policy.maxHealthRows;
  }

  /**
   * Frees a row for a new window of `connectionId`, or returns false. Within the connection's own cap
   * only its own rows are evicted: first those that decide nothing (stale, or past their reset), then
   * healthy windows, oldest first. Across connections only rows that decide nothing are evicted. A
   * live exhausted window is never evicted, so one connection can never evict another's; when no
   * row can go, the new observation is dropped instead.
   */
  private makeQuotaRoom(connectionId: string): boolean {
    const now = this.now();
    const freshSince = now - this.policy.staleAfterMs;
    const own = this.count('SELECT count(*) AS count FROM runtime_account_quota WHERE connection_id = ?', connectionId);
    if (own >= this.policy.maxQuotaRowsPerConnection) {
      this.database.prepare(`DELETE FROM runtime_account_quota WHERE rowid IN (SELECT rowid FROM runtime_account_quota
        WHERE connection_id = ? AND (observed_at < ? OR (reset_at IS NOT NULL AND reset_at <= ?) OR exhausted = 0)
        ORDER BY (observed_at < ? OR (reset_at IS NOT NULL AND reset_at <= ?)) DESC, observed_at ASC LIMIT ?)`)
        .run(connectionId, freshSince, now, freshSince, now, own - this.policy.maxQuotaRowsPerConnection + 1);
      if (this.count('SELECT count(*) AS count FROM runtime_account_quota WHERE connection_id = ?', connectionId) >= this.policy.maxQuotaRowsPerConnection) {
        return false;
      }
    }
    const excess = this.count('SELECT count(*) AS count FROM runtime_account_quota') - this.policy.maxQuotaRows + 1;
    if (excess > 0) {
      this.database.prepare(`DELETE FROM runtime_account_quota WHERE rowid IN (SELECT rowid FROM runtime_account_quota
        WHERE observed_at < ? OR (reset_at IS NOT NULL AND reset_at <= ?) ORDER BY observed_at ASC LIMIT ?)`).run(freshSince, now, excess);
    }
    return this.count('SELECT count(*) AS count FROM runtime_account_quota') < this.policy.maxQuotaRows;
  }
}

/** A documented quota interface for one connection; it returns normalized observations only. */
export interface AccountQuotaSource {
  /** The connections this source can observe right now. */
  connections(): readonly string[];
  /**
   * One bounded read. `retryAfterMs` is the provider's retry hint, honored before the next read of
   * that connection. Throwing backs that connection off.
   */
  poll(connectionId: string, signal: AbortSignal): Promise<{ observations: readonly unknown[]; retryAfterMs?: number | undefined }>;
}

export interface AccountQuotaPollerOptions {
  health: Pick<RuntimeAccountHealth, 'recordObservation'>;
  source: AccountQuotaSource;
  /** Minimum time between two reads of one connection. */
  intervalMs: number;
  /** Upper bound on a retry hint or a backoff, so a bad hint cannot silence a connection forever. */
  maxDelayMs: number;
  /** One read's deadline. */
  timeoutMs: number;
  /** Connections read per tick, so one tick is bounded however many connections exist. */
  maxPerTick: number;
  now?: (() => number) | undefined;
}

/**
 * Bounded polling of a documented quota source. Each tick reads at most `maxPerTick` due
 * connections, one at a time with a deadline, and schedules each next read no earlier than the
 * interval or the provider's retry hint, whichever is later; a failure doubles that connection's
 * delay up to `maxDelayMs`. A malformed observation is dropped, never stored.
 */
export class AccountQuotaPoller {
  private readonly next = new Map<string, { at: number; failures: number }>();
  private readonly now: () => number;

  constructor(private readonly options: AccountQuotaPollerOptions) {
    for (const name of ['intervalMs', 'maxDelayMs', 'timeoutMs', 'maxPerTick'] as const) {
      if (!Number.isSafeInteger(options[name]) || options[name] <= 0) throw new Error(`account quota poller ${name} must be a positive integer`);
    }
    this.now = options.now ?? Date.now;
  }

  /** Reads the due connections once. Returns how many were read. */
  async tick(): Promise<number> {
    const now = this.now();
    const current = new Set(this.options.source.connections());
    for (const id of this.next.keys()) if (!current.has(id)) this.next.delete(id);
    // Longest-waiting first, so a large source cannot starve the connections it lists last.
    const due = [...current]
      .map((id) => ({ id, at: this.next.get(id)?.at ?? 0 }))
      .filter((entry) => entry.at <= now)
      .sort((a, b) => a.at - b.at)
      .slice(0, this.options.maxPerTick)
      .map((entry) => entry.id);
    for (const connectionId of due) await this.read(connectionId);
    return due.length;
  }

  /** When a connection is next read; undefined before its first read. */
  nextReadAt(connectionId: string): number | undefined {
    return this.next.get(connectionId)?.at;
  }

  private async read(connectionId: string): Promise<void> {
    const failures = this.next.get(connectionId)?.failures ?? 0;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The deadline is enforced here, not trusted to the source: a read that ignores the abort still ends the tick.
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('quota read timed out'));
      }, this.options.timeoutMs);
    });
    try {
      const read = this.options.source.poll(connectionId, controller.signal);
      // A read that settles after its deadline is ignored, never an unhandled rejection.
      read.catch(() => undefined);
      const result = await Promise.race([read, deadline]);
      for (const observation of result.observations) {
        try { this.options.health.recordObservation(observation); } catch { /* a malformed observation is dropped */ }
      }
      const hint = result.retryAfterMs !== undefined && Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0 ? result.retryAfterMs : 0;
      this.schedule(connectionId, Math.max(this.options.intervalMs, hint), 0);
    } catch {
      this.schedule(connectionId, this.options.intervalMs * 2 ** Math.min(failures + 1, 30), failures + 1);
    } finally {
      clearTimeout(timer);
    }
  }

  private schedule(connectionId: string, delay: number, failures: number): void {
    this.next.set(connectionId, { at: this.now() + Math.min(this.options.maxDelayMs, delay), failures });
  }
}
