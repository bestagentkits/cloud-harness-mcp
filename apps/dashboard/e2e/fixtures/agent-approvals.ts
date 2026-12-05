/**
 * Realistic `GET /agent-approvals` answers: the `AgentApprovalSummarySchema` projection
 * (`packages/contracts/src/agent-approvals-api.ts`) that the BFF parses strictly before answering.
 */
export const APPROVAL_ID = `apv_${'a'.repeat(32)}`;
export const DECIDED_ID = `apv_${'b'.repeat(32)}`;
export const EXPIRED_ID = `apv_${'c'.repeat(32)}`;
export const WORKFLOW_ID = `wfl_${'d'.repeat(32)}`;
export const DIGEST = 'e'.repeat(64);
export const HOSTILE = '<img src=x onerror=alert(1)>';

const gate = {
  version: 1,
  decision: 'REQUIRE_APPROVAL',
  reasonCode: 'class_requires_approval',
  reasons: [{ code: 'class_requires_approval', source: 'global', detail: `push requires approval ${HOSTILE}` }],
  matchedRules: [],
  actionClass: 'git_push',
  policy: { globalRevisionId: null, globalSource: 'default', projectId: null, projectRevisionId: null, projectSource: 'none' },
  inputFingerprint: 'f'.repeat(64),
  advisor: { required: true, consulted: true, effect: 'escalate', decisionId: 'dec_1', risk: 0.82, confidence: 0.9, fallbackReason: null }
};

export function agentApproval(overrides: Record<string, unknown> = {}) {
  return {
    approvalId: APPROVAL_ID,
    workflowId: WORKFLOW_ID,
    actionId: `cact_${'1'.repeat(32)}`,
    step: 'push',
    state: 'PENDING',
    descriptor: {
      version: 1, actionClass: 'git_push', repository: 'octo/widgets', branch: 'agent/fix-login',
      command: ['git', 'push', 'origin', 'agent/fix login', ''], paths: Array.from({ length: 22 }, (_, index) => `src/file-${index}.ts`),
      platformEffects: []
    },
    descriptorDigest: DIGEST,
    gate,
    generation: 1,
    diff: { artifactId: 'art_diff_1', files: 3, additions: 10, deletions: 2 },
    expiresAt: '2099-01-01T00:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
    consumedAt: null,
    createdAt: '2026-11-30T10:00:00.000Z',
    ...overrides
  };
}

export const AGENT_APPROVALS = {
  data: {
    enabled: true,
    approvals: [
      agentApproval(),
      agentApproval({ approvalId: DECIDED_ID, step: 'commit', state: 'DENIED', decidedAt: '2026-11-30T10:05:00.000Z', decidedBy: 'owner', diff: { artifactId: null, files: null, additions: null, deletions: null } }),
      agentApproval({ approvalId: EXPIRED_ID, step: 'open_pr', expiresAt: '2020-01-01T00:00:00.000Z' })
    ]
  }
};

export const NO_AGENT_APPROVALS = { data: { enabled: true, approvals: [] } };
export const DISABLED_AGENT_APPROVALS = { data: { enabled: false, approvals: [] } };
