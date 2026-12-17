import { apiClient } from '@/lib/api-client';
import { ClientValidationError } from '@/lib/bff-mutation';
import { bffPath } from '@/lib/bff-query';
import type { BadgeTone } from '../shared/status-badge';

/**
 * Runtime accounts for the managed coding CLIs (ADR 0016). The BFF returns redacted metadata
 * only: an API-key account names its stored credential by id, and a native sign-in carries just
 * the provider's verification URL and one-time code while it is open. Nothing here is written to
 * browser storage; the sign-in lives in component state and the Query cache only.
 */

export type ManagedCli = 'codex' | 'claude-code';
export type AccountStatus = 'active' | 'auth_required' | 'revoked' | 'disabled';
export type SignInAvailability = 'available' | 'disabled' | 'unsupported';
export type SignInState = 'starting' | 'awaiting_user' | 'succeeded' | 'failed' | 'expired' | 'cancelled';

export type RuntimeAccount = {
  connectionId: string;
  provider: string;
  runtimeKinds: string[];
  authMode: 'api-key' | 'native-subscription' | 'organization';
  credentialId: string | null;
  status: AccountStatus;
  grantRevision: number;
  lastVerifiedAt: number | null;
  displayLabel: string;
  createdAt: number;
  updatedAt: number;
};

export type SignIn = {
  signInId: string;
  connectionId: string;
  runtime: ManagedCli;
  state: SignInState;
  verificationUrl: string | null;
  userCode: string | null;
  failure: string | null;
  startedAt: number;
  expiresAt: number;
  updatedAt: number;
};

/** One quota window as the runner read it; unknown numbers stay null and are never shown as zero. */
export type QuotaWindow = {
  scope: 'account' | 'model' | 'organization';
  model: string | null;
  windowType: 'rolling' | 'fixed' | 'unknown';
  windowSeconds: number | null;
  used: number | null;
  remaining: number | null;
  unit: 'requests' | 'tokens' | 'percent' | 'unknown';
  resetAt: number | null;
  source: 'response-headers' | 'usage-api' | 'cli-status' | 'reported-failure';
  observedAt: number;
  freshness: 'fresh' | 'stale' | 'unknown';
  confidence: 'high' | 'medium' | 'low';
  exhausted: boolean;
};

export type AccountHealth = {
  connectionId: string;
  standing: string | null;
  cooldownUntil: number | null;
  circuit: { state: 'closed' | 'open'; failures: number; openUntil: number | null };
  quota: QuotaWindow[];
};

export type RuntimeAccountList = {
  accounts: RuntimeAccount[];
  nativeSignIn: Partial<Record<ManagedCli, SignInAvailability>>;
  signIns: SignIn[];
  /** Tracked only while the owner enabled runtime account admission; untracked is not healthy. */
  health?: { tracking: boolean; accounts: AccountHealth[] };
};

/** What a new agent on the account would be refused with, in operator words. */
const STANDING_TEXT: Record<string, { label: string; tone: BadgeTone; detail: string }> = {
  AUTH_REQUIRED: { label: 'Sign-in required', tone: 'warning', detail: 'Sign the account in before agents can use it.' },
  REVOKED: { label: 'Revoked', tone: 'neutral', detail: 'The account was revoked or disabled.' },
  PROVIDER_UNAVAILABLE: { label: 'Provider unavailable', tone: 'danger', detail: 'Native sign-in is off for this CLI, or the provider failed several of your runs in a row. New agents wait until the circuit closes.' },
  RATE_LIMITED: { label: 'Cooling down', tone: 'warning', detail: 'The provider rate-limited a recent run. New agents wait for the cooldown; this is backoff, not exhausted quota.' },
  QUOTA_EXHAUSTED: { label: 'Quota exhausted', tone: 'danger', detail: 'A fresh quota window shows nothing left. New agents are refused until it resets or the evidence goes stale.' },
  QUOTA_UNKNOWN: { label: 'Quota unknown', tone: 'neutral', detail: 'No fresh quota window is known. Agents are still admitted and labelled quota-unknown.' }
};

export function standingText(standing: string | null): { label: string; tone: BadgeTone; detail: string } {
  if (standing === null) return { label: 'Admittable', tone: 'success', detail: 'Nothing known refuses a new agent on this account.' };
  return STANDING_TEXT[standing] ?? { label: standing, tone: 'neutral', detail: 'Refused with this account reason.' };
}

const SOURCE_LABELS: Record<QuotaWindow['source'], string> = {
  'response-headers': 'Provider headers', 'usage-api': 'Usage API', 'cli-status': 'CLI usage-limit event', 'reported-failure': 'Reported failure'
};

function windowLength(seconds: number | null): string {
  if (seconds === null) return 'Unknown window';
  if (seconds % 86_400 === 0) return `${seconds / 86_400}-day window`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}-hour window`;
  return `${Math.round(seconds / 60)}-minute window`;
}

/** A window's one-line description. A null remaining reads "unknown", never zero or unlimited. */
export function describeQuotaWindow(window: QuotaWindow): { title: string; usage: string; source: string } {
  const scope = window.scope === 'model' ? `Model ${window.model ?? ''}` : window.scope === 'organization' ? 'Organization' : 'Account';
  const unit = window.unit === 'percent' ? '%' : window.unit === 'unknown' ? '' : ` ${window.unit}`;
  const remaining = window.remaining === null ? 'Remaining unknown' : `${window.remaining}${unit} remaining`;
  const used = window.used === null ? '' : `, ${window.used}${unit} used`;
  return {
    title: `${scope} · ${windowLength(window.windowSeconds)}`,
    usage: window.exhausted ? `Exhausted${used}` : `${remaining}${used}`,
    source: `${SOURCE_LABELS[window.source] ?? window.source}, ${window.freshness}`
  };
}

export const RUNTIME_ACCOUNTS_READ = '/runtime-accounts';
export const MANAGED_CLIS: readonly ManagedCli[] = ['codex', 'claude-code'];
export const CLI_LABELS: Record<ManagedCli, string> = { codex: 'Codex CLI', 'claude-code': 'Claude Code' };
/** The provider each CLI's API key must belong to. */
export const CLI_PROVIDERS: Record<ManagedCli, string> = { codex: 'openai', 'claude-code': 'anthropic' };

export const STATUS_LABELS: Record<AccountStatus, string> = { active: 'Active', auth_required: 'Sign-in required', revoked: 'Revoked', disabled: 'Disabled' };
export const STATUS_TONES: Record<AccountStatus, BadgeTone> = { active: 'success', auth_required: 'warning', revoked: 'neutral', disabled: 'neutral' };
export const AUTH_MODE_LABELS: Record<RuntimeAccount['authMode'], string> = { 'api-key': 'API key', 'native-subscription': 'Subscription sign-in', organization: 'Organization' };

const FAILURE_TEXT: Record<string, string> = {
  CLI_UNAVAILABLE: 'The CLI could not start. Check that the agent image includes the managed CLIs.',
  EGRESS_UNAVAILABLE: 'The provider-only network path could not be verified, so nothing was started.',
  PROVIDER_REFUSED: 'The provider did not complete the sign-in. Start again.',
  PROMPT_UNRECOGNIZED: 'The CLI did not show the sign-in prompt this version expects. Nothing was relayed.',
  CONNECTION_ENDED: 'The account was revoked or deleted during the sign-in.',
  RUNNER_RESTARTED: 'The runner restarted during the sign-in. Start again.'
};

export function signInFailureText(failure: string | null): string {
  return (failure && FAILURE_TEXT[failure]) ?? 'The sign-in failed. Start again.';
}

export const isSignInOpen = (signIn: SignIn | undefined): boolean => signIn !== undefined && (signIn.state === 'starting' || signIn.state === 'awaiting_user');

/** Only an https verification address is ever rendered as a link. */
export function safeVerificationUrl(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export type ApiKeyAccountInput = { authMode: 'api-key'; credentialId: string; runtimeKinds: ManagedCli[]; displayLabel: string };
export type NativeAccountInput = { authMode: 'native-subscription'; runtime: ManagedCli; displayLabel: string };

export function accountInput(values: { mode: 'api-key' | 'native-subscription'; label: string; credentialId: string; runtime: string; runtimeKinds: string[] }): ApiKeyAccountInput | NativeAccountInput {
  const displayLabel = values.label.trim();
  if (!displayLabel || displayLabel.length > 100) throw new ClientValidationError('Enter a label of up to 100 characters.');
  if (values.mode === 'native-subscription') {
    if (!MANAGED_CLIS.includes(values.runtime as ManagedCli)) throw new ClientValidationError('Choose the CLI to sign in to.');
    return { authMode: 'native-subscription', runtime: values.runtime as ManagedCli, displayLabel };
  }
  const runtimeKinds = values.runtimeKinds.filter((kind): kind is ManagedCli => MANAGED_CLIS.includes(kind as ManagedCli));
  if (!values.credentialId) throw new ClientValidationError('Choose a stored provider key.');
  if (runtimeKinds.length === 0) throw new ClientValidationError('Choose at least one CLI this account serves.');
  return { authMode: 'api-key', credentialId: values.credentialId, runtimeKinds, displayLabel };
}

const unwrap = <T>(body: unknown) => (body as { data: T }).data;

export const runtimeAccountsApi = {
  create: async (input: ApiKeyAccountInput | NativeAccountInput) =>
    unwrap<{ account: RuntimeAccount }>(await apiClient.request(RUNTIME_ACCOUNTS_READ, { method: 'POST', body: input })).account,
  revoke: (account: RuntimeAccount) =>
    apiClient.request(`${bffPath('runtime-accounts', account.connectionId)}/revoke`, { method: 'POST', body: { expectedGrantRevision: account.grantRevision } }),
  remove: (account: RuntimeAccount) =>
    apiClient.request(bffPath('runtime-accounts', account.connectionId), { method: 'DELETE', body: { expectedGrantRevision: account.grantRevision } }),
  startSignIn: async (account: RuntimeAccount) =>
    unwrap<{ signIn: SignIn }>(await apiClient.request(`${bffPath('runtime-accounts', account.connectionId)}/sign-in`, { method: 'POST', body: {} })).signIn,
  cancelSignIn: async (signIn: SignIn) =>
    unwrap<{ signIn: SignIn }>(await apiClient.request(`${bffPath('runtime-account-sign-ins', signIn.signInId)}/cancel`, { method: 'POST', body: {} })).signIn,
  signInPath: (signInId: string) => bffPath('runtime-account-sign-ins', signInId)
};
