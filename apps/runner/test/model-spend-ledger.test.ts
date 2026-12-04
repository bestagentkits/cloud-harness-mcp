import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLeaseSettlement } from '../src/agent-gateway-control.js';
import {
  MODEL_SPEND_RETENTION_MS,
  ModelSpendLedger,
  initializeModelSpendSchema,
  savedProfileSpendKey,
  staticProfileSpendKey,
  type ModelSpendAdmission
} from '../src/model-spend-ledger.js';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

const NOW = Date.parse('2026-10-17T12:00:00.000Z');
let sequence = 0;

function ledgerFixture() {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  const log = vi.fn();
  const ledger = new ModelSpendLedger(database, { log });
  return { database, ledger, log };
}

function admission(overrides: Partial<ModelSpendAdmission> = {}): ModelSpendAdmission {
  sequence += 1;
  return {
    leaseId: `lease_${String(sequence).padStart(24, '0')}`,
    principalId: 'principal-a',
    profileKey: savedProfileSpendKey('profile-a'),
    revisionId: null,
    agentId: `agent_${String(sequence).padStart(24, '0')}`,
    workspaceId: 'ws_workspace',
    reservedMicros: 100,
    now: NOW,
    ...overrides
  };
}

function settlement(leaseId: string, overrides: Partial<AgentLeaseSettlement> = {}): AgentLeaseSettlement {
  return {
    leaseId, reason: 'revoked', settledAt: NOW, initialInputTokens: 1_000, initialOutputTokens: 1_000, initialCostMicros: 100,
    costMicros: 40, overrunCostMicros: 0, promptTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 5,
    reasoningTokens: 3, requests: 1, requestsWithoutUsage: 0, ...overrides
  };
}

describe('ModelSpendLedger', () => {
  it('initialises its schema idempotently and keeps existing rows', () => {
    const { database, ledger } = ledgerFixture();
    ledger.admit(admission({ leaseId: 'lease-kept' }));
    initializeModelSpendSchema(database);
    const reopened = new ModelSpendLedger(database, { log: vi.fn() });
    expect(reopened.find('lease-kept')).toMatchObject({ state: 'reserved', reservedMicros: 100 });
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'model_spend_%' ORDER BY name").all();
    expect(tables).toEqual([{ name: 'model_spend_ledger' }, { name: 'model_spend_policies' }]);
  });

  it('sums each UTC window separately across a day and month boundary', () => {
    const { ledger } = ledgerFixture();
    const lastMoment = Date.parse('2026-10-31T23:59:59.999Z');
    const firstMoment = Date.parse('2026-11-01T00:00:00.000Z');
    ledger.admit(admission({ now: Date.parse('2026-10-30T08:00:00.000Z'), reservedMicros: 7 }));
    ledger.admit(admission({ now: lastMoment, reservedMicros: 100 }));
    ledger.admit(admission({ now: firstMoment, reservedMicros: 30 }));
    expect(ledger.windowTotals('principal-a', null, 'day', lastMoment).committedMicros).toBe(100);
    expect(ledger.windowTotals('principal-a', null, 'month', lastMoment).committedMicros).toBe(107);
    expect(ledger.windowTotals('principal-a', null, 'day', firstMoment).committedMicros).toBe(30);
    expect(ledger.windowTotals('principal-a', null, 'month', firstMoment).committedMicros).toBe(30);
    expect(ledger.find(`lease_${String(sequence - 1).padStart(24, '0')}`)).toMatchObject({ dayKey: '2026-10-31', monthKey: '2026-10' });
  });

  it.each([
    { scope: 'principal', period: 'day' as const, profileId: undefined },
    { scope: 'principal', period: 'month' as const, profileId: undefined },
    { scope: 'profile', period: 'day' as const, profileId: 'profile-a' },
    { scope: 'profile', period: 'month' as const, profileId: 'profile-a' }
  ])('admits up to the $scope $period limit and refuses one micro more', ({ period, profileId }) => {
    const { ledger, database } = ledgerFixture();
    ledger.setPolicy('principal-a', { ...(profileId ? { profileId } : {}), period, limitMicros: 1_000 }, NOW);
    ledger.admit(admission({ reservedMicros: 400 }));
    ledger.admit(admission({ reservedMicros: 600 }));
    const refused = admission({ reservedMicros: 1 });
    expect(() => ledger.admit(refused)).toThrow(expect.objectContaining({
      code: 'LIMIT_EXCEEDED',
      status: 429,
      retryable: false,
      message: expect.stringMatching(new RegExp(`model spend policy \\(${profileId ? 'profile profile-a' : 'principal'}, ${period}\\) would be exceeded; estimated committed 1000 of 1000`))
    }));
    expect(ledger.find(refused.leaseId)).toBeUndefined();
    // Other principals are never counted against the policy, and a profile policy leaves other profiles alone.
    expect(() => ledger.admit(admission({ principalId: 'principal-b', reservedMicros: 1_000 }))).not.toThrow();
    if (profileId) expect(() => ledger.admit(admission({ profileKey: savedProfileSpendKey('profile-b'), reservedMicros: 1_000 }))).not.toThrow();
    expect((database.prepare('SELECT COUNT(*) AS count FROM model_spend_ledger').get() as { count: number }).count).toBe(profileId ? 4 : 3);
  });

  it('releases a row whose lease was never issued and stops counting it', () => {
    const { ledger } = ledgerFixture();
    const entry = admission({ reservedMicros: 500 });
    ledger.admit(entry);
    expect(ledger.settle(entry.leaseId, { revoked: false, gatewayBootId: 'boot-1' }, NOW)).toMatchObject({ state: 'released', chargedMicros: 0 });
    expect(ledger.windowTotals('principal-a', null, 'day', NOW).committedMicros).toBe(0);
  });

  it('leaves a possibly issued lease without a settlement unreconciled at its reservation', () => {
    const { ledger } = ledgerFixture();
    const entry = admission({ reservedMicros: 500 });
    ledger.admit(entry);
    ledger.markIssuing(entry.leaseId);
    expect(ledger.settle(entry.leaseId, undefined, NOW)).toMatchObject({ state: 'unreconciled', chargedMicros: 500 });
    expect(ledger.windowTotals('principal-a', null, 'day', NOW)).toEqual({
      settledMicros: 0, reservedMicros: 0, unreconciledMicros: 500, committedMicros: 500
    });
  });

  it('releases a refused issue at zero, and leaves any other row alone', () => {
    const { ledger } = ledgerFixture();
    const refused = admission({ reservedMicros: 500 });
    const reserved = admission({ reservedMicros: 500 });
    ledger.admit(refused);
    ledger.admit(reserved);
    ledger.markIssuing(refused.leaseId);
    ledger.releaseRefusedIssue(refused.leaseId, NOW + 1);
    ledger.releaseRefusedIssue(reserved.leaseId, NOW + 1);
    expect(ledger.find(refused.leaseId)).toMatchObject({ state: 'released', chargedMicros: 0, settledAt: NOW + 1 });
    expect(ledger.find(reserved.leaseId)).toMatchObject({ state: 'reserved', chargedMicros: null });
    expect(ledger.settle(refused.leaseId, undefined, NOW + 2)).toMatchObject({ state: 'released', chargedMicros: 0 });
  });

  it('settles at the gateway cost, including an overrun above the reservation', () => {
    const { ledger, database } = ledgerFixture();
    const entry = admission({ reservedMicros: 100 });
    ledger.admit(entry);
    ledger.markIssuing(entry.leaseId);
    ledger.recordGatewayBoot(entry.leaseId, 'boot-1');
    const settled = ledger.settle(entry.leaseId, {
      revoked: true, gatewayBootId: 'boot-1', settlement: settlement(entry.leaseId, { costMicros: 130, overrunCostMicros: 30 })
    }, NOW + 5);
    expect(settled).toMatchObject({ state: 'settled', chargedMicros: 130, settledAt: NOW + 5, gatewayBootId: 'boot-1' });
    expect(database.prepare('SELECT prompt_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens FROM model_spend_ledger WHERE lease_id=?')
      .get(entry.leaseId)).toEqual({ prompt_tokens: 10, cache_read_tokens: 2, cache_write_tokens: 1, output_tokens: 5, reasoning_tokens: 3 });
    expect(ledger.windowTotals('principal-a', savedProfileSpendKey('profile-a'), 'month', NOW)).toMatchObject({ settledMicros: 130, committedMicros: 130 });
  });

  it('settles under the gateway cost only when every request reported usage', () => {
    const { ledger } = ledgerFixture();
    const entry = admission({ reservedMicros: 100 });
    ledger.admit(entry);
    ledger.markIssuing(entry.leaseId);
    expect(ledger.settle(entry.leaseId, {
      revoked: true, settlement: settlement(entry.leaseId, { costMicros: 40, requestsWithoutUsage: 1 })
    }, NOW)).toMatchObject({ state: 'settled', chargedMicros: 100 });
  });

  it('never applies a profile policy to a static profile that shares its id', () => {
    const { ledger } = ledgerFixture();
    ledger.setPolicy('principal-a', { profileId: 'profile-a', period: 'day', limitMicros: 100 }, NOW);
    expect(() => ledger.admit(admission({ profileKey: staticProfileSpendKey('profile-a'), reservedMicros: 1_000 }))).not.toThrow();
    ledger.admit(admission({ reservedMicros: 100 }));
    expect(ledger.windowTotals('principal-a', savedProfileSpendKey('profile-a'), 'day', NOW).committedMicros).toBe(100);
    expect(ledger.windowTotals('principal-a', null, 'day', NOW).committedMicros).toBe(1_100);
  });

  it.each([
    ['reserved', false],
    ['issuing', true]
  ])('charges the reservation for a settlement the runner could not trust, from a %s row', (_state, issuing) => {
    const { ledger } = ledgerFixture();
    const entry = admission({ reservedMicros: 100 });
    ledger.admit(entry);
    if (issuing) ledger.markIssuing(entry.leaseId);
    // Even a row never marked issuing has a lease the gateway answered for, so it is not released.
    expect(ledger.settle(entry.leaseId, { revoked: true, gatewayBootId: 'boot-1', settlementInvalid: true }, NOW))
      .toMatchObject({ state: 'unreconciled', chargedMicros: 100 });
  });

  it('answers every window total and policy check from an index range, not a scan of the principal', () => {
    const { database, ledger } = ledgerFixture();
    ledger.setPolicy('principal-a', { period: 'day', limitMicros: 1_000 }, NOW);
    ledger.setPolicy('principal-a', { profileId: 'profile-a', period: 'day', limitMicros: 1_000 }, NOW);
    const plans: string[] = [];
    const prepare = database.prepare.bind(database);
    const spy = vi.spyOn(database, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('FROM model_spend_ledger WHERE') && sql.includes('SUM(')) {
        // Bind the same values the real statement gets, with the plan of the statement itself.
        const statement = prepare(sql);
        return {
          get: (...args: unknown[]) => {
            const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as Array<{ detail: string }>;
            plans.push(plan.map((row) => row.detail).join(' | '));
            return statement.get(...(args as never[]));
          }
        } as unknown as ReturnType<typeof prepare>;
      }
      return prepare(sql);
    });
    try {
      ledger.admit(admission());
      for (const period of ['day', 'month'] as const) {
        ledger.windowTotals('principal-a', null, period, NOW);
        ledger.windowTotals('principal-a', savedProfileSpendKey('profile-a'), period, NOW);
      }
    } finally {
      spy.mockRestore();
    }
    expect(plans.length).toBeGreaterThanOrEqual(6);
    for (const plan of plans) {
      expect(plan).toMatch(/USING INDEX model_spend_ledger_(principal|profile)_month \(principal_id=\? AND (profile_key=\? AND )?month_key=\?\)/);
    }
    expect(plans.some((plan) => plan.includes('model_spend_ledger_profile_month (principal_id=? AND profile_key=? AND month_key=?)'))).toBe(true);
  });

  it('does not trust a settlement from a different gateway boot', () => {
    const { ledger } = ledgerFixture();
    const entry = admission({ reservedMicros: 100 });
    ledger.admit(entry);
    ledger.markIssuing(entry.leaseId);
    ledger.recordGatewayBoot(entry.leaseId, 'boot-1');
    expect(ledger.settle(entry.leaseId, {
      revoked: true, gatewayBootId: 'boot-2', settlement: settlement(entry.leaseId, { costMicros: 1 })
    }, NOW)).toMatchObject({ state: 'unreconciled', chargedMicros: 100 });
  });

  it('never changes a closed row again', () => {
    const { ledger } = ledgerFixture();
    const entry = admission({ reservedMicros: 100 });
    ledger.admit(entry);
    ledger.markIssuing(entry.leaseId);
    ledger.settle(entry.leaseId, { revoked: true, settlement: settlement(entry.leaseId, { costMicros: 40 }) }, NOW);
    expect(ledger.settle(entry.leaseId, undefined, NOW + 1)).toMatchObject({ state: 'settled', chargedMicros: 40, settledAt: NOW });
    expect(ledger.settle('lease-unknown', undefined, NOW)).toBeUndefined();
  });

  it('prunes closed rows past the retention horizon and keeps open ones', () => {
    const { ledger } = ledgerFixture();
    const old = NOW - MODEL_SPEND_RETENTION_MS - 1;
    const closed = admission({ now: old });
    const open = admission({ now: old });
    const recent = admission();
    for (const entry of [closed, open, recent]) ledger.admit(entry);
    ledger.settle(closed.leaseId, undefined, old);
    ledger.settle(recent.leaseId, undefined, NOW);
    expect(ledger.prune(NOW)).toBe(1);
    expect(ledger.find(closed.leaseId)).toBeUndefined();
    expect(ledger.find(open.leaseId)).toMatchObject({ state: 'reserved' });
    expect(ledger.find(recent.leaseId)).toMatchObject({ state: 'released' });
  });

  it('lists open rows older than the cutoff, oldest first', () => {
    const { ledger } = ledgerFixture();
    const older = admission({ now: NOW - 120_000 });
    const old = admission({ now: NOW - 61_000 });
    const fresh = admission({ now: NOW });
    const closed = admission({ now: NOW - 200_000 });
    for (const entry of [fresh, old, older, closed]) ledger.admit(entry);
    ledger.settle(closed.leaseId, undefined, NOW);
    expect(ledger.listOpen(NOW - 60_000, 10).map((entry) => entry.leaseId)).toEqual([older.leaseId, old.leaseId]);
  });

  it('logs a threshold crossing once, from admission or from settlement, with identifiers only', () => {
    const { ledger, log } = ledgerFixture();
    const policy = ledger.setPolicy('principal-a', { period: 'month', limitMicros: 1_000 }, NOW);
    ledger.reportThresholds(ledger.admit(admission({ reservedMicros: 500 })));
    expect(log).not.toHaveBeenCalled();
    ledger.reportThresholds(ledger.admit(admission({ reservedMicros: 300 })));
    ledger.reportThresholds(ledger.admit(admission({ reservedMicros: 100 })));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      msg: 'model spend threshold reached', isEstimate: true, policyId: policy.id, principalId: 'principal-a',
      profileId: null, period: 'month', window: '2026-10', warnPercent: 80
    });

    const settling = ledgerFixture();
    settling.ledger.setPolicy('principal-a', { profileId: 'profile-a', period: 'day', limitMicros: 1_000, warnPercent: 50 }, NOW);
    const entry = admission({ reservedMicros: 400 });
    settling.ledger.reportThresholds(settling.ledger.admit(entry));
    settling.ledger.markIssuing(entry.leaseId);
    settling.ledger.settle(entry.leaseId, { revoked: true, settlement: settlement(entry.leaseId, { costMicros: 600 }) }, NOW);
    expect(settling.log).toHaveBeenCalledTimes(1);
    expect(settling.log).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'profile-a', period: 'day', window: '2026-10-17', warnPercent: 50 }));
  });

  it('keeps one policy per scope and period, guarded by its generation', () => {
    const { ledger } = ledgerFixture();
    const created = ledger.setPolicy('principal-a', { period: 'day', limitMicros: 10 }, NOW);
    expect(created).toMatchObject({ profileId: null, period: 'day', limitMicros: 10, warnPercent: 80, generation: 1 });
    expect(() => ledger.setPolicy('principal-a', { period: 'day', limitMicros: 20 }, NOW)).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    const updated = ledger.setPolicy('principal-a', { policyId: created.id, period: 'day', limitMicros: 20, warnPercent: 90, expectedGeneration: 1 }, NOW + 1);
    expect(updated).toMatchObject({ id: created.id, limitMicros: 20, warnPercent: 90, generation: 2, updatedAt: NOW + 1 });
    // An update that omits warnPercent keeps the current one.
    expect(ledger.setPolicy('principal-a', { policyId: created.id, period: 'day', limitMicros: 20, expectedGeneration: 2 }, NOW + 2))
      .toMatchObject({ warnPercent: 90, generation: 3 });
    // An update keeps the policy's scope and period.
    for (const moved of [{ profileId: 'profile-a', period: 'day' }, { period: 'month' }]) {
      expect(() => ledger.setPolicy('principal-a', { ...moved, policyId: created.id, limitMicros: 5, expectedGeneration: 3 }, NOW))
        .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    }
    // An unknown policy is missing, unless another policy holds the scope and period it names.
    const unknownId = `msp_${'f'.repeat(32)}`;
    expect(() => ledger.setPolicy('principal-a', { policyId: unknownId, period: 'month', limitMicros: 5, expectedGeneration: 1 }, NOW))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => ledger.setPolicy('principal-a', { policyId: unknownId, period: 'day', limitMicros: 5, expectedGeneration: 1 }, NOW))
      .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => ledger.setPolicy('principal-b', { policyId: created.id, period: 'day', limitMicros: 5, expectedGeneration: 3 }, NOW))
      .toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(ledger.listPolicies('principal-a')).toEqual([expect.objectContaining({ id: created.id, profileId: null, period: 'day', limitMicros: 20, generation: 3 })]);
    ledger.setPolicy('principal-a', { profileId: 'profile-a', period: 'day', limitMicros: 5 }, NOW);
    expect(ledger.listPolicies('principal-a')).toHaveLength(2);
    expect(ledger.listPolicies('principal-b')).toEqual([]);
    expect(() => ledger.deletePolicy('principal-b', { policyId: created.id, expectedGeneration: 3 })).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() => ledger.deletePolicy('principal-a', { policyId: created.id, expectedGeneration: 2 })).toThrow(expect.objectContaining({ code: 'CONFLICT' }));
    ledger.deletePolicy('principal-a', { policyId: created.id, expectedGeneration: 3 });
    expect(ledger.listPolicies('principal-a').map((policy) => policy.profileId)).toEqual(['profile-a']);
  });

  it('caps the number of policies per principal', () => {
    const { ledger } = ledgerFixture();
    for (let index = 0; index < 32; index += 1) {
      for (const period of ['day', 'month'] as const) ledger.setPolicy('principal-a', { profileId: `profile-${index}`, period, limitMicros: 1 }, NOW);
    }
    expect(() => ledger.setPolicy('principal-a', { period: 'day', limitMicros: 1 }, NOW)).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });

  it('adds lineage_root_id additively to a pre-migration table and still counts pre-migration root rows', () => {
    const database = new DatabaseSync(':memory:');
    databases.push(database);
    // Simulate a pre-migration table created before lineage_root_id existed.
    database.exec(`
      CREATE TABLE model_spend_ledger (
        lease_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        profile_key TEXT NOT NULL,
        revision_id TEXT,
        agent_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        day_key TEXT NOT NULL,
        month_key TEXT NOT NULL,
        reserved_micros INTEGER NOT NULL CHECK(reserved_micros >= 0),
        state TEXT NOT NULL CHECK(state IN ('reserved', 'issuing', 'settled', 'unreconciled', 'released')),
        charged_micros INTEGER CHECK(charged_micros IS NULL OR charged_micros >= 0),
        prompt_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        gateway_boot_id TEXT,
        created_at INTEGER NOT NULL,
        settled_at INTEGER
      );
    `);
    const rootId = `agent_${'a'.repeat(24)}`;
    database.prepare(`INSERT INTO model_spend_ledger
      (lease_id, principal_id, profile_key, revision_id, agent_id, workspace_id, day_key, month_key,
       reserved_micros, state, charged_micros, gateway_boot_id, created_at, settled_at)
      VALUES ('lease_legacy', 'principal-a', 'static:default', NULL, ?, 'ws_1', '2026-10-17', '2026-10',
              500, 'settled', 250, 'boot-1', ?, ?)`).run(rootId, NOW, NOW);

    const ledger = new ModelSpendLedger(database, { log: vi.fn() });
    expect(ledger.find('lease_legacy')).toMatchObject({ agentId: rootId, lineageRootId: null, chargedMicros: 250 });
    expect(ledger.lineageTotals('principal-a', rootId)).toEqual({
      settledMicros: 250, reservedMicros: 0, unreconciledMicros: 0, committedMicros: 250
    });

    // A continuation admitted after migration adds on top of the pre-migration root row.
    const successor = admission({ agentId: `agent_${'b'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 300 });
    ledger.admit(successor);
    expect(ledger.find(successor.leaseId)?.lineageRootId).toBe(rootId);
    expect(ledger.lineageTotals('principal-a', rootId)).toEqual({
      settledMicros: 250, reservedMicros: 300, unreconciledMicros: 0, committedMicros: 550
    });
  });

  it('tracks cumulative lineage totals across settled, reserved, unreconciled and released rows per principal', () => {
    const { ledger } = ledgerFixture();
    const rootId = `agent_${'c'.repeat(24)}`;
    const root = admission({ agentId: rootId, lineageRootId: rootId, reservedMicros: 400 });
    const child = admission({ agentId: `agent_${'d'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 300 });
    const continuation = admission({ agentId: `agent_${'e'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 250 });
    const cancelledBeforeIssue = admission({ agentId: `agent_${'f'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 900 });
    const otherPrincipal = admission({ principalId: 'principal-b', agentId: rootId, lineageRootId: rootId, reservedMicros: 5_000 });
    const otherLineage = admission({ agentId: `agent_${'g'.repeat(24)}`, reservedMicros: 7_000 });

    ledger.admit(root);
    ledger.admit(child);
    ledger.admit(continuation);
    ledger.admit(cancelledBeforeIssue);
    ledger.admit(otherPrincipal);
    ledger.admit(otherLineage);

    ledger.markIssuing(root.leaseId);
    ledger.settle(root.leaseId, { revoked: true, gatewayBootId: 'boot-1', settlement: settlement(root.leaseId, { costMicros: 120 }) }, NOW);
    ledger.markIssuing(child.leaseId);
    ledger.settle(child.leaseId, undefined, NOW); // unreconciled at 300
    ledger.settle(cancelledBeforeIssue.leaseId, { revoked: false, gatewayBootId: 'boot-1' }, NOW); // released at 0

    expect(ledger.lineageTotals('principal-a', rootId)).toEqual({
      settledMicros: 120,
      reservedMicros: 250,
      unreconciledMicros: 300,
      committedMicros: 670
    });
    expect(ledger.lineageTotals('principal-b', rootId).committedMicros).toBe(5_000);
  });

  it('enforces lineageLimitMicros atomically at admission and frees headroom on settlement', () => {
    const { ledger } = ledgerFixture();
    const rootId = `agent_${'h'.repeat(24)}`;
    const first = admission({ agentId: rootId, lineageRootId: rootId, reservedMicros: 600, lineageLimitMicros: 1_000 });
    ledger.admit(first);

    const refused = admission({ agentId: `agent_${'i'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 401, lineageLimitMicros: 1_000 });
    expect(() => ledger.admit(refused)).toThrow(expect.objectContaining({
      code: 'LIMIT_EXCEEDED',
      status: 429,
      retryable: false,
      message: expect.stringMatching(new RegExp(`agent lineage spend ceiling would be exceeded; estimated committed 600 of 1000 micros for lineage ${rootId}, so at most 400 micros of headroom remain`))
    }));
    expect(ledger.find(refused.leaseId)).toBeUndefined();

    // Settling the first run at actual cost 150 frees 450 micros of headroom (850 left).
    ledger.markIssuing(first.leaseId);
    ledger.settle(first.leaseId, { revoked: true, gatewayBootId: 'boot-1', settlement: settlement(first.leaseId, { costMicros: 150 }) }, NOW);
    const second = admission({ agentId: `agent_${'j'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 850, lineageLimitMicros: 1_000 });
    expect(() => ledger.admit(second)).not.toThrow();
    expect(ledger.lineageTotals('principal-a', rootId)).toEqual({
      settledMicros: 150, reservedMicros: 850, unreconciledMicros: 0, committedMicros: 1_000
    });

    // Reject invalid negative ceiling.
    expect(() => ledger.admit(admission({ lineageLimitMicros: -1 }))).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('clamps headroom at zero after an overrun settlement and refuses even zero-cost spawns', () => {
    const { ledger } = ledgerFixture();
    const rootId = `agent_${'k'.repeat(24)}`;
    const first = admission({ agentId: rootId, lineageRootId: rootId, reservedMicros: 500, lineageLimitMicros: 600 });
    ledger.admit(first);
    ledger.markIssuing(first.leaseId);
    // Gateway settlement reports an overrun above both the run reservation and the lineage ceiling.
    ledger.settle(first.leaseId, {
      revoked: true,
      gatewayBootId: 'boot-1',
      settlement: settlement(first.leaseId, { costMicros: 750, overrunCostMicros: 250 })
    }, NOW);
    expect(ledger.lineageTotals('principal-a', rootId)).toEqual({
      settledMicros: 750, reservedMicros: 0, unreconciledMicros: 0, committedMicros: 750
    });
    expect(() => ledger.admit(admission({ agentId: `agent_${'l'.repeat(24)}`, lineageRootId: rootId, reservedMicros: 0, lineageLimitMicros: 600 })))
      .toThrow(expect.objectContaining({
        code: 'LIMIT_EXCEEDED',
        status: 429,
        retryable: false,
        message: expect.stringContaining('so at most 0 micros of headroom remain')
      }));
  });

  it('uses exact index seeks for both lineageTotals branches without scanning principal history', () => {
    const { database } = ledgerFixture();
    const rootId = `agent_${'m'.repeat(24)}`;
    const plan = database.prepare(`EXPLAIN QUERY PLAN
      SELECT COALESCE(SUM(settled), 0) FROM (
        SELECT CASE WHEN state='settled' THEN charged_micros ELSE 0 END AS settled
        FROM model_spend_ledger WHERE principal_id=? AND lineage_root_id=?
        UNION ALL
        SELECT CASE WHEN state='settled' THEN charged_micros ELSE 0 END AS settled
        FROM model_spend_ledger WHERE principal_id=? AND lineage_root_id IS NULL AND agent_id=?
      )`).all('principal-a', rootId, 'principal-a', rootId) as Array<{ detail: string }>;
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toContain('USING INDEX model_spend_ledger_lineage');
    expect(details).toContain('USING INDEX model_spend_ledger_legacy_agent');
    expect(details).not.toContain('SCAN model_spend_ledger');
  });
});
