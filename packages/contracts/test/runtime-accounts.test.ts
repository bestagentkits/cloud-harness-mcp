import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as contracts from '../src/index.js';
import * as accounts from '../src/runtime-accounts.js';
import {
  AccountConnectionSchema,
  AccountPoolSchema,
  AccountReasonCodeSchema,
  AdmissionCandidateEvaluationSchema,
  AdmissionDecisionSchema,
  AdmissionRoutePreviewSchema,
  AgentModelProfileInputSchema,
  AgentModelProfileMetadataSchema,
  AgentModelProfileRevisionSchema,
  AgentMissionStateSchema,
  ManagedCliRuntimeIdSchema,
  ModelProfileBindingSchema,
  QuotaObservationSchema,
  RuntimeAccountFlagsSchema,
  modelProfileBindingOf
} from '../src/index.js';

const acct = (n: number) => `acct_${String(n).padStart(24, '0')}`;
const pool = `pool_${'p'.repeat(24)}`;
const cred = 'cred_12345678901234567890';
const now = 1_765_000_000_000;

const connection = (overrides: Record<string, unknown> = {}) => ({
  connectionId: acct(1),
  provider: 'anthropic',
  runtimeKinds: ['claude-code'],
  authMode: 'api-key',
  credentialRef: cred,
  ownership: { kind: 'personal', principalId: 'p_owner' },
  status: 'active',
  grantRevision: 1,
  lastVerifiedAt: null,
  observedPlan: null,
  permittedUse: 'self-hosted-owner',
  displayLabel: 'Anthropic key',
  createdAt: now,
  updatedAt: now,
  ...overrides
});

const poolRecord = (overrides: Record<string, unknown> = {}) => ({
  poolId: pool,
  ownership: { kind: 'organization', organizationId: 'org_1', projectId: 'proj_1' },
  displayLabel: 'Team pool',
  allowlist: [acct(1), acct(2)],
  preference: [acct(2), acct(1)],
  strictPin: null,
  selection: 'strict-priority',
  constraints: { models: ['claude-sonnet'], protocols: ['messages'], capabilities: [], dataPolicy: null },
  billingClass: 'organization',
  budgetRef: null,
  generation: 1,
  createdAt: now,
  updatedAt: now,
  ...overrides
});

const SECRET_NAME = /secret|passw(or)?d|api_?key|token|private_?key|authori[sz]ation|cookie|bearer|^credentials?$|session_?key|client_?secret/iu;

// Schema kinds that hold no nested object keys.
const LEAF_KINDS = new Set(['string', 'number', 'int', 'boolean', 'bigint', 'date', 'enum', 'literal', 'null', 'undefined', 'void', 'never', 'nan', 'symbol', 'transform', 'template_literal']);
// Fields under which a wrapper kind keeps its child schemas.
const CHILD_FIELDS = ['innerType', 'in', 'out', 'element', 'valueType', 'keyType', 'left', 'right', 'rest', 'catchall'];
const WRAPPER_KINDS = new Set(['object', 'array', 'tuple', 'union', 'record', 'map', 'set', 'intersection', 'pipe', 'lazy', 'optional', 'nullable', 'default', 'prefault', 'catch', 'readonly', 'nonoptional', 'success', 'promise']);

// Walks a Zod 4 schema and collects every object key it can accept. It fails closed on a
// schema kind it does not know, so a new wrapper cannot hide a field from the check.
function collectKeys(schema: z.ZodType, seen = new Set<z.ZodType>(), out = new Set<string>()): Set<string> {
  if (seen.has(schema)) return out;
  seen.add(schema);
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
  const kind = def.type as string;
  if (LEAF_KINDS.has(kind)) return out;
  if (!WRAPPER_KINDS.has(kind)) throw new Error(`secret walker does not know schema kind ${kind}`);
  const visit = (value: unknown) => {
    if (value instanceof z.ZodType) collectKeys(value, seen, out);
  };
  if (kind === 'object') {
    for (const [key, child] of Object.entries(def.shape as Record<string, z.ZodType>)) {
      out.add(key);
      visit(child);
    }
  }
  if (kind === 'lazy') visit((def.getter as () => unknown)());
  for (const field of CHILD_FIELDS) visit(def[field]);
  if (Array.isArray(def.options)) def.options.forEach(visit);
  if (Array.isArray(def.items)) def.items.forEach(visit);
  return out;
}
describe('runtime account contracts', () => {
  it('declares no secret-like field in any account schema', () => {
    const schemas = Object.entries(accounts).filter(([, value]) => value instanceof z.ZodType) as Array<[string, z.ZodType]>;
    expect(schemas.length).toBeGreaterThan(10);
    for (const [name, schema] of schemas) {
      const offending = [...collectKeys(schema)].filter((key) => SECRET_NAME.test(key));
      expect(offending, name).toEqual([]);
    }
  });

  it('the secret walker detects a secret field and reaches nested shapes', () => {
    const leaky = z.object({ outer: z.array(z.union([z.object({ apiKey: z.string() }), z.null()])).optional() });
    expect([...collectKeys(leaky)].filter((key) => SECRET_NAME.test(key))).toEqual(['apiKey']);
    expect(collectKeys(AccountConnectionSchema).has('principalId')).toBe(true);
    const secretsIn = (schema: z.ZodType) => [...collectKeys(schema)].filter((key) => SECRET_NAME.test(key));
    expect(secretsIn(z.lazy(() => z.object({ token: z.string() })))).toEqual(['token']);
    expect(secretsIn(z.tuple([z.string()], z.object({ password: z.string() })))).toEqual(['password']);
    expect(secretsIn(z.object({}).catchall(z.object({ clientSecret: z.string() })))).toEqual(['clientSecret']);
    expect(() => collectKeys(z.custom<string>(() => true))).toThrow(/does not know/u);
  });

  it('rejects any extra field, so a secret cannot be smuggled into a record', () => {
    expect(AccountConnectionSchema.safeParse(connection({ apiKey: 'x' })).success).toBe(false);
    expect(AccountPoolSchema.safeParse(poolRecord({ token: 'x' })).success).toBe(false);
  });

  it('validates account connections and their credential reference', () => {
    expect(AccountConnectionSchema.parse(connection()).status).toBe('active');
    expect(AccountConnectionSchema.parse(connection({ authMode: 'native-subscription', credentialRef: null, runtimeKinds: ['codex'], provider: 'openai' })).credentialRef).toBeNull();
    expect(AccountConnectionSchema.safeParse(connection({ authMode: 'native-subscription' })).success).toBe(false);
    expect(AccountConnectionSchema.safeParse(connection({ credentialRef: null })).success).toBe(false);
    expect(AccountConnectionSchema.safeParse(connection({ runtimeKinds: ['codex', 'codex'] })).success).toBe(false);
    expect(AccountConnectionSchema.safeParse(connection({ runtimeKinds: ['pi-coding', 'pi-durable'] })).success).toBe(true);
    const native = { authMode: 'native-subscription', credentialRef: null };
    expect(AccountConnectionSchema.safeParse(connection({ ...native, runtimeKinds: ['claude-code', 'codex'] })).success).toBe(true);
    expect(AccountConnectionSchema.safeParse(connection({ ...native, runtimeKinds: ['pi-coding'] })).success).toBe(false);
    expect(AccountConnectionSchema.safeParse(connection({ ...native, runtimeKinds: ['codex', 'pi-durable'] })).success).toBe(false);
    expect(AccountConnectionSchema.safeParse(connection({ connectionId: 'acct_short' })).success).toBe(false);
    expect(AccountConnectionSchema.safeParse(connection({ status: 'expired' })).success).toBe(false);
  });

  it('validates pools: preference and pin stay inside the allowlist', () => {
    expect(AccountPoolSchema.parse(poolRecord()).generation).toBe(1);
    expect(AccountPoolSchema.parse(poolRecord({ strictPin: acct(1) })).strictPin).toBe(acct(1));
    expect(AccountPoolSchema.safeParse(poolRecord({ preference: [acct(3)] })).success).toBe(false);
    expect(AccountPoolSchema.safeParse(poolRecord({ strictPin: acct(3) })).success).toBe(false);
    expect(AccountPoolSchema.safeParse(poolRecord({ allowlist: [acct(1), acct(1)], preference: [] })).success).toBe(false);
    expect(AccountPoolSchema.safeParse(poolRecord({ selection: 'round-robin' })).success).toBe(false);
  });

  it('keeps every existing profile shape valid and derives its credential binding', () => {
    const input = {
      profileId: 'coding-fast', displayName: 'Fast', credentialId: cred, model: 'gpt-5.2-codex', apiMode: 'chat-completions',
      pricing: { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 },
      limits: { maxInputTokens: 1, maxOutputTokens: 1, maxCostMicros: 1 },
      maxProxyOperations: ['files_read']
    };
    expect(AgentModelProfileInputSchema.parse(input)).toEqual(input);
    expect(modelProfileBindingOf(input)).toEqual({ kind: 'credential', credentialId: cred });
    expect(AgentModelProfileInputSchema.safeParse({ ...input, poolId: pool }).success).toBe(false);
    expect(AgentModelProfileRevisionSchema.shape.credentialId).toBeDefined();
    expect(AgentModelProfileMetadataSchema.shape.credentialId).toBeDefined();
  });

  it('binds a profile to exactly one credential or one pool', () => {
    expect(modelProfileBindingOf({ poolId: pool })).toEqual({ kind: 'pool', poolId: pool });
    expect(() => modelProfileBindingOf({ credentialId: cred, poolId: pool })).toThrow();
    expect(() => modelProfileBindingOf({})).toThrow();
    expect(ModelProfileBindingSchema.safeParse({ kind: 'pool', poolId: pool, credentialId: cred }).success).toBe(false);
  });

  it('keeps unknown quota null rather than zero or unlimited', () => {
    const observation = QuotaObservationSchema.parse({
      connectionId: acct(1), scope: 'account', model: null, windowType: 'unknown', windowSeconds: null,
      used: null, remaining: null, unit: 'unknown', resetAt: null, source: 'reported-failure',
      observedAt: now, freshness: 'unknown', confidence: 'low'
    });
    expect(observation.remaining).toBeNull();
    const fiveHour = QuotaObservationSchema.parse({ ...observation, windowType: 'rolling', windowSeconds: 18_000, used: 40, remaining: 60, unit: 'percent', resetAt: now + 1, source: 'cli-status', freshness: 'fresh', confidence: 'high' });
    expect(fiveHour.windowSeconds).toBe(18_000);
    expect(QuotaObservationSchema.safeParse({ ...observation, scope: 'model' }).success).toBe(false);
    expect(QuotaObservationSchema.safeParse({ ...observation, source: 'scraped-web' }).success).toBe(false);
    expect(QuotaObservationSchema.safeParse({ ...observation, remaining: -1 }).success).toBe(false);
    expect(QuotaObservationSchema.safeParse({ ...observation, windowSeconds: 60 }).success).toBe(false);
    expect(QuotaObservationSchema.safeParse({ ...fiveHour, remaining: 101 }).success).toBe(false);
    expect(QuotaObservationSchema.safeParse({ ...fiveHour, used: 100, remaining: 0 }).success).toBe(true);
    expect(QuotaObservationSchema.safeParse({ ...fiveHour, unit: 'tokens', remaining: 500_000 }).success).toBe(true);
  });

  it('proposes only account reasons and redefines no lifecycle status', () => {
    expect(AccountReasonCodeSchema.options).toEqual([
      'AUTH_REQUIRED', 'REVOKED', 'QUOTA_LOW', 'QUOTA_EXHAUSTED', 'RATE_LIMITED', 'BILLING_EXHAUSTED',
      'REQUEST_INVALID', 'MODEL_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'QUOTA_UNKNOWN', 'GRANTEE_NOT_YET_SUPPORTED'
    ]);
    const exported = Object.keys(accounts);
    expect(exported.filter((name) => /Status|Budget|Lifecycle/u.test(name) && !name.startsWith('AccountConnectionStatus'))).toEqual([]);
    for (const state of AgentMissionStateSchema.options) expect(AccountReasonCodeSchema.safeParse(state).success).toBe(false);
  });

  it('validates admission decisions and route previews', () => {
    const candidates = [
      { connectionId: acct(1), step: 'health-quota', outcome: 'refused', reason: { owner: 'account', code: 'QUOTA_EXHAUSTED' }, quotaUnknown: false },
      { connectionId: acct(2), step: 'preference', outcome: 'eligible', reason: null, quotaUnknown: true }
    ];
    const admitted = AdmissionDecisionSchema.parse({
      outcome: 'admitted', runtimeKind: 'claude-code', binding: { kind: 'pool', poolId: pool },
      attribution: { connectionId: acct(2), grantRevision: 3, poolId: pool, poolGeneration: 2, quotaObservedAt: null },
      quotaUnknown: true, candidates, decidedAt: now
    });
    expect(admitted.outcome).toBe('admitted');
    const refused = AdmissionDecisionSchema.parse({
      outcome: 'refused', runtimeKind: 'pi-coding', binding: { kind: 'credential', credentialId: cred },
      step: 'budget', reason: { owner: 'budget', code: 'BUDGET_EXCEEDED' }, candidates: [], decidedAt: now
    });
    expect(refused.outcome).toBe('refused');
    expect(AdmissionDecisionSchema.safeParse({ ...refused, reason: { owner: 'account', code: 'BUDGET_EXCEEDED' } }).success).toBe(false);
    expect(AdmissionDecisionSchema.safeParse({ ...admitted, attribution: { ...admitted.attribution, poolGeneration: null } }).success).toBe(false);
    expect(AdmissionDecisionSchema.safeParse({ ...admitted, candidates: [{ ...candidates[0], reason: null }] }).success).toBe(false);
  });

  it('pins attribution that matches the binding and an eligible candidate', () => {
    const eligible = { connectionId: acct(2), step: 'preference', outcome: 'eligible', reason: null, quotaUnknown: false };
    const refusedCandidate = { connectionId: acct(1), step: 'principal-grant', outcome: 'refused', reason: { owner: 'account', code: 'REVOKED' }, quotaUnknown: false };
    const credentialAdmitted = {
      outcome: 'admitted', runtimeKind: 'pi-coding', binding: { kind: 'credential', credentialId: cred },
      attribution: { connectionId: acct(2), grantRevision: 1, poolId: null, poolGeneration: null, quotaObservedAt: null },
      quotaUnknown: false, candidates: [eligible, refusedCandidate], decidedAt: now
    };
    expect(AdmissionDecisionSchema.safeParse(credentialAdmitted).success).toBe(true);
    expect(AdmissionDecisionSchema.safeParse({ ...credentialAdmitted, attribution: { ...credentialAdmitted.attribution, poolId: pool, poolGeneration: 1 } }).success).toBe(false);
    const otherPool = `pool_${'q'.repeat(24)}`;
    expect(AdmissionDecisionSchema.safeParse({ ...credentialAdmitted, binding: { kind: 'pool', poolId: otherPool }, attribution: { ...credentialAdmitted.attribution, poolId: pool, poolGeneration: 1 } }).success).toBe(false);
    expect(AdmissionDecisionSchema.safeParse({ ...credentialAdmitted, binding: { kind: 'pool', poolId: pool } }).success).toBe(false);
    expect(AdmissionDecisionSchema.safeParse({ ...credentialAdmitted, attribution: { ...credentialAdmitted.attribution, connectionId: acct(1) } }).success).toBe(false);
    expect(AdmissionDecisionSchema.safeParse({ ...credentialAdmitted, candidates: [] }).success).toBe(false);
  });

  it('ties every refusal step to the owner of its reason', () => {
    const refused = (step: string, reason: Record<string, string>) => AdmissionDecisionSchema.safeParse({
      outcome: 'refused', runtimeKind: 'codex', binding: { kind: 'credential', credentialId: cred }, step, reason, candidates: [], decidedAt: now
    }).success;
    expect(refused('budget', { owner: 'budget', code: 'BUDGET_EXCEEDED' })).toBe(true);
    expect(refused('runtime', { owner: 'runtime-registry', code: 'RUNTIME_DISABLED' })).toBe(true);
    expect(refused('health-quota', { owner: 'account', code: 'QUOTA_EXHAUSTED' })).toBe(true);
    expect(refused('budget', { owner: 'runtime-registry', code: 'RUNTIME_DISABLED' })).toBe(false);
    expect(refused('health-quota', { owner: 'budget', code: 'BUDGET_EXCEEDED' })).toBe(false);
    expect(refused('runtime', { owner: 'account', code: 'AUTH_REQUIRED' })).toBe(false);
    expect(refused('budget', { owner: 'policy', code: 'DENIED' })).toBe(false);
    expect(AdmissionCandidateEvaluationSchema.safeParse({ connectionId: acct(1), step: 'budget', outcome: 'refused', reason: { owner: 'account', code: 'QUOTA_LOW' }, quotaUnknown: false }).success).toBe(false);
  });

  it('route previews admit an eligible candidate or name the refusal', () => {
    const base = { runtimeKind: 'codex', binding: { kind: 'pool', poolId: pool }, previewedAt: now };
    const eligible = { connectionId: acct(2), step: 'preference', outcome: 'eligible', reason: null, quotaUnknown: true };
    const refusedCandidate = { connectionId: acct(1), step: 'health-quota', outcome: 'refused', reason: { owner: 'account', code: 'QUOTA_EXHAUSTED' }, quotaUnknown: false };
    expect(AdmissionRoutePreviewSchema.parse({ ...base, candidates: [refusedCandidate, eligible], wouldAdmit: acct(2), step: null, reason: null }).wouldAdmit).toBe(acct(2));
    expect(AdmissionRoutePreviewSchema.safeParse({ ...base, candidates: [refusedCandidate, eligible], wouldAdmit: acct(1), step: null, reason: null }).success).toBe(false);
    expect(AdmissionRoutePreviewSchema.safeParse({ ...base, candidates: [eligible], wouldAdmit: acct(2), step: 'budget', reason: { owner: 'budget', code: 'BUDGET_EXCEEDED' } }).success).toBe(false);
    expect(AdmissionRoutePreviewSchema.safeParse({ ...base, candidates: [refusedCandidate], wouldAdmit: null, step: 'health-quota', reason: { owner: 'account', code: 'QUOTA_EXHAUSTED' } }).success).toBe(true);
    expect(AdmissionRoutePreviewSchema.safeParse({ ...base, candidates: [refusedCandidate], wouldAdmit: null, step: null, reason: null }).success).toBe(false);
    expect(AdmissionRoutePreviewSchema.safeParse({ ...base, candidates: [], wouldAdmit: null, step: 'budget', reason: { owner: 'account', code: 'QUOTA_LOW' } }).success).toBe(false);
  });

  it('records no binding for a connection named directly under a profile that binds no credential', () => {
    const eligible = { connectionId: acct(2), step: 'preference', outcome: 'eligible', reason: null, quotaUnknown: true };
    const admitted = {
      outcome: 'admitted', runtimeKind: 'codex', binding: null,
      attribution: { connectionId: acct(2), grantRevision: 1, poolId: null, poolGeneration: null, quotaObservedAt: null },
      quotaUnknown: true, candidates: [eligible], decidedAt: now
    };
    expect(AdmissionDecisionSchema.safeParse(admitted).success).toBe(true);
    // Without a pool binding, no pool can be pinned.
    expect(AdmissionDecisionSchema.safeParse({ ...admitted, attribution: { ...admitted.attribution, poolId: pool, poolGeneration: 1 } }).success).toBe(false);
    expect(AdmissionRoutePreviewSchema.safeParse({ runtimeKind: 'codex', binding: null, candidates: [eligible], wouldAdmit: acct(2), step: null, reason: null, previewedAt: now }).success).toBe(true);
  });

  it('defaults every rollout flag off', () => {
    expect(RuntimeAccountFlagsSchema.parse({})).toEqual({
      accountAdmission: false, accountGrants: false, accountPools: false, gatewayPreCommitFailover: false,
      nativeSubscriptionAuth: Object.fromEntries(ManagedCliRuntimeIdSchema.options.map((id) => [id, false]))
    });
    expect(RuntimeAccountFlagsSchema.parse({ nativeSubscriptionAuth: { codex: true } }).nativeSubscriptionAuth).toEqual({ 'claude-code': false, codex: true });
    expect(RuntimeAccountFlagsSchema.safeParse({ nativeSubscriptionAuth: { 'pi-coding': true } }).success).toBe(false);
  });

  it('is exported from the package entry point', () => {
    expect(contracts.AccountConnectionSchema).toBe(AccountConnectionSchema);
  });

  it('lists account health with nullable unknown quota and refuses untracked entries', () => {
    const window = {
      scope: 'account', model: null, windowType: 'rolling', windowSeconds: 18_000, used: null, remaining: null, unit: 'unknown', resetAt: null,
      source: 'response-headers', observedAt: 1, freshness: 'stale', confidence: 'low', exhausted: false
    };
    const entry = {
      connectionId: `acct_${'a'.repeat(24)}`, standing: 'QUOTA_UNKNOWN', cooldownUntil: null,
      circuit: { state: 'closed', failures: 0, openUntil: null }, quota: [window]
    };
    expect(contracts.RuntimeAccountHealthListSchema.parse({ tracking: true, accounts: [entry] }).accounts[0]?.quota[0]?.remaining).toBeNull();
    expect(contracts.RuntimeAccountHealthListSchema.safeParse({ tracking: false, accounts: [entry] }).success).toBe(false);
    // Strict: a breaker key, the connection id inside a window or an owner never fit the projection.
    expect(contracts.RuntimeAccountHealthViewSchema.safeParse({ ...entry, ownerId: 'user-1' }).success).toBe(false);
    expect(contracts.RuntimeAccountHealthViewSchema.safeParse({ ...entry, circuit: { ...entry.circuit, key: 'user-1' } }).success).toBe(false);
    expect(contracts.RuntimeAccountQuotaWindowViewSchema.safeParse({ ...window, connectionId: entry.connectionId }).success).toBe(false);
    expect(contracts.RuntimeAccountHealthViewSchema.safeParse({ ...entry, standing: 'BUDGET_EXCEEDED' }).success).toBe(false);
    expect(contracts.RuntimeAccountListResultSchema.safeParse({ accounts: [], nativeSignIn: { codex: 'disabled', 'claude-code': 'unsupported' } }).success).toBe(false);
  });
});
