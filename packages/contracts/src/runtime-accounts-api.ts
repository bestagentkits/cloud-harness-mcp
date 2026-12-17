import { z } from 'zod';
import { ModelCredentialIdSchema } from './identifiers.js';
import { ManagedCliRuntimeIdSchema, type ManagedCliRuntimeId } from './managed-cli-runtime.js';
import { ModelProviderKindSchema, type ModelProviderKind } from './model-profile-schemas.js';
import {
  AccountAuthModeSchema,
  AccountConnectionIdSchema,
  AccountConnectionStatusSchema,
  AccountReasonCodeSchema,
  AccountRuntimeKindSchema,
  QuotaConfidenceSchema,
  QuotaFreshnessSchema,
  QuotaScopeSchema,
  QuotaSourceSchema,
  QuotaWindowTypeSchema,
  type AccountConnection
} from './runtime-accounts.js';

/**
 * The operator surface for runtime account connections (ADR 0016 section 7): what the
 * Dashboard and the read-only MCP listing return, and what the Dashboard sends. Nothing here carries
 * credential material. A connection is projected without its owner's principal id, an API-key
 * connection names its stored credential only by opaque id, and a native sign-in relays only the
 * provider's verification URL and one-time user code, never a token.
 */

const timestamp = z.number().int().nonnegative();
const grantRevision = z.number().int().positive();

export const RuntimeAccountViewSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  provider: ModelProviderKindSchema,
  runtimeKinds: z.array(AccountRuntimeKindSchema).min(1),
  authMode: AccountAuthModeSchema,
  credentialId: ModelCredentialIdSchema.nullable(),
  status: AccountConnectionStatusSchema,
  grantRevision,
  lastVerifiedAt: timestamp.nullable(),
  displayLabel: z.string().min(1).max(100),
  createdAt: timestamp,
  updatedAt: timestamp
});
export type RuntimeAccountView = z.infer<typeof RuntimeAccountViewSchema>;

/** The redacted projection of a stored connection: the ownership block never leaves the runner. */
export function runtimeAccountView(connection: AccountConnection): RuntimeAccountView {
  return RuntimeAccountViewSchema.parse({
    connectionId: connection.connectionId,
    provider: connection.provider,
    runtimeKinds: connection.runtimeKinds,
    authMode: connection.authMode,
    credentialId: connection.credentialRef,
    status: connection.status,
    grantRevision: connection.grantRevision,
    lastVerifiedAt: connection.lastVerifiedAt,
    displayLabel: connection.displayLabel,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt
  });
}

/**
 * Whether this instance can sign a native connection in for a managed CLI:
 * `available` (the owner enabled native login and the CLI has a headless sign-in the runner drives),
 * `disabled` (the owner flag is off) or `unsupported` (the pinned CLI has no headless sign-in the
 * harness can relay without handling a credential).
 */
export const NativeSignInAvailabilitySchema = z.enum(['available', 'disabled', 'unsupported']);
export type NativeSignInAvailability = z.infer<typeof NativeSignInAvailabilitySchema>;
export const NativeSignInCapabilitiesSchema = z.strictObject(
  Object.fromEntries(ManagedCliRuntimeIdSchema.options.map((id) => [id, NativeSignInAvailabilitySchema])) as Record<ManagedCliRuntimeId, typeof NativeSignInAvailabilitySchema>
);
export type NativeSignInCapabilities = z.infer<typeof NativeSignInCapabilitiesSchema>;

/** The provider a native subscription of each managed CLI signs in to. */
export const NATIVE_SUBSCRIPTION_PROVIDER: Readonly<Record<ManagedCliRuntimeId, ModelProviderKind>> = Object.freeze({
  codex: 'openai',
  'claude-code': 'anthropic'
});

export const RuntimeAccountSignInIdSchema = z.string().regex(/^signin_[A-Za-z0-9_-]{20,80}$/u, 'invalid sign-in identifier');
export type RuntimeAccountSignInId = z.infer<typeof RuntimeAccountSignInIdSchema>;

export const RuntimeAccountSignInStateSchema = z.enum(['starting', 'awaiting_user', 'succeeded', 'failed', 'expired', 'cancelled']);
export type RuntimeAccountSignInState = z.infer<typeof RuntimeAccountSignInStateSchema>;
export const RUNTIME_ACCOUNT_SIGN_IN_TERMINAL_STATES: ReadonlySet<RuntimeAccountSignInState> = new Set(['succeeded', 'failed', 'expired', 'cancelled']);

/** Why a sign-in failed. A code only: the CLI's own output is never relayed, because it can echo a credential. */
export const RuntimeAccountSignInFailureSchema = z.enum([
  'CLI_UNAVAILABLE',
  'EGRESS_UNAVAILABLE',
  'PROVIDER_REFUSED',
  'PROMPT_UNRECOGNIZED',
  'CONNECTION_ENDED',
  'RUNNER_RESTARTED'
]);
export type RuntimeAccountSignInFailure = z.infer<typeof RuntimeAccountSignInFailureSchema>;

// The verification address is an https URL on the provider's own host, checked runner-side
// against a fixed per-CLI value before it is stored.
const verificationUrl = z.url().max(200).refine((value) => value.startsWith('https://'), 'https URL required');
// A device-flow one-time code: short, uppercase letters, digits and dashes only.
export const RuntimeAccountUserCodeSchema = z.string().regex(/^[A-Z0-9]{4,12}(?:-[A-Z0-9]{4,12}){0,2}$/u, 'invalid user code');

export const RuntimeAccountSignInViewSchema = z.strictObject({
  signInId: RuntimeAccountSignInIdSchema,
  connectionId: AccountConnectionIdSchema,
  runtime: ManagedCliRuntimeIdSchema,
  state: RuntimeAccountSignInStateSchema,
  verificationUrl: verificationUrl.nullable(),
  userCode: RuntimeAccountUserCodeSchema.nullable(),
  failure: RuntimeAccountSignInFailureSchema.nullable(),
  startedAt: timestamp,
  expiresAt: timestamp,
  updatedAt: timestamp
}).superRefine((view, context) => {
  if ((view.verificationUrl === null) !== (view.userCode === null)) {
    context.addIssue({ code: 'custom', path: ['userCode'], message: 'a sign-in relays the verification URL and the user code together' });
  }
  if ((view.state === 'failed') !== (view.failure !== null)) {
    context.addIssue({ code: 'custom', path: ['failure'], message: 'exactly a failed sign-in names its failure' });
  }
});
export type RuntimeAccountSignInView = z.infer<typeof RuntimeAccountSignInViewSchema>;

const displayLabel = z.string().trim().min(1).max(100);

export const RuntimeAccountCreateInputSchema = z.discriminatedUnion('authMode', [
  z.strictObject({
    authMode: z.literal('api-key'),
    // The stored model credential this account uses. Its key never travels here.
    credentialId: ModelCredentialIdSchema,
    runtimeKinds: z.array(AccountRuntimeKindSchema).min(1).max(AccountRuntimeKindSchema.options.length),
    displayLabel
  }),
  z.strictObject({
    authMode: z.literal('native-subscription'),
    runtime: ManagedCliRuntimeIdSchema,
    displayLabel
  })
]);
export type RuntimeAccountCreateInput = z.infer<typeof RuntimeAccountCreateInputSchema>;

export const RuntimeAccountRevisionInputSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  expectedGrantRevision: grantRevision
});
export type RuntimeAccountRevisionInput = z.infer<typeof RuntimeAccountRevisionInputSchema>;

export const RuntimeAccountSignInStartInputSchema = z.strictObject({ connectionId: AccountConnectionIdSchema });
export const RuntimeAccountSignInRefInputSchema = z.strictObject({ signInId: RuntimeAccountSignInIdSchema });

/**
 * One stored quota window of a connection, read at the time of the listing (ADR 0016 section 5).
 * Unknown numbers stay null: unknown quota is never zero and never unlimited. `exhausted` is true
 * only for a fresh window with nothing remaining, which is what admission refuses on.
 */
export const RuntimeAccountQuotaWindowViewSchema = z.strictObject({
  scope: QuotaScopeSchema,
  model: z.string().min(1).max(100).nullable(),
  windowType: QuotaWindowTypeSchema,
  windowSeconds: z.number().int().positive().nullable(),
  used: z.number().nonnegative().nullable(),
  remaining: z.number().nonnegative().nullable(),
  unit: z.enum(['requests', 'tokens', 'percent', 'unknown']),
  resetAt: timestamp.nullable(),
  source: QuotaSourceSchema,
  observedAt: timestamp,
  freshness: QuotaFreshnessSchema,
  confidence: QuotaConfidenceSchema,
  exhausted: z.boolean()
});
export type RuntimeAccountQuotaWindowView = z.infer<typeof RuntimeAccountQuotaWindowViewSchema>;

/**
 * The upstream health of one connection for the calling principal. `standing` is the account reason
 * a new spawn on it would be refused with by its status, cooldown, provider circuit or an exhausted
 * quota window, or `QUOTA_UNKNOWN` when nothing refuses it but no fresh window is known (admitted and
 * labelled), or null. It is computed without a model, a project or a reservation, so like the route
 * preview it does not promise a later admission. The circuit is the caller's own (per principal and
 * provider; per connection for a custom endpoint).
 */
export const RuntimeAccountHealthViewSchema = z.strictObject({
  connectionId: AccountConnectionIdSchema,
  standing: AccountReasonCodeSchema.nullable(),
  cooldownUntil: timestamp.nullable(),
  circuit: z.strictObject({
    state: z.enum(['closed', 'open']),
    failures: z.number().int().nonnegative(),
    openUntil: timestamp.nullable()
  }),
  quota: z.array(RuntimeAccountQuotaWindowViewSchema).max(16)
});
export type RuntimeAccountHealthView = z.infer<typeof RuntimeAccountHealthViewSchema>;

/**
 * Health is tracked only while the owner enabled runtime account admission
 * (`AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED`). Off, `tracking` is false and `accounts` is empty:
 * nothing is known, which never means healthy.
 */
export const RuntimeAccountHealthListSchema = z.strictObject({
  tracking: z.boolean(),
  accounts: z.array(RuntimeAccountHealthViewSchema)
}).refine((health) => health.tracking || health.accounts.length === 0, 'untracked health lists no account');
export type RuntimeAccountHealthList = z.infer<typeof RuntimeAccountHealthListSchema>;

export const RuntimeAccountListResultSchema = z.strictObject({
  accounts: z.array(RuntimeAccountViewSchema),
  nativeSignIn: NativeSignInCapabilitiesSchema,
  health: RuntimeAccountHealthListSchema
});
export type RuntimeAccountListResult = z.infer<typeof RuntimeAccountListResultSchema>;

/** The read-only MCP listing: optional filters only. */
export const RuntimeAccountListToolInputSchema = z.strictObject({
  runtime: AccountRuntimeKindSchema.optional().describe('Only accounts that serve this agent runtime kind.')
});
export type RuntimeAccountListToolInput = z.infer<typeof RuntimeAccountListToolInputSchema>;
