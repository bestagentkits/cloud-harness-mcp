import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api-client';
import { pendingSkillGrant, SkillGrantSpentError, SkillGrantStageError, skillApprovalRequest, skillRunBody } from './skill-run-grant';

const SHA = 'c'.repeat(64);
const REPOSITORY = { repositoryId: `repo_${'r'.repeat(24)}`, repositoryAlias: 'api' };

function setup(decide: (path: string) => Promise<unknown> = async () => ({ data: {} })) {
  const request = vi.fn(async (path: string) => decide(path));
  const send = vi.fn(async (body: unknown) => ({ data: { exitCode: 0, output: 'ok' }, body }));
  const body = skillRunBody({ name: 'lint', source: 'workspace', contentSha256: SHA }, 'check.sh', REPOSITORY);
  const grant = pendingSkillGrant({ grantId: 'pvg_1', expiresAt: '2030-01-01T00:00:00.000Z' }, body, send, { request } as never);
  return { request, send, body, grant };
}

describe('skill run grant', () => {
  it('binds the run body to the listed skill, script, source and repository, and freezes it', () => {
    const body = skillRunBody({ name: 'lint', source: 'repository', contentSha256: SHA }, 'check.sh', REPOSITORY);
    expect(body).toEqual({ script: 'check.sh', expectedContentSha256: SHA, source: 'repository', repositoryId: REPOSITORY.repositoryId });
    expect(Object.isFrozen(body)).toBe(true);
    expect(skillRunBody({ name: 'lint', contentSha256: SHA }, 'check.sh', undefined)).toEqual({ script: 'check.sh', expectedContentSha256: SHA });
  });

  it('reads only a 428 approval request as a grant', () => {
    expect(skillApprovalRequest(new ApiError(428, 'm', 'privilege_approval_required', undefined, { grantRequest: { grantId: 'pvg_1' } }))).toEqual({ grantId: 'pvg_1' });
    expect(skillApprovalRequest(new ApiError(428, 'm', 'privilege_approval_required'))).toBeUndefined();
    expect(skillApprovalRequest(new ApiError(400, 'm', 'privilege_approval_required', undefined, { grantRequest: { grantId: 'pvg_1' } }))).toBeUndefined();
    expect(skillApprovalRequest(new Error('x'))).toBeUndefined();
  });

  it('approves the named grant, then sends the same body once more with the grant as its only addition', async () => {
    const { request, send, body, grant } = setup();
    await grant.approveAndRun();
    expect(request).toHaveBeenCalledExactlyOnceWith('/privilege-grants/pvg_1/approve', { method: 'POST', body: {} });
    expect(send).toHaveBeenCalledExactlyOnceWith({ ...body, approvalGrantToken: 'pvg_1' });
    expect(body).not.toHaveProperty('approvalGrantToken');
  });

  it('is usable once: a second approve or a reject after it is refused without a request', async () => {
    const { request, send, grant } = setup();
    await grant.approveAndRun();
    await expect(grant.approveAndRun()).rejects.toBeInstanceOf(SkillGrantSpentError);
    await expect(grant.reject()).rejects.toBeInstanceOf(SkillGrantSpentError);
    await grant.discard();
    expect(request).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not run when the approval is refused, and names the stage that failed', async () => {
    const { send, grant } = setup(async () => { throw new ApiError(404, 'The approval expired or was already decided.', 'not_found'); });
    const failure = await grant.approveAndRun().catch((caught: unknown) => caught);
    expect(failure).toBeInstanceOf(SkillGrantStageError);
    expect((failure as SkillGrantStageError).stage).toBe('approve');
    expect(send).not.toHaveBeenCalled();
  });

  it('names the run stage when the approved run fails', async () => {
    const { send, grant } = setup();
    send.mockRejectedValueOnce(new ApiError(409, 'Changed.', 'conflict'));
    const failure = await grant.approveAndRun().catch((caught: unknown) => caught) as SkillGrantStageError;
    expect(failure.stage).toBe('run');
    expect(failure.cause).toBeInstanceOf(ApiError);
  });

  it('rejects the grant on reject, and on discard only while it is still waiting', async () => {
    const rejected = setup();
    await rejected.grant.reject();
    expect(rejected.request).toHaveBeenCalledExactlyOnceWith('/privilege-grants/pvg_1/reject', { method: 'POST', body: {} });
    const discarded = setup(async () => { throw new Error('offline'); });
    // A failed best-effort reject settles quietly; it is sent with keepalive for `pagehide`.
    await expect(discarded.grant.discard()).resolves.toBeUndefined();
    await discarded.grant.discard();
    expect(discarded.request).toHaveBeenCalledExactlyOnceWith('/privilege-grants/pvg_1/reject', { method: 'POST', body: {}, keepalive: true });
    expect(discarded.send).not.toHaveBeenCalled();
  });

  it('expires at the reported time, and never without one', () => {
    const { grant } = setup();
    expect(grant.expired(Date.parse('2029-12-31T23:59:59.000Z'))).toBe(false);
    expect(grant.expired(Date.parse('2030-01-01T00:00:00.000Z'))).toBe(true);
    const open = pendingSkillGrant({ grantId: 'pvg_2' }, skillRunBody({ name: 'lint', contentSha256: SHA }, 'a.sh', undefined), vi.fn());
    expect(open.expired(Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});
