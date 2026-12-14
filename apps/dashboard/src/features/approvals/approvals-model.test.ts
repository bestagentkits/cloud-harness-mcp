import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '@/lib/api-client';
import type * as ApiClientModule from '@/lib/api-client';
import {
  approvalAgentDetailFrom,
  approvalBundleEntryText,
  approvalEditText,
  type AgentApproval,
  agentAdvisorText,
  agentApprovalIsActionable,
  agentApprovalsFrom,
  agentApprovalStateLabel,
  agentCommandText,
  agentDecisionErrorText,
  agentDiffText,
  agentGateReasons,
  agentRunHref,
  APPROVAL_READS,
  approvalFeedApi,
  approvalFeedErrorText,
  approvalFeedFrom,
  type ApprovalFeedItem,
  approvalItemHref,
  approvalItemIsDecidable,
  approvalItemIsRememberable,
  approvalItemStateLabel,
  groupApprovalItems,
  approvalsApi,
  type PackagePlan,
  type PrivilegeGrant,
  formatPackageBytes,
  grantIsActionable,
  grantStatusLabel,
  pendingApprovals,
  planCanWithdraw,
  planIsActionable,
  planRisks,
  planStatusLabel,
  runtimeText,
  shortDigest
} from './approvals-model';

import { pendingAgentApprovalCount } from '@/lib/approvals-summary';

vi.mock('@/lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiClientModule>();
  return { ...actual, apiClient: { request: vi.fn() } };
});

const request = vi.mocked(apiClient.request);
beforeEach(() => request.mockReset());

const NOW = Date.parse('2026-10-20T12:00:00.000Z');
const PAST = '2026-10-20T11:00:00.000Z';
const FUTURE = '2026-10-20T13:00:00.000Z';

const grant = (patch: Partial<PrivilegeGrant> = {}): PrivilegeGrant => ({
  id: 'grant-1', workspaceId: 'ws-1', command: 'npm install left-pad', status: 'PENDING', expiresAt: FUTURE, ...patch
});

const plan = (patch: Partial<PackagePlan> = {}): PackagePlan => ({
  planId: 'plan-1', planDigest: 'sha256:0123456789abcdef0123456789abcdef', status: 'PENDING_APPROVAL', name: 'left-pad', version: '1.3.0', expiresAt: FUTURE, ...patch
});

describe('grant state', () => {
  it('is actionable only while pending and unexpired', () => {
    expect(grantIsActionable(grant(), NOW)).toBe(true);
    expect(grantIsActionable(grant({ expiresAt: PAST }), NOW)).toBe(false);
    expect(grantIsActionable(grant({ status: 'APPROVED' }), NOW)).toBe(false);
  });

  it('treats an expiry equal to now as expired, and a missing or empty expiry as none', () => {
    expect(grantIsActionable(grant({ expiresAt: new Date(NOW).toISOString() }), NOW)).toBe(false);
    expect(grantIsActionable(grant({ expiresAt: null }), NOW)).toBe(true);
    expect(grantIsActionable(grant({ expiresAt: '' }), NOW)).toBe(true);
  });

  it('reads a pending grant past its expiry as Expired', () => {
    expect(grantStatusLabel(grant({ expiresAt: PAST }), NOW)).toBe('Expired');
    expect(grantStatusLabel(grant(), NOW)).toBe('Pending');
    expect(grantStatusLabel(grant({ status: 'APPROVED', expiresAt: PAST }), NOW)).toBe('Approved');
    expect(grantStatusLabel(grant({ status: 'CONSUMED' }), NOW)).toBe('Used');
    expect(grantStatusLabel(grant({ status: 'SOMETHING_NEW' }), NOW)).toBe('SOMETHING_NEW');
  });
});

describe('plan state', () => {
  it('is actionable only while pending and unexpired', () => {
    expect(planIsActionable(plan(), NOW)).toBe(true);
    expect(planIsActionable(plan({ expiresAt: PAST }), NOW)).toBe(false);
    expect(planIsActionable(plan({ status: 'APPROVED' }), NOW)).toBe(false);
  });

  it('allows withdrawal only of an approved plan that has not expired', () => {
    expect(planCanWithdraw(plan({ status: 'APPROVED' }), NOW)).toBe(true);
    expect(planCanWithdraw(plan({ status: 'APPROVED', expiresAt: PAST }), NOW)).toBe(false);
    expect(planCanWithdraw(plan(), NOW)).toBe(false);
  });

  it('labels each status, and reads an open plan past its expiry as Expired', () => {
    expect(planStatusLabel(plan(), NOW)).toBe('Pending');
    expect(planStatusLabel(plan({ status: 'APPROVED' }), NOW)).toBe('Approved, awaiting apply');
    expect(planStatusLabel(plan({ status: 'APPROVED', expiresAt: PAST }), NOW)).toBe('Expired');
    expect(planStatusLabel(plan({ expiresAt: PAST }), NOW)).toBe('Expired');
    expect(planStatusLabel(plan({ status: 'CONSUMED' }), NOW)).toBe('Applied');
    expect(planStatusLabel(plan({ status: 'REJECTED' }), NOW)).toBe('Rejected');
    expect(planStatusLabel(plan({ status: 'MYSTERY' }), NOW)).toBe('Unknown');
  });
});

describe('shortDigest', () => {
  const digest = 'sha256:0123456789abcdef0123456789abcdef';

  it('keeps the leading 12 and trailing 6 characters of a long digest', () => {
    expect(shortDigest(digest)).toBe('sha256:01234…abcdef');
  });

  it('leaves a digest of 20 characters or fewer unchanged', () => {
    expect(shortDigest('a'.repeat(20))).toBe('a'.repeat(20));
    expect(shortDigest('a'.repeat(21))).toBe(`${'a'.repeat(12)}…${'a'.repeat(6)}`);
  });
});

describe('formatPackageBytes', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KiB'],
    [10_240, '10 KiB'],
    [1_048_576, '1.0 MiB'],
    [5 * 1024 ** 3, '5.0 GiB'],
    [1024 ** 5, '1024 TiB']
  ])('formats %d bytes as %s', (bytes, text) => {
    expect(formatPackageBytes(bytes)).toBe(text);
  });

  it.each([null, undefined, -1, 'not a number', Number.NaN])('reads %s as Unknown', (value) => {
    expect(formatPackageBytes(value)).toBe('Unknown');
  });
});

describe('runtimeText', () => {
  it('lists only the runtimes the plan reports, in a fixed order', () => {
    expect(runtimeText({ node: '20.11.1', npm: '10.2.4', python: null, uv: '' })).toBe('Node 20.11.1 · npm 10.2.4');
    expect(runtimeText({ uv: '0.4.0', python: '3.12.2' })).toBe('Python 3.12.2 · uv 0.4.0');
  });

  it('reports a missing runtime as not reported', () => {
    expect(runtimeText(null)).toBe('Not reported');
    expect(runtimeText({})).toBe('Not reported');
  });
});

describe('planRisks', () => {
  it('returns no risks for a plain plan', () => {
    expect(planRisks(plan())).toEqual([]);
  });

  it('warns about lifecycle scripts, collisions and a stale package, in that order', () => {
    const risks = planRisks(plan({
      lifecycleScripts: true,
      conflicts: [{ binary: 'tsc', name: 'typescript', scope: 'workspace' }, { binary: 'eslint', name: 'eslint-global' }],
      stale: true
    }));
    expect(risks).toEqual([
      'Runs npm lifecycle scripts while building. Install scripts execute package code in the builder.',
      'Binary name collisions: tsc (already provided by typescript in a workspace), eslint (already provided by eslint-global). The apply is refused until they are resolved.',
      'The package changed after this plan was made. Approval will be refused; create a new plan.'
    ]);
  });
});

describe('pendingApprovals', () => {
  it('counts only actionable grants and actionable plans for the nav badge', () => {
    const grants = [grant(), grant({ id: 'g2', expiresAt: PAST }), grant({ id: 'g3', status: 'APPROVED' })];
    const plans = [plan(), plan({ planId: 'p2', status: 'APPROVED' }), plan({ planId: 'p3', expiresAt: PAST })];
    expect(pendingApprovals(grants, plans, [], NOW)).toBe(2);
    expect(pendingApprovals([], [], [], NOW)).toBe(0);
  });

  it('adds actionable agent actions to the badge count', () => {
    expect(pendingApprovals([], [], [agent(), agent({ state: 'DENIED' }), agent({ expiresAt: new Date(PAST).toISOString() })], NOW)).toBe(1);
  });
});

const APV = `apv_${'a'.repeat(32)}`;
const WFL = `wfl_${'b'.repeat(32)}`;
function agent(overrides: Partial<AgentApproval> = {}): AgentApproval {
  return {
    approvalId: APV, workflowId: WFL, step: 'push', state: 'PENDING', descriptorDigest: 'c'.repeat(64),
    expiresAt: new Date(NOW + 60_000).toISOString(), ...overrides
  };
}

describe('agent action approvals', () => {
  it('is actionable only while PENDING, unexpired, and with a well-formed id and digest', () => {
    expect(agentApprovalIsActionable(agent(), NOW)).toBe(true);
    expect(agentApprovalIsActionable(agent({ expiresAt: 'not a date' }), NOW)).toBe(true);
    for (const overrides of [{ state: 'APPROVED' }, { state: 'EXPIRED' }, { expiresAt: new Date(NOW).toISOString() }, { descriptorDigest: 'short' }, { descriptorDigest: null }, { approvalId: 'apv_x' }]) {
      expect(agentApprovalIsActionable(agent(overrides), NOW)).toBe(false);
    }
    expect(agentApprovalIsActionable(undefined, NOW)).toBe(false);
  });

  it('labels a lapsed PENDING request Expired and an unknown state Unknown', () => {
    expect(agentApprovalStateLabel(agent(), NOW)).toBe('Pending');
    expect(agentApprovalStateLabel(agent({ expiresAt: new Date(PAST).toISOString() }), NOW)).toBe('Expired');
    expect(agentApprovalStateLabel(agent({ state: 'CONSUMED' }), NOW)).toBe('Approved and used');
    expect(agentApprovalStateLabel(agent({ state: 'SOMETHING' }), NOW)).toBe('Unknown');
  });

  it('prints argv unambiguously, like the classic Dashboard', () => {
    expect(agentCommandText(['npm', 'test'])).toBe('npm test');
    expect(agentCommandText(['a,b'])).toBe('"a,b"');
    expect(agentCommandText(['a', 'b'])).toBe('a b');
    expect(agentCommandText(['echo', 'two words', '', 'q"uote', 'back\\slash'])).toBe('echo "two words" "" "q\\"uote" "back\\\\slash"');
  });

  it('lists gate reasons, falling back to the reason code', () => {
    expect(agentGateReasons({ reasons: [{ code: 'a', detail: 'why' }, { code: 'b' }] })).toEqual([{ code: 'a', detail: 'why' }, { code: 'b', detail: undefined }]);
    expect(agentGateReasons({ reasons: [], reasonCode: 'class_requires_approval' })).toEqual([{ code: 'class_requires_approval', detail: undefined }]);
    expect(agentGateReasons(null)).toEqual([]);
  });

  it('describes the advisor without ever presenting it as a decision', () => {
    expect(agentAdvisorText({ advisor: { consulted: true, effect: 'escalate', risk: 0.8, confidence: 0.95, decisionId: 'dec_1' } })).toBe('escalate · risk 0.80 · confidence 0.95 · dec_1');
    expect(agentAdvisorText({ advisor: { consulted: false, fallbackReason: 'timeout' } })).toBe('Not consulted · fallback timeout');
    expect(agentAdvisorText(undefined)).toBe('Not consulted');
  });

  it('says plainly when the diff could not be read', () => {
    expect(agentDiffText({ artifactId: null, files: null, additions: null, deletions: null })).toBe('The change could not be read when the run paused.');
    expect(agentDiffText({ files: 1, additions: 4, deletions: 0 })).toBe('1 file, +4 −0');
    expect(agentDiffText(undefined)).toBe('The change could not be read when the run paused.');
    // Missing line counts mean the runner cut the diff short; say so instead of implying zero.
    expect(agentDiffText({ files: 2, additions: null, deletions: null })).toBe('2 files (line counts not reported; the diff was cut short)');
  });

  it('links only a well-formed run id to the run detail path the notifications use', () => {
    expect(agentRunHref(WFL)).toBe(`/dashboard/automations/runs/${WFL}`);
    expect(agentRunHref('javascript:alert(1)')).toBeUndefined();
    expect(agentRunHref(null)).toBeUndefined();
  });

  it('explains each typed refusal and leaves the rest to the generic text', () => {
    for (const code of ['approval_stale', 'approval_already_decided', 'approval_expired', 'approval_not_found', 'approval_forbidden', 'feature_disabled']) expect(agentDecisionErrorText(code)).toBeTruthy();
    expect(agentDecisionErrorText('invalid_request')).toBeUndefined();
    expect(agentDecisionErrorText(undefined)).toBeUndefined();
  });

  it('counts only actionable requests, reads off as zero and an unreadable body as unknown', () => {
    const body = (data: unknown) => ({ data });
    expect(pendingAgentApprovalCount(body({ enabled: true, approvals: [agent(), agent({ state: 'APPROVED' }), agent({ expiresAt: PAST })] }), NOW)).toBe(1);
    expect(pendingAgentApprovalCount(body({ enabled: false, approvals: [agent()] }), NOW)).toBe(0);
    expect(pendingAgentApprovalCount(body({ enabled: true }), NOW)).toBeUndefined();
    expect(pendingAgentApprovalCount(undefined, NOW)).toBeUndefined();
  });

  it('treats a body without an approvals list as unreadable, not as empty', () => {
    expect(agentApprovalsFrom({ data: { enabled: true, approvals: [agent(), null, { nope: 1 }] } })).toEqual({ enabled: true, approvals: [agent()] });
    expect(agentApprovalsFrom({ data: { enabled: false, approvals: [] } })).toEqual({ enabled: false, approvals: [] });
    expect(agentApprovalsFrom({ data: { items: [] } })).toBeUndefined();
    expect(agentApprovalsFrom(undefined)).toBeUndefined();
  });
});

describe('approvalsApi', () => {
  it('decides a grant with an empty body on the encoded path', async () => {
    request.mockResolvedValue(undefined);
    await approvalsApi.decideGrant(grant({ id: 'grant/1' }), 'approve');
    await approvalsApi.decideGrant(grant({ id: 'grant-2' }), 'reject');
    expect(request).toHaveBeenNthCalledWith(1, '/privilege-grants/grant%2F1/approve', { method: 'POST', body: {} });
    expect(request).toHaveBeenNthCalledWith(2, '/privilege-grants/grant-2/reject', { method: 'POST', body: {} });
  });

  it('approves a plan by sending its digest, and rejects it with an empty body', async () => {
    request.mockResolvedValue(undefined);
    await approvalsApi.approvePlan(plan());
    await approvalsApi.rejectPlan(plan({ planId: 'plan-2' }));
    expect(request).toHaveBeenNthCalledWith(1, '/package-plans/plan-1/approve', { method: 'POST', body: { planDigest: 'sha256:0123456789abcdef0123456789abcdef' } });
    expect(request).toHaveBeenNthCalledWith(2, '/package-plans/plan-2/reject', { method: 'POST', body: {} });
  });

  it('decides an agent action with exactly { decision, expectedDigest } and refuses a malformed one locally', async () => {
    request.mockResolvedValue(undefined);
    await approvalsApi.decideAgentApproval(agent(), 'approve');
    await approvalsApi.decideAgentApproval(agent(), 'deny');
    expect(request).toHaveBeenNthCalledWith(1, `/agent-approvals/${APV}/decision`, { method: 'POST', body: { decision: 'approve', expectedDigest: 'c'.repeat(64) } });
    expect(request).toHaveBeenNthCalledWith(2, `/agent-approvals/${APV}/decision`, { method: 'POST', body: { decision: 'deny', expectedDigest: 'c'.repeat(64) } });
    await expect(approvalsApi.decideAgentApproval(agent({ descriptorDigest: null }), 'approve')).rejects.toThrow();
    await expect(approvalsApi.decideAgentApproval(agent({ approvalId: '../grants' }), 'approve')).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('names the read paths it invalidates', () => {
    expect(APPROVAL_READS).toEqual(['/approvals', '/privilege-grants', '/package-plans', '/agent-approvals']);
  });
});

describe('unified approval feed', () => {
  const now = Date.parse('2026-12-06T00:00:00Z');
  const feedItem = (fields: Partial<ApprovalFeedItem> = {}): ApprovalFeedItem => ({
    approvalId: `apv_${'a'.repeat(32)}`, kind: 'agent_action', state: 'PENDING', title: 'Agent action', summary: 'test held',
    decidable: true, digest: 'd'.repeat(64), dashboardUrl: '/dashboard/approvals', createdAt: '2026-12-05T23:00:00Z',
    expiresAt: '2026-12-06T01:00:00Z', decidedAt: null, rememberable: true, risk: null, workspaceId: null, ...fields
  });

  it('reads only a well-formed list and drops malformed items', () => {
    expect(approvalFeedFrom({ data: { items: [feedItem(), { approvalId: 1 }, null], nextCursor: 'abc' } })).toEqual({ items: [feedItem()], nextCursor: 'abc' });
    expect(approvalFeedFrom({ data: { items: 'nope' } })).toBeUndefined();
    expect(approvalFeedFrom(undefined)).toBeUndefined();
  });

  it('offers decisions only on a pending, decidable, unexpired item with a digest, and remember only when rememberable', () => {
    expect(approvalItemIsDecidable(feedItem(), now)).toBe(true);
    expect(approvalItemIsRememberable(feedItem(), now)).toBe(true);
    expect(approvalItemIsRememberable(feedItem({ rememberable: false }), now)).toBe(false);
    expect(approvalItemIsRememberable(feedItem({ kind: 'package_plan', approvalId: `pkp_${'b'.repeat(32)}` }), now)).toBe(false);
    expect(approvalItemIsDecidable(feedItem({ state: 'APPROVED' }), now)).toBe(false);
    expect(approvalItemIsDecidable(feedItem({ decidable: false, digest: null }), now)).toBe(false);
    expect(approvalItemIsDecidable(feedItem({ expiresAt: '2026-12-05T00:00:00Z' }), now)).toBe(false);
    expect(approvalItemIsDecidable(feedItem({ approvalId: 'apv_short' }), now)).toBe(false);
    expect(approvalItemStateLabel(feedItem({ expiresAt: '2026-12-05T00:00:00Z' }), now)).toBe('Expired');
    expect(approvalItemStateLabel(feedItem({ state: 'RESOLVED' }), now)).toBe('Resolved');
    expect(approvalItemStateLabel(feedItem({ state: 'WHATEVER' }), now)).toBe('Unknown');
  });

  it('links a link-only item only to a known settings page', () => {
    const activation = feedItem({ kind: 'activation', approvalId: `oar_${'c'.repeat(32)}`, decidable: false, digest: null, dashboardUrl: '/dashboard/models' });
    expect(approvalItemHref(activation)).toBe('/dashboard/models');
    expect(approvalItemHref({ ...activation, dashboardUrl: 'https://evil.example/' })).toBeUndefined();
    expect(approvalItemHref(feedItem())).toBeUndefined();
  });

  it('groups pending items by kind in a fixed order', () => {
    const groups = groupApprovalItems([
      feedItem({ kind: 'reauthorization', approvalId: `rea_${'e'.repeat(32)}` }), feedItem(), feedItem({ kind: 'mystery', approvalId: `apv_${'f'.repeat(32)}` })
    ]);
    expect(groups.map((group) => group.kind)).toEqual(['agent_action', 'reauthorization', 'other']);
  });

  it('sends exactly the reviewed digest, and only the preview values for Approve & Remember', async () => {
    request.mockResolvedValue({ data: {} });
    await approvalFeedApi.decide(feedItem(), 'deny');
    expect(request).toHaveBeenLastCalledWith(`/approvals/apv_${'a'.repeat(32)}/decision`, { method: 'POST', body: { decision: 'deny', digest: 'd'.repeat(64) } });
    const preview = { approvalId: feedItem().approvalId, scope: 'project', projectId: null, changes: [], weakenings: [], weakeningDigest: 'w'.repeat(64), expectedVersion: 3, scopeWarning: '' };
    await approvalFeedApi.decide(feedItem(), 'approve', preview);
    expect(request).toHaveBeenLastCalledWith(`/approvals/apv_${'a'.repeat(32)}/decision`, {
      method: 'POST', body: { decision: 'approve', digest: 'd'.repeat(64), remember: { expectedVersion: 3, weakeningDigest: 'w'.repeat(64) } }
    });
    await expect(approvalFeedApi.decide(feedItem({ digest: null }), 'approve')).rejects.toThrow('cannot be decided');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('reads the remember preview strictly', async () => {
    request.mockResolvedValueOnce({ data: { scope: 'project', projectId: 'prj_1', changes: [{ path: 'rules.test', before: null, after: 'allow' }], weakenings: ['w'], weakeningDigest: 'a'.repeat(64), expectedVersion: 1, scopeWarning: 'Every test action' } });
    await expect(approvalFeedApi.rememberPreview(feedItem())).resolves.toMatchObject({ expectedVersion: 1, weakenings: ['w'] });
    expect(request).toHaveBeenLastCalledWith(`/approvals/apv_${'a'.repeat(32)}/remember-preview`, { method: 'POST', body: {} });
    request.mockResolvedValueOnce({ data: { changes: [] } });
    await expect(approvalFeedApi.rememberPreview(feedItem())).rejects.toThrow('could not be read');
  });

  it('explains every remember refusal', () => {
    for (const code of ['remember_not_allowed', 'conflict', 'confirmation_required', 'approval_stale', 'approval_not_decidable']) {
      expect(approvalFeedErrorText(code), code).toBeDefined();
    }
    expect(approvalFeedErrorText('internal')).toBeUndefined();
  });
});

describe('agent action detail', () => {
  it('reads only an agent action detail and never trusts its counts below what it shows', () => {
    expect(approvalAgentDetailFrom({ data: { item: {} } })).toBeUndefined();
    expect(approvalAgentDetailFrom({ data: { detail: { kind: 'package_plan' } } })).toBeUndefined();
    const detail = approvalAgentDetailFrom({ data: { detail: {
      kind: 'agent_action', actionClass: 'edit', repository: 'acme/widgets', command: ['a', 7, 'b'], commandTokenCount: 1,
      paths: ['src/x.ts'], pathCount: -1, payloadHash: 'not-a-hash', diff: { files: 1, additions: 2, deletions: 'x' }
    } } });
    expect(detail).toEqual({
      actionClass: 'edit', repository: 'acme/widgets', branch: null, command: ['a', 'b'], commandTokenCount: 2, paths: ['src/x.ts'], pathCount: 1,
      payloadHash: null, diff: { files: 1, additions: 2, deletions: null }
    });
    expect(detail?.bundle).toBeUndefined();
    const bundled = approvalAgentDetailFrom({ data: { detail: {
      kind: 'agent_action', actionClass: 'edit', repository: 'acme/widgets', paths: [],
      bundle: { entryCount: 0, entries: [{ path: 'src/a.ts', created: true, additions: 2, deletions: -1 }, { created: false }, 'x'] }
    } } });
    expect(bundled?.bundle).toEqual({ entryCount: 1, entries: [{ path: 'src/a.ts', created: true, additions: 2, deletions: null }] });
    expect(approvalBundleEntryText({ path: 'a', created: false, additions: 1, deletions: 2 })).toBe('modified +1 −2');
    expect(approvalBundleEntryText({ path: 'a', created: true, additions: 3, deletions: null })).toBe('new file +3');
    expect(approvalEditText(null)).toBeUndefined();
    expect(approvalEditText({ files: 1, additions: 1, deletions: 2 })).toBe('1 file, +1 line, −2 lines');
  });
});
