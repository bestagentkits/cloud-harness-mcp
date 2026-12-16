import { z } from 'zod';
import { ModelCredentialIdSchema } from './identifiers.js';
import { ManagedCliRuntimeIdSchema, type ManagedCliRuntimeId } from './managed-cli-runtime.js';
import { ModelProviderKindSchema } from './model-profile-schemas.js';
import { AgentRuntimeKindSchema, type AgentRuntimeKind } from './runner-api.js';

/**
 * Runtime accounts, pools, quota observations and admission decisions (ADR 0016).
 *
 * These are metadata contracts only. No schema here may carry credential material: a
 * connection references a credential by opaque id and the secret stays in the runner's
 * encrypted store or the provider CLI's own credential home. The contract test walks
 * every exported schema and fails on a secret-like field name.
 *
 * Lifecycle statuses and the canonical reason registry belong to the run/attempt model
 * (#416); budget refusals belong to the lease and mission budgets; policy denials belong
 * to the policy gate. This module defines only account- and provider-specific reasons,
 * as proposals to that registry.
 */

const opaqueAccountId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_-]{20,80}$`), `invalid ${prefix} identifier`);

export const AccountConnectionIdSchema = opaqueAccountId('acct').brand<'AccountConnectionId'>();
export type AccountConnectionId = z.infer<typeof AccountConnectionIdSchema>;
export const AccountPoolIdSchema = opaqueAccountId('pool').brand<'AccountPoolId'>();
export type AccountPoolId = z.infer<typeof AccountPoolIdSchema>;

const timestampSchema = z.number().int().nonnegative();
const principalIdSchema = z.string().trim().min(1).max(200);
const scopeIdSchema = z.string().trim().min(1).max(200);

// Every runtime an account can serve: the Model Gateway engines and the managed native CLIs, which
// are public agent runtime kinds since their adapters are registered.
export const AccountRuntimeKindSchema = AgentRuntimeKindSchema;
// Fails to compile if a managed CLI id is ever missing from the public runtime kinds.
const managedCliIdsArePublicKinds: readonly AgentRuntimeKind[] = ManagedCliRuntimeIdSchema.options;
void managedCliIdsArePublicKinds;
export type AccountRuntimeKind = z.infer<typeof AccountRuntimeKindSchema>;
const managedCliRuntimeIds = new Set<string>(ManagedCliRuntimeIdSchema.options);

// `api-key` and `organization` credentials stay in the runner's encrypted store and reach the
// upstream only through the gateway; `native-subscription` is the provider CLI's own login.
export const AccountAuthModeSchema = z.enum(['api-key', 'native-subscription', 'organization']);
export type AccountAuthMode = z.infer<typeof AccountAuthModeSchema>;

export const AccountConnectionStatusSchema = z.enum(['active', 'auth_required', 'revoked', 'disabled']);
export type AccountConnectionStatus = z.infer<typeof AccountConnectionStatusSchema>;

export const AccountOwnershipSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal'), principalId: principalIdSchema }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: scopeIdSchema,
    projectId: scopeIdSchema.optional(),
    workspaceId: scopeIdSchema.optional()
  })
]);
export type AccountOwnership = z.infer<typeof AccountOwnershipSchema>;

// Provider-neutral metadata. `credentialRef` names the stored API-key credential; a native
// subscription connection has none, because the harness never reads the CLI's login.
export const AccountConnectionSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  provider: ModelProviderKindSchema,
  runtimeKinds: z.array(AccountRuntimeKindSchema).min(1).max(AccountRuntimeKindSchema.options.length)
    .refine((kinds) => new Set(kinds).size === kinds.length, 'runtime kinds must be unique'),
  authMode: AccountAuthModeSchema,
  credentialRef: ModelCredentialIdSchema.nullable(),
  ownership: AccountOwnershipSchema,
  status: AccountConnectionStatusSchema,
  grantRevision: z.number().int().positive(),
  lastVerifiedAt: timestampSchema.nullable(),
  // Reported only when the provider exposes it reliably; never inferred.
  observedPlan: z.string().trim().min(1).max(100).nullable(),
  permittedUse: z.enum(['self-hosted-owner']),
  displayLabel: z.string().trim().min(1).max(100),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
}).superRefine((connection, context) => {
  if (connection.authMode === 'native-subscription') {
    connection.runtimeKinds.forEach((kind, index) => {
      if (!managedCliRuntimeIds.has(kind)) {
        context.addIssue({ code: 'custom', path: ['runtimeKinds', index], message: 'a native subscription serves only the managed CLI runtimes' });
      }
    });
  }
  const needsCredential = connection.authMode !== 'native-subscription';
  if (needsCredential !== (connection.credentialRef !== null)) {
    context.addIssue({
      code: 'custom',
      path: ['credentialRef'],
      message: needsCredential
        ? 'an api-key or organization connection references a stored credential'
        : 'a native subscription connection never references a stored credential'
    });
  }
});
export type AccountConnection = z.infer<typeof AccountConnectionSchema>;

export const AccountBillingClassSchema = z.enum(['api-metered', 'subscription', 'organization']);
export type AccountBillingClass = z.infer<typeof AccountBillingClassSchema>;

export const AccountPoolSelectionSchema = z.enum(['manual', 'strict-priority']);
export type AccountPoolSelection = z.infer<typeof AccountPoolSelectionSchema>;

export const AccountPoolSchema = z.strictObject({
  poolId: AccountPoolIdSchema,
  ownership: AccountOwnershipSchema,
  displayLabel: z.string().trim().min(1).max(100),
  allowlist: z.array(AccountConnectionIdSchema).min(1).max(32),
  // A subset of the allowlist, tried in order.
  preference: z.array(AccountConnectionIdSchema).max(32),
  // A pin that fails admission denies; it is never silently replaced.
  strictPin: AccountConnectionIdSchema.nullable(),
  selection: AccountPoolSelectionSchema,
  constraints: z.strictObject({
    models: z.array(z.string().trim().min(1).max(100)).max(32),
    protocols: z.array(z.enum(['chat-completions', 'responses', 'messages', 'native-cli'])).max(4),
    capabilities: z.array(z.string().trim().min(1).max(64)).max(32),
    dataPolicy: z.string().trim().min(1).max(64).nullable()
  }),
  billingClass: AccountBillingClassSchema,
  budgetRef: z.string().trim().min(1).max(200).nullable(),
  generation: z.number().int().positive(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema
}).superRefine((pool, context) => {
  const allowed = new Set<string>(pool.allowlist);
  if (allowed.size !== pool.allowlist.length) {
    context.addIssue({ code: 'custom', path: ['allowlist'], message: 'allowlist entries must be unique' });
  }
  if (new Set(pool.preference).size !== pool.preference.length) {
    context.addIssue({ code: 'custom', path: ['preference'], message: 'preference entries must be unique' });
  }
  pool.preference.forEach((id, index) => {
    if (!allowed.has(id)) context.addIssue({ code: 'custom', path: ['preference', index], message: 'preference must be a subset of the allowlist' });
  });
  if (pool.strictPin !== null && !allowed.has(pool.strictPin)) {
    context.addIssue({ code: 'custom', path: ['strictPin'], message: 'a strict pin must be on the allowlist' });
  }
});
export type AccountPool = z.infer<typeof AccountPoolSchema>;

/**
 * How a model profile reaches an upstream account: the existing single credential, or an
 * opt-in pool. Existing profile schemas keep their `credentialId` field unchanged; use
 * `modelProfileBindingOf` to read their binding.
 */
export const ModelProfileBindingSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('credential'), credentialId: ModelCredentialIdSchema }),
  z.strictObject({ kind: z.literal('pool'), poolId: AccountPoolIdSchema })
]);
export type ModelProfileBinding = z.infer<typeof ModelProfileBindingSchema>;

// Accepts a stored profile shape (`credentialId`) or a pool-bound one (`poolId`), exactly one.
export const ModelProfileBindingSourceSchema = z.union([
  z.object({ credentialId: ModelCredentialIdSchema, poolId: z.undefined().optional() }),
  z.object({ poolId: AccountPoolIdSchema, credentialId: z.undefined().optional() })
]);

export function modelProfileBindingOf(profile: unknown): ModelProfileBinding {
  const source = ModelProfileBindingSourceSchema.parse(profile);
  return source.poolId !== undefined
    ? { kind: 'pool', poolId: source.poolId }
    : { kind: 'credential', credentialId: source.credentialId as z.infer<typeof ModelCredentialIdSchema> };
}

export const QuotaScopeSchema = z.enum(['account', 'model', 'organization']);
export const QuotaWindowTypeSchema = z.enum(['rolling', 'fixed', 'unknown']);
// Only provider-supported interfaces; no undocumented endpoints or client impersonation.
export const QuotaSourceSchema = z.enum(['response-headers', 'usage-api', 'cli-status', 'reported-failure']);
export const QuotaFreshnessSchema = z.enum(['fresh', 'stale', 'unknown']);
export const QuotaConfidenceSchema = z.enum(['high', 'medium', 'low']);

// Missing data stays null: unknown quota is never zero and never unlimited.
export const QuotaObservationSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  scope: QuotaScopeSchema,
  model: z.string().trim().min(1).max(100).nullable(),
  windowType: QuotaWindowTypeSchema,
  windowSeconds: z.number().int().positive().nullable(),
  used: z.number().nonnegative().nullable(),
  remaining: z.number().nonnegative().nullable(),
  unit: z.enum(['requests', 'tokens', 'percent', 'unknown']),
  resetAt: timestampSchema.nullable(),
  source: QuotaSourceSchema,
  observedAt: timestampSchema,
  freshness: QuotaFreshnessSchema,
  confidence: QuotaConfidenceSchema
}).superRefine((observation, context) => {
  if (observation.scope === 'model' && observation.model === null) {
    context.addIssue({ code: 'custom', path: ['model'], message: 'a model-scoped observation names its model' });
  }
  if (observation.windowType === 'unknown' && observation.windowSeconds !== null) {
    context.addIssue({ code: 'custom', path: ['windowSeconds'], message: 'an unknown window has no length' });
  }
  if (observation.unit === 'percent') {
    for (const field of ['used', 'remaining'] as const) {
      const value = observation[field];
      if (value !== null && value > 100) context.addIssue({ code: 'custom', path: [field], message: 'a percentage is at most 100' });
    }
  }
});
export type QuotaObservation = z.infer<typeof QuotaObservationSchema>;

/**
 * Account- and provider-specific reasons, proposed to the #416 reason registry and to be
 * adopted there. They are not lifecycle statuses, budget codes or policy denials.
 */
export const AccountReasonCodeSchema = z.enum([
  'AUTH_REQUIRED',
  'REVOKED',
  'QUOTA_LOW',
  'QUOTA_EXHAUSTED',
  'RATE_LIMITED',
  'BILLING_EXHAUSTED',
  'REQUEST_INVALID',
  'MODEL_UNAVAILABLE',
  'PROVIDER_UNAVAILABLE',
  'QUOTA_UNKNOWN',
  // An entitled grantee of an organization account: not admitted until the gateway can pay with a
  // granted credential and a shared project model exists.
  'GRANTEE_NOT_YET_SUPPORTED'
]);
export type AccountReasonCode = z.infer<typeof AccountReasonCodeSchema>;

// The ordered admission checks; evaluation stops at the first failing step.
export const AdmissionStepSchema = z.enum([
  'runtime',
  'principal-grant',
  'provider-eligibility',
  'compatibility',
  'budget',
  'health-quota',
  'preference'
]);
export type AdmissionStep = z.infer<typeof AdmissionStepSchema>;

// Who owns the code a step refuses with. The runtime and budget steps relay the owning
// contract's code verbatim, so no code is redefined here; every other step is an account check.
export const AdmissionReasonOwnerSchema = z.enum(['account', 'runtime-registry', 'budget']);
export type AdmissionReasonOwner = z.infer<typeof AdmissionReasonOwnerSchema>;

export const ADMISSION_STEP_REASON_OWNER: Readonly<Record<AdmissionStep, AdmissionReasonOwner>> = Object.freeze({
  runtime: 'runtime-registry',
  'principal-grant': 'account',
  'provider-eligibility': 'account',
  compatibility: 'account',
  budget: 'budget',
  'health-quota': 'account',
  preference: 'account'
});

export const AdmissionReasonSchema = z.discriminatedUnion('owner', [
  z.strictObject({ owner: z.literal('account'), code: AccountReasonCodeSchema }),
  z.strictObject({ owner: z.enum(['runtime-registry', 'budget']), code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/u) })
]);
export type AdmissionReason = z.infer<typeof AdmissionReasonSchema>;

function checkReasonOwner(step: AdmissionStep, reason: AdmissionReason, context: z.RefinementCtx, path: PropertyKey[]): void {
  const expected = ADMISSION_STEP_REASON_OWNER[step];
  if (reason.owner !== expected) {
    context.addIssue({ code: 'custom', path: [...path, 'owner'], message: `a refusal at step ${step} carries a ${expected} reason` });
  }
}

export const AdmissionCandidateEvaluationSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  step: AdmissionStepSchema,
  outcome: z.enum(['eligible', 'refused']),
  reason: AdmissionReasonSchema.nullable(),
  // Set when admitted without quota evidence; unknown quota is labelled, not refused.
  quotaUnknown: z.boolean()
}).superRefine((evaluation, context) => {
  if ((evaluation.outcome === 'refused') !== (evaluation.reason !== null)) {
    context.addIssue({ code: 'custom', path: ['reason'], message: 'a refused candidate carries a reason and an eligible one does not' });
  }
  if (evaluation.reason !== null) checkReasonOwner(evaluation.step, evaluation.reason, context, ['reason']);
});
export type AdmissionCandidateEvaluation = z.infer<typeof AdmissionCandidateEvaluationSchema>;

// What the attempt pins for attribution once the lease reservation commits.
export const AdmissionAttributionSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  grantRevision: z.number().int().positive(),
  poolId: AccountPoolIdSchema.nullable(),
  poolGeneration: z.number().int().positive().nullable(),
  quotaObservedAt: timestampSchema.nullable()
}).superRefine((attribution, context) => {
  if ((attribution.poolId === null) !== (attribution.poolGeneration === null)) {
    context.addIssue({ code: 'custom', path: ['poolGeneration'], message: 'a pool generation is pinned exactly when a pool is' });
  }
});
export type AdmissionAttribution = z.infer<typeof AdmissionAttributionSchema>;

const candidatesSchema = z.array(AdmissionCandidateEvaluationSchema).max(32);

// The profile binding the decision was made under. Null when the run names a connection directly and
// its model profile binds no stored credential (a static profile driving a native-subscription run):
// such a run has neither a credential nor a pool binding, and none is invented for it.
const admissionBindingSchema = ModelProfileBindingSchema.nullable();

function checkEligible(candidates: readonly AdmissionCandidateEvaluation[], connectionId: string, context: z.RefinementCtx, path: PropertyKey[]): void {
  if (!candidates.some((candidate) => candidate.connectionId === connectionId && candidate.outcome === 'eligible')) {
    context.addIssue({ code: 'custom', path, message: 'the chosen connection must be an eligible candidate' });
  }
}

export const AdmissionDecisionSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('admitted'),
    runtimeKind: AccountRuntimeKindSchema,
    binding: admissionBindingSchema,
    attribution: AdmissionAttributionSchema,
    quotaUnknown: z.boolean(),
    candidates: candidatesSchema,
    decidedAt: timestampSchema
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    runtimeKind: AccountRuntimeKindSchema,
    binding: admissionBindingSchema,
    step: AdmissionStepSchema,
    reason: AdmissionReasonSchema,
    candidates: candidatesSchema,
    decidedAt: timestampSchema
  })
]).superRefine((decision, context) => {
  if (decision.outcome === 'refused') {
    checkReasonOwner(decision.step, decision.reason, context, ['reason']);
    return;
  }
  const expectedPool = decision.binding?.kind === 'pool' ? decision.binding.poolId : null;
  if (decision.attribution.poolId !== expectedPool) {
    context.addIssue({ code: 'custom', path: ['attribution', 'poolId'], message: 'the pinned pool must match the binding' });
  }
  checkEligible(decision.candidates, decision.attribution.connectionId, context, ['attribution', 'connectionId']);
});
export type AdmissionDecision = z.infer<typeof AdmissionDecisionSchema>;

// A read-only route preview: the same evaluation with no upstream call, grant or reservation.
// It never promises the later admission. When nothing would be admitted, it names the step
// and reason the admission would refuse with.
export const AdmissionRoutePreviewSchema = z.strictObject({
  runtimeKind: AccountRuntimeKindSchema,
  binding: admissionBindingSchema,
  candidates: candidatesSchema,
  wouldAdmit: AccountConnectionIdSchema.nullable(),
  step: AdmissionStepSchema.nullable(),
  reason: AdmissionReasonSchema.nullable(),
  previewedAt: timestampSchema
}).superRefine((preview, context) => {
  if (preview.wouldAdmit !== null) {
    if (preview.step !== null || preview.reason !== null) {
      context.addIssue({ code: 'custom', path: ['reason'], message: 'an admitting preview carries no refusal' });
    }
    checkEligible(preview.candidates, preview.wouldAdmit, context, ['wouldAdmit']);
    return;
  }
  if (preview.step === null || preview.reason === null) {
    context.addIssue({ code: 'custom', path: ['reason'], message: 'a refusing preview names its step and reason' });
    return;
  }
  checkReasonOwner(preview.step, preview.reason, context, ['reason']);
});
export type AdmissionRoutePreview = z.infer<typeof AdmissionRoutePreviewSchema>;

const allNativeSubscriptionsOff = (): Record<ManagedCliRuntimeId, boolean> =>
  Object.fromEntries(ManagedCliRuntimeIdSchema.options.map((id) => [id, false])) as Record<ManagedCliRuntimeId, boolean>;

/**
 * Instance rollout flags. Every flag defaults off, which keeps today's behavior: the
 * runtime registry's `admit` alone, profiles bound only to a credential, a single gateway
 * attempt, and native runtimes accepting only API keys. The per-provider subscription keys
 * follow the managed CLI runtime list, so a new managed CLI starts off.
 */
export const RuntimeAccountFlagsSchema = z.strictObject({
  accountAdmission: z.boolean().default(false),
  // Member grants on organization connections (ADR 0016 section 2). Off, no grant can be created
  // and an existing one is not honoured; revoking a grant or removing a member always works.
  accountGrants: z.boolean().default(false),
  accountPools: z.boolean().default(false),
  gatewayPreCommitFailover: z.boolean().default(false),
  nativeSubscriptionAuth: z.partialRecord(ManagedCliRuntimeIdSchema, z.boolean())
    .default({})
    .transform((flags): Record<ManagedCliRuntimeId, boolean> => ({ ...allNativeSubscriptionsOff(), ...flags }))
});
export type RuntimeAccountFlags = z.infer<typeof RuntimeAccountFlagsSchema>;

