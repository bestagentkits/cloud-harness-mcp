import type { ChatGptAccount, ChatGptCredentialStore } from './credential-store.js';
import { evaluateChatGptEligibility } from './eligibility.js';
import { ChatGptPlanError } from './errors.js';
import { AuthorizationAttempt, refreshTokens, revokeRefreshToken, type FetchLike } from './oauth.js';
import { listPlanModels, sendPlanResponse, type PlanModel, type PlanResponse } from './responses.js';

const REFRESH_MARGIN_MS = 5 * 60_000;

export type ChatGptStatus =
  | { state: 'disconnected' }
  | { state: 'reauthorization_required'; email: string | undefined }
  | { state: 'connected'; email: string | undefined; accessTokenExpiresAt: number; scopes: string[] };

export type ChatGptPlanOptions = {
  store: ChatGptCredentialStore;
  /** Read on every use, so turning the flag off stops an already connected account. */
  environment: Readonly<Record<string, string | undefined>>;
  fetcher?: FetchLike;
  now?: () => number;
};

/** The one entry point to the ChatGPT plan lane. Every call that uses the plan is gated. */
export class ChatGptPlanService {
  private readonly fetcher: FetchLike;
  private readonly now: () => number;

  constructor(private readonly options: ChatGptPlanOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private assertEligible(): void {
    const eligibility = evaluateChatGptEligibility(this.options.environment);
    if (!eligibility.eligible) {
      throw new ChatGptPlanError('not_eligible', `ChatGPT plan usage is not available here: ${eligibility.reasons.join('; ')}.`);
    }
  }

  status(principalId: string): ChatGptStatus {
    const account = this.options.store.read(principalId);
    if (!account) return { state: 'disconnected' };
    if (!account.session) return { state: 'reauthorization_required', email: account.email };
    return { state: 'connected', email: account.email, accessTokenExpiresAt: account.session.expiresAt, scopes: account.session.scopes };
  }

  /** `newClient` registers again, replacing the stored client and account once the sign-in succeeds. */
  startAuthorization(principalId: string, redirectUri: string, { newClient = false } = {}): AuthorizationAttempt {
    this.assertEligible();
    const account = newClient ? undefined : this.options.store.read(principalId);
    return new AuthorizationAttempt({
      hostId: this.options.store.hostId(),
      redirectUri,
      existing: account && { clientId: account.clientId, subject: account.subject },
      fetcher: this.fetcher,
      now: this.now
    });
  }

  async completeAuthorization(principalId: string, attempt: AuthorizationAttempt, callbackUrl: string): Promise<void> {
    this.assertEligible();
    const session = await attempt.complete(callbackUrl);
    let previous: ChatGptAccount | undefined;
    try {
      await this.options.store.exclusive(principalId, async (current, write) => {
        previous = current;
        write({ clientId: session.clientId, subject: session.subject, email: session.email, session });
      });
    } catch (error) {
      await revokeRefreshToken(this.fetcher, session.clientId, session.refreshToken);
      throw error;
    }
    // The replaced sign-in would otherwise stay valid with nothing left that can end it.
    if (previous?.session) await revokeRefreshToken(this.fetcher, previous.clientId, previous.session.refreshToken);
  }

  /** A usable access token. It stays inside the runner and is never returned to a client. */
  private async accessToken(principalId: string): Promise<string> {
    this.assertEligible();
    return await this.options.store.exclusive(principalId, async (account, write) => {
      if (!account) throw new ChatGptPlanError('not_connected', 'No ChatGPT account is connected.');
      const session = account.session;
      if (!session) throw new ChatGptPlanError('reauthorization_required', 'The sign-in is no longer valid. Connect again.');
      if (session.expiresAt - this.now() > REFRESH_MARGIN_MS) return session.accessToken;
      try {
        const tokens = await refreshTokens(this.fetcher, account.clientId, session, this.now());
        write({ ...account, session: { ...session, ...tokens } });
        return tokens.accessToken;
      } catch (error) {
        // Only a terminal refusal clears the tokens; a network or server failure keeps them.
        if (error instanceof ChatGptPlanError && error.code === 'reauthorization_required') write({ ...account, session: undefined });
        throw error;
      }
    });
  }

  async listModels(principalId: string): Promise<PlanModel[]> {
    return await listPlanModels(this.fetcher, await this.accessToken(principalId));
  }

  async createResponse(principalId: string, body: Record<string, unknown>): Promise<PlanResponse> {
    return await sendPlanResponse(this.fetcher, await this.accessToken(principalId), body);
  }

  /**
   * Revokes and clears the tokens. It stays available while the gate is closed, since it only
   * removes access. The client registration is kept for a later sign-in.
   */
  async disconnect(principalId: string): Promise<{ disconnected: boolean; revocationConfirmed: boolean }> {
    return await this.options.store.exclusive(principalId, async (account, write) => {
      if (!account?.session) return { disconnected: false, revocationConfirmed: false };
      const revocationConfirmed = await revokeRefreshToken(this.fetcher, account.clientId, account.session.refreshToken);
      write({ ...account, session: undefined });
      return { disconnected: true, revocationConfirmed };
    });
  }
}
