/**
 * The skill-run privilege grant (`skills_run` in `packages/contracts/src/tool-schemas.ts`).
 *
 * A skill script runs in a disposable helper container only with an owner grant. The first run
 * request carries no grant, and the runner answers 428 with the single-use grant it minted for
 * a descriptor of exactly that request (`skillRunGrantDescriptor` in
 * `apps/runner/src/workspace-service.ts`: skill, script, digest, source, repository, timeout and
 * arguments). The owner approves that grant and the run is sent once more, byte for byte the
 * same body plus `approvalGrantToken`; any other body hashes to a different descriptor and the
 * runner refuses it.
 *
 * The grant id is the token. It lives only in the closures `pendingSkillGrant` returns: never
 * in React Query's cache, Web Storage, the URL or a log line, and it is spent (or dropped) by
 * the first approve, reject or discard.
 */
import { ApiError, apiClient, type GrantRequest } from '@/lib/api-client';
import type { ListedRepository, WorkspaceSkill } from './automation-model';

/** The run body the runner binds its grant to. Frozen, so the retry cannot drift from it. */
export type SkillRunBody = Readonly<{
  script: string;
  expectedContentSha256: string;
  source?: string;
  repositoryId?: string;
}>;

export function skillRunBody(skill: WorkspaceSkill & { contentSha256: string }, script: string, repository: ListedRepository | undefined): SkillRunBody {
  return Object.freeze({
    script,
    expectedContentSha256: skill.contentSha256,
    ...(skill.source ? { source: skill.source } : {}),
    ...(repository ? { repositoryId: repository.repositoryId } : {})
  });
}

/** The grant a skill run waits on, or undefined for any other failure. */
export function skillApprovalRequest(error: unknown): GrantRequest | undefined {
  return error instanceof ApiError && error.status === 428 && error.code === 'privilege_approval_required' ? error.grantRequest : undefined;
}

/** The stage a granted run failed at, so the dialog can say which step did not happen. */
export class SkillGrantStageError extends Error {
  override name = 'SkillGrantStageError';
  readonly stage: 'approve' | 'run';
  constructor(stage: 'approve' | 'run', cause: unknown) {
    super(stage === 'approve' ? 'The approval was not recorded.' : 'The approved run failed.', { cause });
    this.stage = stage;
  }
}

/** A grant that is no longer usable: it was approved, rejected or discarded already. */
export class SkillGrantSpentError extends Error {
  override name = 'SkillGrantSpentError';
  constructor() { super('This approval was already used. Run the script again to request a new one.'); }
}

export type PendingSkillGrant = {
  /** When the runner stops honouring the grant (ISO time), when the BFF reported it. */
  readonly expiresAt: string | undefined;
  /** Whether the grant has passed its expiry at `now`; a grant without one never expires here. */
  expired: (now?: number) => boolean;
  /** Approves the grant, then sends the same run body once more with it. Usable once. */
  approveAndRun: () => Promise<unknown>;
  /** Rejects the grant so it leaves the Approvals list. Usable once. */
  reject: () => Promise<void>;
  /**
   * Drops the token; a grant not yet approved is rejected on a best-effort basis. The runner
   * hands the same pending grant back for an identical run request, so a caller that may send
   * that request again must await the returned promise first, or the late reject can land on
   * the grant the new request is shown.
   */
  discard: () => Promise<void>;
};

type Requester = Pick<typeof apiClient, 'request'>;

/**
 * Binds one grant to one run. `send` posts a body to the skill's run route; it receives the
 * frozen body plus the token for the retry, and nothing else can reach the token.
 */
export function pendingSkillGrant(
  grant: GrantRequest,
  body: SkillRunBody,
  send: (body: SkillRunBody & { approvalGrantToken?: string }) => Promise<unknown>,
  client: Requester = apiClient
): PendingSkillGrant {
  let token: string | undefined = grant.grantId;
  const decide = (grantId: string, decision: 'approve' | 'reject', keepalive = false) =>
    client.request(`/privilege-grants/${encodeURIComponent(grantId)}/${decision}`, { method: 'POST', body: {}, ...(keepalive ? { keepalive } : {}) });
  const take = () => {
    const taken = token;
    token = undefined;
    if (!taken) throw new SkillGrantSpentError();
    return taken;
  };
  const expiry = grant.expiresAt ? Date.parse(grant.expiresAt) : Number.NaN;
  return {
    expiresAt: grant.expiresAt,
    expired: (now = Date.now()) => Number.isFinite(expiry) && now >= expiry,
    async approveAndRun() {
      const grantId = take();
      try { await decide(grantId, 'approve'); } catch (error) { throw new SkillGrantStageError('approve', error); }
      try { return await send({ ...body, approvalGrantToken: grantId }); } catch (error) { throw new SkillGrantStageError('run', error); }
    },
    async reject() {
      await decide(take(), 'reject');
    },
    async discard() {
      if (!token) return;
      // keepalive: the reject may be sent from `pagehide`, as the page unloads.
      await decide(take(), 'reject', true).then(() => undefined, () => undefined);
    }
  };
}
