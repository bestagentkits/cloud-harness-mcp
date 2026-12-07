import { OTHER_PROJECT_ID, PROJECT_ID } from './projects';

/** Runner-shaped agent policy answers (`packages/contracts/src/agent-policy-api.ts`), wrapped in the BFF envelope. */

export const GLOBAL_DOCUMENT = {
  version: 1,
  hardDeny: ['network'],
  mandatoryApproval: ['open_pr'],
  allowedActionClasses: ['read', 'edit', 'test', 'vcs_local', 'open_pr'],
  defaults: { read: { effect: 'allow', delegable: false }, edit: { effect: 'advisor_or_approval', delegable: true }, test: { effect: 'allow', delegable: true } },
  scope: { repositories: ['acme/*'], branchPrefixes: ['agent/'], pathScopes: ['*'], commands: ['npm test'], packages: [], registries: [], networkHosts: [] },
  budget: { maxCostMicrosPerRun: 5000000, maxInputTokensPerRun: 200000, maxOutputTokensPerRun: 50000, maxRunSeconds: 1800, maxConcurrentRuns: 2 },
  approval: { ttlSeconds: 900, approverRoles: ['owner'] },
  advisor: { enabled: true, riskThreshold: 0.5, minConfidence: 0.7, fallback: 'require_approval' }
};

export const PROJECT_DOCUMENT = { version: 1, hardDeny: ['vcs_local'], rules: { test: 'require_approval' } };

const effects = [
  { actionClass: 'read', effect: 'allow', source: 'global', delegable: false, mandatoryApproval: false },
  { actionClass: 'edit', effect: 'advisor_or_approval', source: 'global', delegable: true, mandatoryApproval: false },
  { actionClass: 'test', effect: 'allow', source: 'global', delegable: true, mandatoryApproval: false },
  { actionClass: 'network', effect: 'deny', source: 'hard_deny', delegable: false, mandatoryApproval: false },
  { actionClass: 'open_pr', effect: 'require_approval', source: 'mandatory_approval', delegable: false, mandatoryApproval: true }
];

export const EFFECTIVE = {
  hardDeny: ['network'], mandatoryApproval: ['open_pr'], allowedActionClasses: ['read', 'edit', 'test', 'vcs_local', 'open_pr'], effects,
  scope: GLOBAL_DOCUMENT.scope, budget: GLOBAL_DOCUMENT.budget, approval: GLOBAL_DOCUMENT.approval, advisor: GLOBAL_DOCUMENT.advisor,
  ignoredProjectFields: [], preset: null
};

export const globalView = {
  data: {
    head: { revisionId: 'apr_33333333333333333333333333333333', version: 3, document: GLOBAL_DOCUMENT, createdAt: '2026-11-20T10:00:00.000Z', note: 'Tighten network' },
    global: { document: GLOBAL_DOCUMENT, source: 'stored' },
    effective: EFFECTIVE
  }
};

export const projectView = {
  data: {
    head: { revisionId: 'apr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', version: 2, document: PROJECT_DOCUMENT, createdAt: '2026-11-21T10:00:00.000Z', note: null },
    projectState: 'active',
    global: { document: GLOBAL_DOCUMENT, source: 'stored' },
    effective: { ...EFFECTIVE, hardDeny: ['network', 'vcs_local'] }
  }
};

export const globalHistory = {
  data: {
    revisions: [
      { revisionId: 'apr_33333333333333333333333333333333', version: 3, createdAt: '2026-11-20T10:00:00.000Z', note: 'Tighten network', rollbackOf: null },
      { revisionId: 'apr_22222222222222222222222222222222', version: 2, createdAt: '2026-11-10T10:00:00.000Z', note: 'Allow tests', rollbackOf: null }
    ],
    headRevisionId: 'apr_33333333333333333333333333333333',
    nextBeforeVersion: 2
  }
};

export const olderHistory = {
  data: { revisions: [{ revisionId: 'apr_11111111111111111111111111111111', version: 1, createdAt: '2026-11-01T10:00:00.000Z', note: 'First policy', rollbackOf: null }], headRevisionId: 'apr_33333333333333333333333333333333', nextBeforeVersion: null }
};

export const projectHistory = {
  data: { revisions: [{ revisionId: 'apr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', version: 2, createdAt: '2026-11-21T10:00:00.000Z', note: null, rollbackOf: null }], headRevisionId: 'apr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', nextBeforeVersion: null }
};

export const overview = {
  data: {
    projects: [
      { projectId: PROJECT_ID, head: { version: 2 }, orphaned: false },
      { projectId: OTHER_PROJECT_ID, head: { version: 1 }, orphaned: true }
    ],
    projectsTruncated: false
  }
};

export const validation = (patch: Record<string, unknown> = {}) => ({
  data: { valid: true, errors: [], widenings: [], weakenings: [], changes: [{ path: 'budget.maxRunSeconds', before: '1800', after: '900' }], effective: EFFECTIVE, weakeningDigest: '', ...patch }
});

export const decision = {
  data: {
    decision: {
      decision: 'REQUIRE_APPROVAL', reasonCode: 'MANDATORY_APPROVAL',
      reasons: [{ code: 'MANDATORY_APPROVAL', source: 'global', detail: 'open_pr always needs a human' }],
      matchedRules: ['mandatoryApproval.open_pr'],
      policy: { globalSource: 'draft', globalRevisionId: null, projectSource: 'none', projectRevisionId: null },
      advisor: null, approval: { ttlSeconds: 900 }, inputFingerprint: 'f'.repeat(64)
    }
  }
};
