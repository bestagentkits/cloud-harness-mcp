import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerAgentsConfigSchema, RuntimeAccountFlagsSchema, type QuotaObservation } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialBroker } from '../src/credential-broker.js';
import { ModelProfileStateRepository } from '../src/model-profile-state-repository.js';
import { accountAdmissionWiring } from '../src/native-login.js';
import { RuntimeAccountAdmission } from '../src/runtime-account-admission.js';
import { RuntimeAccountConnectionStore } from '../src/runtime-account-connection-store.js';
import {
  AccountQuotaPoller,
  RuntimeAccountHealth,
  classifyTurnForHealth,
  type AccountHealthPolicy
} from '../src/runtime-account-health.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';

const CONNECTION = 'acct_health_connection_a_0000000';
const OTHER = 'acct_health_connection_b_0000000';
const FIVE_HOURS = 5 * 3600;
const WEEK = 7 * 24 * 3600;
const MINUTE = 60_000;
const PRINCIPAL = 'principal-a';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { cleanup(); } catch { /* ignore cleanup error */ }
  }
});

function database() {
  const directory = mkdtempSync(join(tmpdir(), 'account-health-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new StateStore(join(directory, 'state.sqlite'));
  cleanups.push(() => store.close());
  return store;
}

function healthAt(policy: Partial<AccountHealthPolicy> = {}) {
  const store = database();
  const clock = { now: 1_000_000 };
  const health = new RuntimeAccountHealth({ database: store.database, policy, now: () => clock.now });
  return { store, clock, health };
}

function observation(overrides: Partial<QuotaObservation> = {}): QuotaObservation {
  return {
    connectionId: CONNECTION as QuotaObservation['connectionId'], scope: 'account', model: null, windowType: 'rolling',
    windowSeconds: FIVE_HOURS, used: 40, remaining: 60, unit: 'percent', resetAt: 1_000_000 + 3 * 3600_000,
    source: 'cli-status', observedAt: 1_000_000, freshness: 'fresh', confidence: 'high', ...overrides
  };
}

const provider = { connectionId: CONNECTION, provider: 'anthropic' as const };

describe('runtime account quota observations', () => {
  it('keeps a five-hour and a weekly window apart and lets an exhausted weekly window win over a healthy five-hour one', () => {
    const { health } = healthAt();
    health.recordObservation(observation({ windowSeconds: FIVE_HOURS, remaining: 60 }));
    health.recordObservation(observation({ windowSeconds: WEEK, used: 100, remaining: 0, resetAt: 1_000_000 + 2 * 24 * 3600_000, observedAt: 999_000 }));
    expect(health.observations(CONNECTION)).toHaveLength(2);
    expect(health.quota(CONNECTION, null)).toMatchObject({ windowSeconds: WEEK, remaining: 0, freshness: 'fresh' });
  });

  it('reads the freshest healthy window when nothing is exhausted', () => {
    const { health } = healthAt();
    health.recordObservation(observation({ windowSeconds: FIVE_HOURS, observedAt: 990_000 }));
    health.recordObservation(observation({ windowSeconds: WEEK, remaining: 20, observedAt: 999_000, resetAt: 1_000_000 + 24 * 3600_000 }));
    expect(health.quota(CONNECTION, null)).toMatchObject({ windowSeconds: WEEK, observedAt: 999_000 });
  });

  it('labels a stale observation stale and never decides on it', () => {
    const { clock, health } = healthAt({ staleAfterMs: 10 * MINUTE });
    health.recordObservation(observation({ remaining: 0 }));
    clock.now += 11 * MINUTE;
    expect(health.observations(CONNECTION)[0]?.freshness).toBe('stale');
    expect(health.quota(CONNECTION, null)).toBeUndefined();
  });

  it('drops the numbers of a window whose reset has passed, so it is unknown rather than still exhausted', () => {
    const { clock, health } = healthAt();
    health.recordObservation(observation({ remaining: 0, resetAt: 1_000_000 + MINUTE }));
    expect(health.quota(CONNECTION, null)?.remaining).toBe(0);
    clock.now += MINUTE;
    expect(health.observations(CONNECTION)[0]).toMatchObject({ freshness: 'unknown', remaining: null, used: null });
    expect(health.quota(CONNECTION, null)).toBeUndefined();
  });

  it('never trusts a reported freshness or a future observation, and an older observation never replaces a newer one', () => {
    const { health } = healthAt();
    expect(health.recordObservation(observation({ observedAt: 2_000_000 }))).toBe(false);
    expect(health.recordObservation(observation({ observedAt: 900_000, freshness: 'stale', remaining: 10 }))).toBe(true);
    expect(health.recordObservation(observation({ observedAt: 950_000, remaining: 30 }))).toBe(true);
    expect(health.recordObservation(observation({ observedAt: 940_000, remaining: 5 }))).toBe(false);
    expect(health.observations(CONNECTION)).toEqual([expect.objectContaining({ remaining: 30, freshness: 'fresh' })]);
  });

  it('refuses a malformed observation instead of storing it', () => {
    const { health } = healthAt();
    expect(() => health.recordObservation({ ...observation(), apiKey: 'sk-x' })).toThrow();
    expect(() => health.recordObservation(observation({ unit: 'percent', remaining: 150 }))).toThrow();
    expect(health.observations(CONNECTION)).toEqual([]);
  });

  it('locks out only the exhausted model: a model-scoped observation never refuses another model', () => {
    const { health } = healthAt();
    health.recordObservation(observation({ scope: 'model', model: 'big-model', remaining: 0 }));
    expect(health.quota(CONNECTION, 'big-model')?.remaining).toBe(0);
    expect(health.quota(CONNECTION, 'small-model')).toBeUndefined();
    expect(health.quota(CONNECTION, null)).toBeUndefined();
  });

  it('keeps persistence bounded and forgets a revoked connection', () => {
    const { health, store } = healthAt({ maxQuotaRowsPerConnection: 3 });
    for (let index = 0; index < 5; index += 1) {
      health.recordObservation(observation({ windowSeconds: 60 + index, observedAt: 990_000 + index }));
    }
    const rows = store.database.prepare('SELECT window_seconds FROM runtime_account_quota ORDER BY window_seconds').all();
    expect(rows).toEqual([{ window_seconds: 62 }, { window_seconds: 63 }, { window_seconds: 64 }]);
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-1');
    health.forgetConnection(CONNECTION);
    expect(health.observations(CONNECTION)).toEqual([]);
  });

  it('never lets one account evict another account\'s exhausted window', () => {
    const { health } = healthAt({ maxQuotaRows: 2, maxQuotaRowsPerConnection: 2 });
    health.recordObservation(observation({ remaining: 0, windowSeconds: WEEK }));
    health.recordObservation(observation({ connectionId: OTHER as QuotaObservation['connectionId'], windowSeconds: 60 }));
    // The table is full of decisive rows: the other account's new window is dropped, not the exhausted one.
    expect(health.recordObservation(observation({ connectionId: OTHER as QuotaObservation['connectionId'], windowSeconds: 61 }))).toBe(false);
    expect(health.quota(CONNECTION, null)?.remaining).toBe(0);
    // Within its own cap an account replaces its own healthy windows, never its exhausted one.
    const own = healthAt({ maxQuotaRowsPerConnection: 2 }).health;
    own.recordObservation(observation({ remaining: 0, windowSeconds: WEEK }));
    own.recordObservation(observation({ windowSeconds: FIVE_HOURS, remaining: 10 }));
    expect(own.recordObservation(observation({ windowSeconds: 120, remaining: 10 }))).toBe(true);
    expect(own.observations(CONNECTION).map((entry) => entry.windowSeconds).sort()).toEqual([120, WEEK]);
    expect(own.quota(CONNECTION, null)?.remaining).toBe(0);
  });

  it('forgets a revoked connection', () => {
    const { health } = healthAt();
    health.recordObservation(observation());
    health.forgetConnection(CONNECTION);
    expect(health.observations(CONNECTION)).toEqual([]);
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
  });
});

describe('runtime account health', () => {
  it('classifies turn ends conservatively', () => {
    expect(classifyTurnForHealth({ outcome: 'stop', errorClass: undefined })).toBe('success');
    expect(classifyTurnForHealth({ outcome: 'toolUse', errorClass: undefined })).toBe('success');
    expect(classifyTurnForHealth({ outcome: 'error', errorClass: 'rate_limit' })).toBe('throttled');
    expect(classifyTurnForHealth({ outcome: 'error', errorClass: 'server', upstreamStatus: 503 })).toBe('provider-fault');
    // Local cancellation, the harness's own budget, request and adapter faults (including the local hop to the
    // gateway), and lease or auth refusals never change health.
    for (const errorClass of ['aborted', 'budget', 'invalid_request', 'context_length', 'other', 'auth', 'network', 'timeout']) {
      expect(classifyTurnForHealth({ outcome: 'error', errorClass })).toBe('none');
    }
    expect(classifyTurnForHealth({ outcome: 'aborted', errorClass: 'rate_limit' })).toBe('none');
    expect(classifyTurnForHealth({ outcome: 'unknown', errorClass: undefined })).toBe('none');
  });

  it('treats throttling as a backoff that expires, never as exhaustion', () => {
    const { clock, health } = healthAt({ cooldownBaseMs: MINUTE, cooldownMaxMs: 3 * MINUTE });
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-2');
    expect(health.reason(provider, PRINCIPAL)).toBe('RATE_LIMITED');
    expect(health.quota(CONNECTION, null)).toBeUndefined();
    clock.now += MINUTE;
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    // Consecutive throttles double the cooldown up to its cap.
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-3');
    clock.now += MINUTE;
    expect(health.reason(provider, PRINCIPAL)).toBe('RATE_LIMITED');
    clock.now += MINUTE;
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-4');
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-5');
    clock.now += 3 * MINUTE - 1;
    expect(health.reason(provider, PRINCIPAL)).toBe('RATE_LIMITED');
    clock.now += 1;
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    // A success ends the streak.
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-6');
    health.recordTurn(provider, PRINCIPAL, { outcome: 'stop', errorClass: undefined }, 'run-7');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
  });

  it('turns a documented exhaustion on a native login into quota evidence that refuses until stale, with no reset assumed', () => {
    const { clock, health } = healthAt({ staleAfterMs: 15 * MINUTE });
    const native = { ...provider, authMode: 'native-subscription' as const };
    expect(classifyTurnForHealth({ outcome: 'error', errorClass: 'quota_exhausted' })).toBe('exhausted');
    expect(health.recordTurn(native, PRINCIPAL, { outcome: 'error', errorClass: 'quota_exhausted' }, 'run-q1')).toBe('exhausted');
    expect(health.quota(CONNECTION, null)).toMatchObject({
      scope: 'account', windowType: 'unknown', windowSeconds: null, remaining: 0, used: null, unit: 'unknown',
      resetAt: null, source: 'cli-status', freshness: 'fresh'
    });
    // Exhaustion is quota, not throttling: no cooldown and no provider circuit.
    expect(health.reason(native, PRINCIPAL)).toBeUndefined();
    // A model-scoped or documented window is never replaced by it.
    health.recordObservation(observation({ windowSeconds: WEEK, remaining: 40 }));
    expect(health.observations(CONNECTION)).toHaveLength(2);
    clock.now += 15 * MINUTE + 1;
    expect(health.quota(CONNECTION, null)?.remaining).not.toBe(0);
    // A later success on the same connection clears the evidence at once.
    health.recordTurn(native, PRINCIPAL, { outcome: 'error', errorClass: 'quota_exhausted' }, 'run-q2');
    expect(health.quota(CONNECTION, null)?.remaining).toBe(0);
    health.recordTurn(native, PRINCIPAL, { outcome: 'stop', errorClass: undefined }, 'run-q3');
    expect(health.observations(CONNECTION).map((entry) => entry.windowSeconds)).toEqual([WEEK]);
  });

  it('lets a success clear only the exhaustion evidence it wrote, and only on a native login', () => {
    const { health } = healthAt();
    const native = { ...provider, authMode: 'native-subscription' as const };
    // Account-wide rows from another source, an unknown window with a reset, and a documented window all survive.
    health.recordObservation(observation({ windowType: 'unknown', windowSeconds: null, remaining: 0, unit: 'unknown', source: 'usage-api', resetAt: null }));
    health.recordObservation(observation({ windowSeconds: WEEK, remaining: 0 }));
    for (const connection of [provider, { ...provider, authMode: 'api-key' as const }, native]) {
      health.recordTurn(connection, PRINCIPAL, { outcome: 'stop', errorClass: undefined }, 'run-s1');
    }
    expect(health.observations(CONNECTION).map((entry) => entry.source).sort()).toEqual(['cli-status', 'usage-api']);
    // A non-native success never clears the evidence; a native one does.
    health.recordTurn(native, PRINCIPAL, { outcome: 'error', errorClass: 'quota_exhausted' }, 'run-s2');
    health.recordTurn({ ...provider, authMode: 'api-key' }, PRINCIPAL, { outcome: 'stop', errorClass: undefined }, 'run-s3');
    expect(health.observations(CONNECTION).filter((entry) => entry.windowSeconds === null && entry.source === 'cli-status')).toHaveLength(1);
    health.recordTurn(native, PRINCIPAL, { outcome: 'stop', errorClass: undefined }, 'run-s4');
    expect(health.observations(CONNECTION).filter((entry) => entry.windowSeconds === null && entry.source === 'cli-status')).toHaveLength(0);
    expect(health.observations(CONNECTION).map((entry) => entry.windowSeconds)).toEqual([WEEK]);
  });

  it('ignores a reported exhaustion on an API-key or organization account and after local cancellation', () => {
    const { health } = healthAt();
    for (const authMode of ['api-key', 'organization'] as const) {
      expect(health.recordTurn({ ...provider, authMode }, PRINCIPAL, { outcome: 'error', errorClass: 'quota_exhausted' }, 'run-q4')).toBe('none');
    }
    expect(health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'quota_exhausted' }, 'run-q5')).toBe('none');
    expect(health.recordTurn({ ...provider, authMode: 'native-subscription' }, PRINCIPAL, { outcome: 'aborted', errorClass: 'quota_exhausted' }, 'run-q6')).toBe('none');
    expect(health.observations(CONNECTION)).toEqual([]);
  });

  it('does not let local cancellation or request faults poison health', () => {
    const { health, store } = healthAt({ breakerThreshold: 1 });
    for (const errorClass of ['aborted', 'budget', 'invalid_request', 'context_length', 'other', 'auth']) {
      health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass }, 'run-8');
    }
    health.recordTurn(provider, PRINCIPAL, { outcome: 'aborted', errorClass: 'server', upstreamStatus: 503 }, 'run-9');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    expect(store.database.prepare('SELECT count(*) AS count FROM runtime_account_health').get()).toEqual({ count: 0 });
  });

  it('opens the provider circuit after consecutive faults, half-opens after its window and reopens on the next fault', () => {
    const { clock, health } = healthAt({ breakerThreshold: 3, breakerOpenMs: 2 * MINUTE });
    const sibling = { connectionId: OTHER, provider: 'anthropic' as const };
    const elsewhere = { connectionId: OTHER, provider: 'openai' as const };
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-10');
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-11');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-12');
    expect(health.reason(provider, PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    // Per provider: another connection of that provider is refused too, another provider is not.
    expect(health.reason(sibling, PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    expect(health.reason(elsewhere, PRINCIPAL)).toBeUndefined();
    clock.now += 2 * MINUTE;
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-13');
    expect(health.reason(provider, PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    clock.now += 2 * MINUTE;
    health.recordTurn(sibling, PRINCIPAL, { outcome: 'stop', errorClass: undefined }, 'run-14');
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-15');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
  });

  it('counts one run\'s retries once, so a single run never opens the circuit or escalates its own backoff', () => {
    const { clock, health } = healthAt({ breakerThreshold: 2, cooldownBaseMs: MINUTE });
    for (let attempt = 0; attempt < 5; attempt += 1) health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-a');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-b');
    expect(health.reason(provider, PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    const throttled = { connectionId: OTHER, provider: 'openai' as const };
    for (let attempt = 0; attempt < 5; attempt += 1) health.recordTurn(throttled, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-c');
    clock.now += MINUTE;
    expect(health.reason(throttled, PRINCIPAL)).toBeUndefined();
  });

  it('keeps a custom endpoint\'s circuit per connection', () => {
    const { health } = healthAt({ breakerThreshold: 1 });
    const custom = { connectionId: CONNECTION, provider: 'custom' as const };
    const otherCustom = { connectionId: OTHER, provider: 'custom' as const };
    health.recordTurn(custom, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-a');
    expect(health.reason(custom, PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    expect(health.reason(otherCustom, PRINCIPAL)).toBeUndefined();
  });

  it('starts a fault streak over after a quiet period', () => {
    const { clock, health } = healthAt({ breakerThreshold: 2, streakResetMs: 5 * MINUTE });
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-16');
    clock.now += 5 * MINUTE + 1;
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-17');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
  });

  it('keeps the health table bounded without ever evicting a live cooldown or open circuit', () => {
    const { clock, health, store } = healthAt({ maxHealthRows: 2, cooldownBaseMs: MINUTE, breakerThreshold: 1 });
    const account = (index: number) => ({ connectionId: `acct_health_bounded_${index}_000000000`, provider: 'anthropic' as const });
    health.recordTurn(account(0), PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-0');
    health.recordTurn(account(1), PRINCIPAL, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, 'run-1');
    // Both rows are live: a third signal is dropped rather than evicting either.
    health.recordTurn(account(2), PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-2');
    expect(store.database.prepare('SELECT count(*) AS count FROM runtime_account_health').get()).toEqual({ count: 2 });
    expect(health.reason(account(0), PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    expect(health.reason(account(2), 'principal-b')).toBeUndefined();
    // Once the cooldown has ended, its row is the one evicted; the open circuit stays.
    clock.now += MINUTE;
    health.recordTurn(account(3), 'principal-b', { outcome: 'error', errorClass: 'rate_limit' }, 'run-3');
    expect(health.reason(account(3), 'principal-b')).toBe('RATE_LIMITED');
    expect(health.reason(account(1), PRINCIPAL)).toBe('PROVIDER_UNAVAILABLE');
    expect(store.database.prepare('SELECT count(*) AS count FROM runtime_account_health').get()).toEqual({ count: 2 });
  });

  it('never counts a free-text server class, the gateway\'s own 502 or 503, or an adapter fault toward the breaker', () => {
    const { health, store } = healthAt({ breakerThreshold: 1 });
    // A runtime's `server` class is a pattern match over text such as "overloaded" or a gateway's own 503.
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'server' }, 'run-overloaded');
    health.recordTurn(provider, PRINCIPAL, { outcome: 'error', errorClass: 'network' }, 'run-adapter');
    expect(classifyTurnForHealth({ outcome: 'error', errorClass: 'server', upstreamStatus: 429 })).toBe('none');
    expect(classifyTurnForHealth({ outcome: 'error', errorClass: 'server', upstreamStatus: 503.5 })).toBe('none');
    expect(health.reason(provider, PRINCIPAL)).toBeUndefined();
    expect(store.database.prepare('SELECT count(*) AS count FROM runtime_account_health').get()).toEqual({ count: 0 });
  });

  it('keeps each principal\'s breaker apart: one principal\'s faults or successes never affect another', () => {
    const { health } = healthAt({ breakerThreshold: 1 });
    const fault = { outcome: 'error', errorClass: 'server', upstreamStatus: 503 };
    health.recordTurn(provider, 'principal-a', fault, 'run-a');
    expect(health.reason(provider, 'principal-a')).toBe('PROVIDER_UNAVAILABLE');
    expect(health.reason({ connectionId: OTHER, provider: 'anthropic' }, 'principal-b')).toBeUndefined();
    health.recordTurn({ connectionId: OTHER, provider: 'anthropic' }, 'principal-b', fault, 'run-b');
    // Principal A's success closes only A's circuit.
    health.recordTurn(provider, 'principal-a', { outcome: 'stop', errorClass: undefined }, 'run-c');
    expect(health.reason(provider, 'principal-a')).toBeUndefined();
    expect(health.reason({ connectionId: OTHER, provider: 'anthropic' }, 'principal-b')).toBe('PROVIDER_UNAVAILABLE');
  });

  it('rejects a policy that is not a positive integer', () => {
    const store = database();
    expect(() => new RuntimeAccountHealth({ database: store.database, policy: { breakerThreshold: 0 } })).toThrow(/breakerThreshold/u);
  });
});

describe('bounded quota polling', () => {
  function poller(poll: (connectionId: string) => Promise<{ observations: readonly unknown[]; retryAfterMs?: number }>, connections = [CONNECTION, OTHER]) {
    const { clock, health } = healthAt();
    const reads: string[] = [];
    const instance = new AccountQuotaPoller({
      health, intervalMs: MINUTE, maxDelayMs: 10 * MINUTE, timeoutMs: 1_000, maxPerTick: 1, now: () => clock.now,
      source: { connections: () => connections, poll: async (connectionId) => { reads.push(connectionId); return poll(connectionId); } }
    });
    return { clock, health, instance, reads };
  }

  it('reads at most maxPerTick connections per tick and never before the interval', async () => {
    const { clock, instance, reads, health } = poller(async (connectionId) => ({ observations: [observation({ connectionId: connectionId as QuotaObservation['connectionId'] })] }));
    expect(await instance.tick()).toBe(1);
    expect(await instance.tick()).toBe(1);
    expect(await instance.tick()).toBe(0);
    expect(reads).toEqual([CONNECTION, OTHER]);
    expect(health.quota(CONNECTION, null)).toBeDefined();
    clock.now += MINUTE;
    expect(await instance.tick()).toBe(1);
  });

  it('honors a retry hint up to its cap and backs off a failing source', async () => {
    let fail = false;
    const { clock, instance } = poller(async () => {
      if (fail) throw new Error('unavailable');
      return { observations: [], retryAfterMs: 5 * MINUTE };
    }, [CONNECTION]);
    await instance.tick();
    expect(instance.nextReadAt(CONNECTION)).toBe(clock.now + 5 * MINUTE);
    clock.now += 5 * MINUTE;
    fail = true;
    await instance.tick();
    expect(instance.nextReadAt(CONNECTION)).toBe(clock.now + 2 * MINUTE);
    clock.now += 2 * MINUTE;
    await instance.tick();
    expect(instance.nextReadAt(CONNECTION)).toBe(clock.now + 4 * MINUTE);
    fail = false;
    clock.now += 4 * MINUTE;
    const huge = new AccountQuotaPoller({
      health: { recordObservation: () => true }, intervalMs: MINUTE, maxDelayMs: 10 * MINUTE, timeoutMs: 1_000, maxPerTick: 1, now: () => clock.now,
      source: { connections: () => [CONNECTION], poll: async () => ({ observations: [], retryAfterMs: 24 * 3600_000 }) }
    });
    await huge.tick();
    expect(huge.nextReadAt(CONNECTION)).toBe(clock.now + 10 * MINUTE);
  });

  it('ends a read that ignores its deadline and backs that connection off', async () => {
    const { clock, instance } = poller(() => new Promise(() => undefined), [CONNECTION]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const tick = instance.tick();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await tick).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(instance.nextReadAt(CONNECTION)).toBe(clock.now + 2 * MINUTE);
  });

  it('reads the longest-waiting connection first, so a later one is never starved', async () => {
    const { clock, instance, reads } = poller(async () => ({ observations: [] }));
    await instance.tick();
    await instance.tick();
    clock.now += 5 * MINUTE;
    await instance.tick();
    await instance.tick();
    expect(reads).toEqual([CONNECTION, OTHER, CONNECTION, OTHER]);
  });

  it('drops a malformed observation and keeps the valid ones', async () => {
    const { instance, health } = poller(async () => ({ observations: [{ connectionId: CONNECTION, remaining: -1 }, observation()] }), [CONNECTION]);
    await instance.tick();
    expect(health.observations(CONNECTION)).toHaveLength(1);
  });
});

describe('admission with quota and health', () => {
  function admissionSetup() {
    const store = database();
    const clock = { now: 1_000_000 };
    const models = new ModelProfileStateRepository(store.database, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
    const connections = new RuntimeAccountConnectionStore(store.database, models);
    const health = new RuntimeAccountHealth({ database: store.database, now: () => clock.now });
    const admission = new RuntimeAccountAdmission({
      database: store.database, connections, now: () => clock.now,
      flags: RuntimeAccountFlagsSchema.parse({ accountAdmission: true }),
      health: (connection, principalId) => health.reason(connection, principalId),
      quota: (connectionId, model) => health.quota(connectionId, model)
    });
    const credentialId = models.createCredential(owner, { label: 'key', provider: 'anthropic', apiKey: `sk-${randomBytes(12).toString('hex')}` }).id;
    const connection = connections.connect(owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credentialId, displayLabel: 'Key'
    });
    const request = (profileModel = 'claude-model') => ({
      principalId: owner, runtimeKind: 'claude-code' as const, projectId: null, profileCredentialId: credentialId, profileModel,
      target: { kind: 'connection' as const, connectionId: connection.connectionId }
    });
    const healthRows = () => store.database.prepare('SELECT count(*) AS count FROM runtime_account_health').get();
    return { clock, health, admission, connection, request, healthRows };
  }

  function reasonOf(run: () => unknown): { code?: string; reason?: string; retryable?: boolean } {
    try {
      run();
    } catch (error) {
      const harness = error as { code?: string; retryable?: boolean; details?: { reason?: string } };
      return { code: harness.code, reason: harness.details?.reason, retryable: harness.retryable };
    }
    throw new Error('expected a refusal');
  }

  it('refuses a throttled connection as a retryable RATE_LIMITED and admits it again once the cooldown ends', () => {
    const context = admissionSetup();
    context.health.recordTurn(context.connection, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-19');
    expect(reasonOf(() => context.admission.admit(context.request()))).toEqual({ code: 'UNAVAILABLE', reason: 'RATE_LIMITED', retryable: true });
    context.clock.now += 30_000;
    expect(context.admission.admit(context.request()).decision.outcome).toBe('admitted');
  });

  it('refuses an open provider circuit as a retryable PROVIDER_UNAVAILABLE', () => {
    const context = admissionSetup();
    for (let index = 0; index < 3; index += 1) context.health.recordTurn(context.connection, context.request().principalId, { outcome: 'error', errorClass: 'server', upstreamStatus: 503 }, `run-${index}`);
    expect(reasonOf(() => context.admission.admit(context.request()))).toEqual({ code: 'UNAVAILABLE', reason: 'PROVIDER_UNAVAILABLE', retryable: true });
  });

  it('refuses an exhausted weekly window until its reset and pins the evidence once admitted', () => {
    const context = admissionSetup();
    const connectionId = context.connection.connectionId;
    context.health.recordObservation(observation({ connectionId, windowSeconds: FIVE_HOURS, remaining: 50 }));
    context.health.recordObservation(observation({ connectionId, windowSeconds: WEEK, remaining: 0, resetAt: 1_000_000 + 3_600_000 }));
    expect(reasonOf(() => context.admission.admit(context.request()))).toMatchObject({ code: 'LIMIT_EXCEEDED', reason: 'QUOTA_EXHAUSTED' });
    context.clock.now += 3_600_000;
    // The weekly window has reset and the five-hour one went stale: nothing is known, so admitted and labelled.
    expect(context.admission.admit(context.request()).decision).toMatchObject({ quotaUnknown: true, attribution: { quotaObservedAt: null } });
    context.health.recordObservation(observation({ connectionId, windowSeconds: FIVE_HOURS, remaining: 40, observedAt: context.clock.now }));
    expect(context.admission.admit(context.request()).decision).toMatchObject({ quotaUnknown: false, attribution: { quotaObservedAt: context.clock.now } });
  });

  it('locks out only the exhausted model', () => {
    const context = admissionSetup();
    context.health.recordObservation(observation({ connectionId: context.connection.connectionId, scope: 'model', model: 'big-model', remaining: 0 }));
    expect(reasonOf(() => context.admission.admit(context.request('big-model')))).toMatchObject({ reason: 'QUOTA_EXHAUSTED' });
    expect(context.admission.admit(context.request('small-model')).decision).toMatchObject({ outcome: 'admitted', quotaUnknown: true });
  });

  it('previews health refusals without writing any health state', () => {
    const context = admissionSetup();
    context.health.recordTurn(context.connection, PRINCIPAL, { outcome: 'error', errorClass: 'rate_limit' }, 'run-21');
    const before = context.healthRows();
    expect(context.admission.preview(context.request())).toMatchObject({ wouldAdmit: null, step: 'health-quota', reason: { code: 'RATE_LIMITED' } });
    expect(context.healthRows()).toEqual(before);
  });
});

describe('account health wiring', () => {
  it('feeds the turns of an admitted run into its account and forgets the account when it is revoked', () => {
    const store = database();
    const models = new ModelProfileStateRepository(store.database, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
    const connections = new RuntimeAccountConnectionStore(store.database, models);
    const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot: join(tmpdir(), 'unused-homes') });
    const agents = RunnerAgentsConfigSchema.parse({
      image: 'agent:test', gatewayUrl: 'http://model-gateway:3210', runtimeAccountAdmissionEnabled: true,
      profiles: [{
        id: 'default', displayName: 'Default', provider: 'test', model: 'test/model', apiMode: 'responses',
        inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
      }]
    });
    const port = accountAdmissionWiring(agents, store.database, connections, broker, { projectOfWorkspace: () => null })!;
    const credentialId = models.createCredential(owner, { label: 'key', provider: 'anthropic', apiKey: `sk-${randomBytes(12).toString('hex')}` }).id;
    const connection = connections.connect(owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credentialId, displayLabel: 'Key'
    });
    const request = {
      principalId: owner, runtimeKind: 'claude-code' as const, projectId: null, profileCredentialId: credentialId, profileModel: null,
      target: { kind: 'connection' as const, connectionId: connection.connectionId }
    };
    const admitted = port.admission.admit(request);
    store.database.exec('BEGIN IMMEDIATE');
    port.admission.commit(admitted, { ownerId: owner, workspaceId: 'ws_test', agentId: 'agent_admitted' });
    store.database.exec('COMMIT');
    // A run that was not admitted on an account never touches health.
    port.observeTurn!(owner, 'agent_other', 1, { outcome: 'error', errorClass: 'rate_limit' });
    expect(port.admission.admit(request).decision.outcome).toBe('admitted');
    // The agent restarted into generation 2; its admission was pinned at generation 1 and still applies.
    port.observeTurn!(owner, 'agent_admitted', 2, { outcome: 'error', errorClass: 'rate_limit' });
    expect(() => port.admission.admit(request)).toThrow(/^RATE_LIMITED/u);
    broker.revoke(owner, connection.connectionId, connection.grantRevision);
    expect(store.database.prepare('SELECT count(*) AS count FROM runtime_account_health').get()).toEqual({ count: 0 });
  });

  it('opens the provider circuit from gateway-relayed 5xx statuses of admitted runs only, each run once', async () => {
    const store = database();
    const models = new ModelProfileStateRepository(store.database, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
    const connections = new RuntimeAccountConnectionStore(store.database, models);
    const broker = new CredentialBroker({ connections, credentials: models, nativeHomeRoot: join(tmpdir(), 'unused-homes') });
    const agents = RunnerAgentsConfigSchema.parse({
      image: 'agent:test', gatewayUrl: 'http://model-gateway:3210', runtimeAccountAdmissionEnabled: true,
      profiles: [{
        id: 'default', displayName: 'Default', provider: 'test', model: 'test/model', apiMode: 'responses',
        inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
      }]
    });
    const port = accountAdmissionWiring(agents, store.database, connections, broker, { projectOfWorkspace: () => null })!;
    const credentialId = models.createCredential(owner, { label: 'key', provider: 'anthropic', apiKey: `sk-${randomBytes(12).toString('hex')}` }).id;
    const connection = connections.connect(owner, {
      provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'api-key', credentialRef: credentialId, displayLabel: 'Key'
    });
    const request = {
      principalId: owner, runtimeKind: 'claude-code' as const, projectId: null, profileCredentialId: credentialId, profileModel: null,
      target: { kind: 'connection' as const, connectionId: connection.connectionId }
    };
    for (const agentId of ['agent_a', 'agent_b', 'agent_c']) {
      const admitted = port.admission.admit(request);
      store.database.exec('BEGIN IMMEDIATE');
      port.admission.commit(admitted, { ownerId: owner, workspaceId: 'ws_test', agentId });
      store.database.exec('COMMIT');
    }
    // A run that was not admitted never reads the gateway.
    const unread = vi.fn(async () => [503]);
    await port.relayUpstreamStatuses!(owner, 'agent_other', 1, unread);
    expect(unread).not.toHaveBeenCalled();
    // One run's repeated faults count once, so two runs leave the circuit closed.
    await port.relayUpstreamStatuses!(owner, 'agent_a', 1, async () => [503, 502, 500]);
    await port.relayUpstreamStatuses!(owner, 'agent_b', 1, async () => [529]);
    expect(port.admission.admit(request).decision.outcome).toBe('admitted');
    await port.relayUpstreamStatuses!(owner, 'agent_c', 1, async () => [503]);
    expect(() => port.admission.admit(request)).toThrow(/^PROVIDER_UNAVAILABLE/u);
  });

  it('refuses the same native login with QUOTA_EXHAUSTED after its admitted run reports exhaustion, and never another account', () => {
    const store = database();
    const models = new ModelProfileStateRepository(store.database, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
    const owner = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
    const connections = new RuntimeAccountConnectionStore(store.database, models);
    const homes = mkdtempSync(join(tmpdir(), 'native-homes-'));
    cleanups.push(() => rmSync(homes, { recursive: true, force: true }));
    const broker = new CredentialBroker({
      connections, credentials: models, nativeHomeRoot: homes,
      flags: RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { 'claude-code': true } })
    });
    const agents = RunnerAgentsConfigSchema.parse({
      image: 'agent:test', gatewayUrl: 'http://model-gateway:3210', runtimeAccountAdmissionEnabled: true, claudeCodeRuntimeEnabled: true, claudeCodeNativeLoginEnabled: true,
      profiles: [{
        id: 'default', displayName: 'Default', provider: 'test', model: 'test/model', apiMode: 'responses',
        inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
        maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
      }]
    });
    const port = accountAdmissionWiring(agents, store.database, connections, broker, { projectOfWorkspace: () => null })!;
    const signIn = (label: string) => {
      const created = connections.connect(owner, {
        provider: 'anthropic', runtimeKinds: ['claude-code'], authMode: 'native-subscription', credentialRef: null, displayLabel: label
      });
      return connections.recordCheck(owner, created.connectionId, 'active', true);
    };
    const plan = signIn('Plan');
    const second = signIn('Second plan');
    const request = (connectionId: string) => ({
      principalId: owner, runtimeKind: 'claude-code' as const, projectId: null, profileCredentialId: null, profileModel: null,
      target: { kind: 'connection' as const, connectionId }
    });
    const admitted = port.admission.admit(request(plan.connectionId));
    store.database.exec('BEGIN IMMEDIATE');
    port.admission.commit(admitted, { ownerId: owner, workspaceId: 'ws_test', agentId: 'agent_native' });
    store.database.exec('COMMIT');
    port.observeTurn!(owner, 'agent_native', 1, { outcome: 'error', errorClass: 'quota_exhausted' });
    // The exhausted login is refused, never replaced by the owner's other login.
    expect(() => port.admission.admit(request(plan.connectionId))).toThrow(/^QUOTA_EXHAUSTED/u);
    expect(port.admission.admit(request(second.connectionId)).decision.outcome).toBe('admitted');
    // Revoking the exhausted login forgets its evidence with it.
    broker.revoke(owner, plan.connectionId, plan.grantRevision);
    expect(store.database.prepare('SELECT count(*) AS count FROM runtime_account_quota WHERE connection_id = ?').get(plan.connectionId)).toEqual({ count: 0 });
  });
});
