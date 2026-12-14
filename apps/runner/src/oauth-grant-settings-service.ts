import {
  HarnessError,
  containsControlCharacter,
  OAUTH_GRANT_SECONDS_FLOOR,
  OAUTH_REDIRECT_URI_MAX_LENGTH,
  OAUTH_REDIRECT_URI_PRESETS,
  OAUTH_REDIRECT_URIS_MAX,
  OAUTH_TOKEN_LIFETIME_SECONDS_CEILING,
  OAUTH_TOKEN_LIFETIME_SECONDS_FLOOR,
  OAuthGrantSettingsUpdateInputSchema,
  OAuthRedirectUrisUpdateInputSchema,
  oauthRedirectUriProblem,
  type OAuthGrantSelection,
  type OAuthGrantSettingsView,
  type OAuthProviderCapabilities
} from '@cloud-harness/contracts';
import { providerError, providerErrorMessage } from './cloudflare-access-oauth-provider.js';
import type { OAuthGrantProvider, OAuthGrantProviderSnapshot } from './oauth-grant-provider.js';
import type { OAuthGrantChangeSource, OAuthGrantSettingsRecord } from './state-store.js';

/** Access tokens stay short: refresh re-evaluates provider policy, so a long grant does not weaken it. */
export const OAUTH_TOKEN_LIFETIME_DEFAULT_SECONDS = 900;
const TOKEN_LIFETIME_BOUNDS = { minSeconds: OAUTH_TOKEN_LIFETIME_SECONDS_FLOOR, maxSeconds: OAUTH_TOKEN_LIFETIME_SECONDS_CEILING, defaultSeconds: OAUTH_TOKEN_LIFETIME_DEFAULT_SECONDS };
const MIN_GRANT_SECONDS = OAUTH_GRANT_SECONDS_FLOOR;
/**
 * Reasons that say the provider itself could not be read or confirmed. Refusals
 * such as a revision conflict reached the provider fine, so they are not
 * recorded as a failed sync.
 */
const SYNC_FAILURE_REASONS = new Set([
  'provider_unreachable', 'provider_invalid_response', 'provider_permission_denied',
  'provider_write_denied', 'provider_application_not_found', 'write_unconfirmed', 'readback_mismatch'
]);
const GRANT_PRESETS_SECONDS = [86_400, 604_800, 1_209_600, 2_592_000];
/** Audit lists hold one URI per line; validated URIs never contain whitespace. */
const AUDIT_URI_SEPARATOR = '\n';
const REDIRECT_URI_PRESETS = OAUTH_REDIRECT_URI_PRESETS.map((preset) => ({ id: preset.id, label: preset.label, uris: [...preset.uris] }));

/**
 * Why the provider's current allowlist cannot be shown or replaced here, or `null`. A value
 * that could carry a secret (query, credentials, fragment) is never projected to the browser
 * or copied into an audit record, so such a list is left to Cloudflare Zero Trust, as are an
 * unreadable list and one larger than a save may send.
 */
function isAbsoluteUri(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:./.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function redirectListProblem(snapshot: OAuthGrantProviderSnapshot): string | null {
  if (snapshot.redirectUrisMalformed) return 'Cloudflare returned a redirect allowlist Cloud Harness cannot read. Review it in Cloudflare Zero Trust.';
  const uris = snapshot.redirectUris ?? [];
  if (uris.some((uri) => /[?#@\s]/.test(uri) || containsControlCharacter(uri) || uri.length > OAUTH_REDIRECT_URI_MAX_LENGTH)) {
    return 'A redirect URI in Cloudflare contains a query string, credentials, a fragment, whitespace or control characters, or is too long, so the list is not shown here. Fix it in Cloudflare Zero Trust, then reload.';
  }
  // A native client's custom-scheme callback (cursor://..., com.example.app:/cb) is kept, but every
  // entry must at least be an absolute URI before it is shown in a writable view or audited.
  if (uris.some((uri) => !isAbsoluteUri(uri))) {
    return 'A redirect URI in Cloudflare is not an absolute URI, so the list is not shown here. Fix it in Cloudflare Zero Trust, then reload.';
  }
  if (uris.length > OAUTH_REDIRECT_URIS_MAX) return `Cloudflare holds more than ${OAUTH_REDIRECT_URIS_MAX} redirect URIs, more than this panel can save. Manage them in Cloudflare Zero Trust.`;
  return null;
}

type OAuthGrantStore = {
  getOAuthGrantSettings(): OAuthGrantSettingsRecord;
  setOAuthGrantDesired(desired: { grantMode: 'provider-maximum' | 'custom'; grantSeconds: number; tokenLifetimeSeconds: number; managedBy: OAuthGrantChangeSource }, at?: number): void;
  recordOAuthGrantSync(ok: boolean, errorCode: string | null, at?: number): void;
};
type AuditSink = (ownerId: string, action: string, details: Record<string, string | number | boolean>) => void;

export type OAuthDefaultReconcileOutcome = 'not-configured' | 'read-only' | 'already-managed' | 'left-unmanaged' | 'applied-provider-maximum' | 'failed';

/**
 * Owns the inbound MCP OAuth grant settings shown under Dashboard Settings.
 * The provider is always the authority for effective values: local state only
 * records what Cloud Harness applied and confirmed on read-back, so a provider
 * failure can never leave the Dashboard reporting a value the provider lacks.
 */
export class OAuthGrantSettingsService {
  /**
   * Provider writes are read-check-write with no provider-side lock, so every
   * write from this runner runs one at a time; otherwise the startup default
   * and a Dashboard save could both pass the revision check and the later PUT
   * would silently replace a value the operator was told was saved.
   */
  private writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: OAuthGrantStore,
    private readonly provider: OAuthGrantProvider | undefined,
    private readonly audit: AuditSink = () => undefined,
    private readonly now: () => number = Date.now
  ) {}

  async view(): Promise<OAuthGrantSettingsView> {
    if (!this.provider) return this.unconfiguredView();
    let snapshot: OAuthGrantProviderSnapshot | undefined;
    let failure: string | undefined;
    try {
      snapshot = await this.provider.read();
      this.store.recordOAuthGrantSync(true, null, this.now());
    } catch (error) {
      failure = reasonOf(error);
      this.store.recordOAuthGrantSync(false, failure, this.now());
    }
    return this.buildView(snapshot, failure);
  }

  async update(ownerId: string, rawInput: unknown): Promise<OAuthGrantSettingsView> {
    return await this.serialized(() => this.applyUpdate(ownerId, rawInput));
  }

  private async applyUpdate(ownerId: string, rawInput: unknown): Promise<OAuthGrantSettingsView> {
    const input = OAuthGrantSettingsUpdateInputSchema.parse(rawInput);
    const provider = this.provider;
    if (!provider) throw new HarnessError('FORBIDDEN', 'No OAuth provider integration is configured, so these settings are read-only.', 403, false, { reason: 'provider_not_configured' });
    const grantSeconds = input.grant.mode === 'provider-maximum' ? provider.maxGrantSeconds : input.grant.seconds;
    const bounds = this.capabilities(true);
    if (grantSeconds < bounds.minGrantSeconds || (bounds.maxGrantSeconds !== null && grantSeconds > bounds.maxGrantSeconds)) {
      throw new HarnessError('INVALID_INPUT', `The grant duration must be between ${bounds.minGrantSeconds} and ${bounds.maxGrantSeconds ?? grantSeconds} seconds.`, 400, false, { reason: 'grant_out_of_bounds' });
    }
    if (input.tokenLifetimeSeconds < bounds.tokenLifetime.minSeconds || input.tokenLifetimeSeconds > bounds.tokenLifetime.maxSeconds) {
      throw new HarnessError('INVALID_INPUT', `The access-token lifetime must be between ${bounds.tokenLifetime.minSeconds} and ${bounds.tokenLifetime.maxSeconds} seconds.`, 400, false, { reason: 'token_lifetime_out_of_bounds' });
    }
    let snapshot: OAuthGrantProviderSnapshot;
    try {
      snapshot = await provider.write({ grantSeconds, tokenLifetimeSeconds: input.tokenLifetimeSeconds }, input.expectedRevision);
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
    this.store.setOAuthGrantDesired({ grantMode: input.grant.mode, grantSeconds, tokenLifetimeSeconds: input.tokenLifetimeSeconds, managedBy: 'dashboard' }, this.now());
    this.audit(ownerId, 'settings.oauth_grant.changed', {
      provider: provider.id,
      grantMode: input.grant.mode,
      grantSeconds,
      tokenLifetimeSeconds: input.tokenLifetimeSeconds
    });
    return this.buildView(snapshot);
  }

  /**
   * Replace the dynamic-client-registration redirect allowlist. It decides
   * where authorization codes may be delivered, so every URI is validated here
   * before the provider sees it, and the change is audited with what was added
   * and removed.
   */
  async updateRedirectUris(ownerId: string, rawInput: unknown): Promise<OAuthGrantSettingsView> {
    return await this.serialized(() => this.applyRedirectUris(ownerId, rawInput));
  }

  private async applyRedirectUris(ownerId: string, rawInput: unknown): Promise<OAuthGrantSettingsView> {
    const input = OAuthRedirectUrisUpdateInputSchema.parse(rawInput);
    const provider = this.provider;
    if (!provider) throw new HarnessError('FORBIDDEN', 'No OAuth provider integration is configured, so these settings are read-only.', 403, false, { reason: 'provider_not_configured' });
    const uris = [...new Set(input.uris)];
    let before: OAuthGrantProviderSnapshot;
    let snapshot: OAuthGrantProviderSnapshot;
    try {
      before = await provider.read();
      // The revision fingerprints the whole OAuth configuration, so a baseline at the
      // expected revision holds exactly the allowlist the adapter's guarded write replaces.
      if (before.revision !== input.expectedRevision) throw providerError('revision_conflict');
      const problem = redirectListProblem(before);
      if (problem) throw new HarnessError('CONFLICT', problem, 409, false, { reason: 'redirect_uris_unmanageable' });
      // Entries Cloudflare already holds (such as a native app's custom-scheme callback) are
      // kept as they are; only new ones must meet the rules. Name an entry by position: the
      // value itself is never echoed back into an error.
      const existing = new Set(before.redirectUris ?? []);
      uris.forEach((uri, index) => {
        const invalid = existing.has(uri) ? null : oauthRedirectUriProblem(uri);
        if (invalid) throw new HarnessError('INVALID_INPUT', `Redirect URI ${index + 1}: ${invalid}`, 400, false, { reason: 'redirect_uri_invalid' });
      });
      snapshot = await provider.writeRedirectUris(uris, input.expectedRevision);
      // A read-back this panel could not show is not a confirmation either.
      if (redirectListProblem(snapshot)) throw providerError('readback_mismatch');
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
    this.store.recordOAuthGrantSync(true, null, this.now());
    const previous = new Set(before.redirectUris ?? []);
    const next = new Set(uris);
    this.audit(ownerId, 'settings.oauth_redirect_uris.changed', {
      provider: provider.id,
      count: uris.length,
      added: uris.filter((uri) => !previous.has(uri)).join(AUDIT_URI_SEPARATOR),
      removed: [...previous].filter((uri) => !next.has(uri)).join(AUDIT_URI_SEPARATOR)
    });
    return this.buildView(snapshot);
  }

  /**
   * New installs default to the provider maximum. A provider value that an
   * operator already set explicitly is left unmanaged, never overwritten; the
   * Dashboard offers adopting the default instead. The same holds for an
   * explicit access-token lifetime: it is kept, and one outside the bounds
   * this panel offers leaves the whole configuration unmanaged. The result is
   * recorded as applied by the startup default; it never throws.
   */
  async reconcileDefault(): Promise<OAuthDefaultReconcileOutcome> {
    const provider = this.provider;
    if (!provider) return 'not-configured';
    if (!provider.canWrite) return 'read-only';
    return await this.serialized(async () => {
      try {
        // Checked inside the write queue, so a Dashboard save that finished
        // first is never replaced by the default.
        if (this.store.getOAuthGrantSettings().desired) return 'already-managed';
        const snapshot = await provider.read();
        const token = snapshot.tokenLifetimeSeconds;
        const tokenInBounds = token !== null && token >= TOKEN_LIFETIME_BOUNDS.minSeconds && token <= TOKEN_LIFETIME_BOUNDS.maxSeconds;
        if (!snapshot.oauthEnabled || snapshot.unsupportedReason || snapshot.grantExplicitlyConfigured
          || (snapshot.tokenLifetimeExplicitlyConfigured && !tokenInBounds)) {
          this.store.recordOAuthGrantSync(true, null, this.now());
          return 'left-unmanaged';
        }
        const tokenLifetimeSeconds = tokenInBounds ? token : TOKEN_LIFETIME_BOUNDS.defaultSeconds;
        await provider.write({ grantSeconds: provider.maxGrantSeconds, tokenLifetimeSeconds }, snapshot.revision);
        this.store.setOAuthGrantDesired({ grantMode: 'provider-maximum', grantSeconds: provider.maxGrantSeconds, tokenLifetimeSeconds, managedBy: 'startup-default' }, this.now());
        return 'applied-provider-maximum';
      } catch (error) {
        try { this.recordFailure(error); } catch { /* the outcome below is still logged */ }
        return 'failed';
      }
    });
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writes.then(task, task);
    this.writes = run.catch(() => undefined);
    return run;
  }

  private recordFailure(error: unknown): void {
    const reason = reasonOf(error);
    if (SYNC_FAILURE_REASONS.has(reason)) this.store.recordOAuthGrantSync(false, reason, this.now());
  }

  private buildView(snapshot: OAuthGrantProviderSnapshot | undefined, failure?: string): OAuthGrantSettingsView {
    const provider = this.provider!;
    const record = this.store.getOAuthGrantSettings();
    const desired = record.desired;
    const writable = provider.canWrite && snapshot !== undefined && snapshot.oauthEnabled && snapshot.unsupportedReason === null;
    const matchesDesired = desired !== undefined && snapshot !== undefined
      && snapshot.grantSeconds === desired.grantSeconds && snapshot.tokenLifetimeSeconds === desired.tokenLifetimeSeconds;
    let readOnlyReason: string | null = null;
    if (failure) readOnlyReason = providerErrorMessage(failure);
    else if (!provider.canWrite) readOnlyReason = providerErrorMessage('provider_read_only');
    else if (snapshot?.unsupportedReason) readOnlyReason = providerErrorMessage(snapshot.unsupportedReason);
    else if (snapshot && !snapshot.oauthEnabled) readOnlyReason = providerErrorMessage('managed_oauth_disabled');
    return {
      provider: { id: provider.id, label: provider.label },
      capabilities: { ...this.capabilities(snapshot !== undefined), canWriteGrantConfiguration: writable },
      effective: snapshot ? {
        oauthEnabled: snapshot.oauthEnabled,
        grantSeconds: snapshot.grantSeconds,
        grantExplicitlyConfigured: snapshot.grantExplicitlyConfigured,
        grantIsProviderMaximum: snapshot.grantSeconds !== null && snapshot.grantSeconds === provider.maxGrantSeconds,
        tokenLifetimeSeconds: snapshot.tokenLifetimeSeconds
      } : null,
      management: {
        state: desired === undefined ? 'unmanaged' : snapshot === undefined || matchesDesired ? 'managed' : 'drifted',
        desired: desired ? { grant: selection(desired), tokenLifetimeSeconds: desired.tokenLifetimeSeconds } : null,
        updatedAt: desired?.managedAt ? new Date(desired.managedAt).toISOString() : null,
        updatedBy: desired?.managedBy ?? null
      },
      revision: snapshot?.revision ?? null,
      lastSync: record.lastSync ? { at: new Date(record.lastSync.at).toISOString(), ok: record.lastSync.ok, errorCode: record.lastSync.errorCode } : null,
      readOnlyReason,
      redirectUris: this.redirectView(snapshot, writable)
    };
  }

  private redirectView(snapshot: OAuthGrantProviderSnapshot | undefined, writable: boolean): OAuthGrantSettingsView['redirectUris'] {
    const problem = snapshot ? redirectListProblem(snapshot) : null;
    return {
      canWrite: writable && problem === null,
      dynamicRegistrationEnabled: snapshot?.dynamicRegistrationEnabled ?? null,
      allowAnyOnLocalhost: snapshot?.allowAnyOnLocalhost ?? null,
      allowAnyOnLoopback: snapshot?.allowAnyOnLoopback ?? null,
      uris: problem === null ? snapshot?.redirectUris ?? null : null,
      readOnlyReason: problem,
      presets: REDIRECT_URI_PRESETS
    };
  }

  private capabilities(canRead: boolean): OAuthProviderCapabilities {
    const max = this.provider?.maxGrantSeconds ?? null;
    return {
      canReadGrantConfiguration: canRead,
      canWriteGrantConfiguration: false,
      supportsUnboundedGrant: this.provider?.supportsUnboundedGrant === true,
      maxGrantSeconds: max,
      minGrantSeconds: MIN_GRANT_SECONDS,
      grantPresetsSeconds: max === null ? [] : GRANT_PRESETS_SECONDS.filter((seconds) => seconds < max),
      tokenLifetime: { ...TOKEN_LIFETIME_BOUNDS }
    };
  }

  private unconfiguredView(): OAuthGrantSettingsView {
    return {
      provider: { id: 'none', label: 'Not configured' },
      capabilities: this.capabilities(false),
      effective: null,
      management: { state: 'unconfigured', desired: null, updatedAt: null, updatedBy: null },
      revision: null,
      lastSync: null,
      readOnlyReason: 'No OAuth provider integration is configured. Grant lifetimes and redirect URIs are managed outside Cloud Harness.',
      redirectUris: this.redirectView(undefined, false)
    };
  }
}

function selection(desired: NonNullable<OAuthGrantSettingsRecord['desired']>): OAuthGrantSelection {
  return desired.grantMode === 'provider-maximum' ? { mode: 'provider-maximum' } : { mode: 'custom', seconds: desired.grantSeconds };
}

function reasonOf(error: unknown): string {
  const reason = error instanceof HarnessError ? error.details?.reason : undefined;
  return typeof reason === 'string' && /^[a-z_]{1,64}$/.test(reason) ? reason : 'provider_unreachable';
}
