import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { rec } from '@/lib/format';
import {
  applyPreset, autoMergeSummary, POLICY_PRESET_CLASSES, presetSummary, readEffective,
  actionFromSimulation, advisorSummary, confirmation, decisionAdvisorSummary, documentFromForm, EMPTY_SIMULATION, expectedVersion,
  formFromDocument, linesToList, PLATFORM_EXEC_ENV_KEYS, readHistory, readOverview, readPolicyView, readValidation, savedDocument, unconfirmable
} from './policy-model';

const GLOBAL = {
  version: 1,
  hardDeny: ['network'],
  mandatoryApproval: ['open_pr'],
  allowedActionClasses: ['read', 'edit', 'test', 'open_pr'],
  defaults: { read: { effect: 'allow', delegable: false }, edit: { effect: 'advisor_or_approval', delegable: true } },
  scope: { repositories: ['owner/*'], branchPrefixes: ['agent/'], pathScopes: ['*'], commands: ['npm test'], packages: [], registries: [], networkHosts: [], envKeys: ['CI', 'VITEST_*'] },
  budget: { maxCostMicrosPerRun: 5000000, maxInputTokensPerRun: 100, maxOutputTokensPerRun: 50, maxRunSeconds: 600, maxConcurrentRuns: 2 },
  approval: { ttlSeconds: 900, approverRoles: ['owner'] },
  advisor: { enabled: true, riskThreshold: 0.4, minConfidence: 0.8, fallback: 'deny' }
};

describe('policy form', () => {
  it('round-trips a global policy through the form', () => {
    expect(documentFromForm('global', formFromDocument('global', GLOBAL))).toEqual(GLOBAL);
  });

  it('pins the platform environment list to the contracts package', () => {
    // Read as source: the contracts package cannot load here without being built.
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../../../packages/contracts/src/exec-env.ts'), 'utf8');
    const list = /DEFAULT_EXEC_ENV_KEYS: readonly string\[\] = Object\.freeze\(\[([^\]]*)\]\)/u.exec(source)?.[1] ?? '';
    expect([...list.matchAll(/'([^']*)'/gu)].map((match) => match[1])).toEqual([...PLATFORM_EXEC_ENV_KEYS]);
  });

  it('shows the platform environment list for a global policy that never set envKeys, and saves it unchanged by leaving envKeys out', () => {
    const scope: Record<string, unknown> = { ...GLOBAL.scope };
    delete scope.envKeys;
    const form = formFromDocument('global', { ...GLOBAL, scope });
    expect(linesToList(form.scope.envKeys)).toEqual([...PLATFORM_EXEC_ENV_KEYS]);
    expect(rec(documentFromForm('global', form).scope).envKeys).toBeUndefined();
    form.scope.envKeys = 'CI';
    expect(rec(documentFromForm('global', form).scope).envKeys).toEqual(['CI']);
  });

  it('keeps an emptied global envKeys list as none and leaves an untouched project envKeys inherited', () => {
    const form = formFromDocument('global', GLOBAL);
    form.scope.envKeys = '';
    expect(rec(documentFromForm('global', form).scope).envKeys).toEqual([]);
    const project = formFromDocument('project', { version: 1 });
    expect(project.scope.envKeys).toBe('');
    expect(rec(documentFromForm('project', project).scope).envKeys).toBeUndefined();
    project.scopeOverride.envKeys = true;
    project.scope.envKeys = 'CI';
    expect(rec(documentFromForm('project', project).scope).envKeys).toEqual(['CI']);
  });

  it('keeps a delegation on a class without a default as an explicit Require approval default', () => {
    const form = formFromDocument('global', { ...GLOBAL, defaults: {} });
    form.delegable.test = true;
    expect(documentFromForm('global', form).defaults).toEqual({ test: { effect: 'require_approval', delegable: true } });
  });

  it('leaves the advisor out of a global policy that never turned it on', () => {
    const withoutAdvisor: Record<string, unknown> = { ...GLOBAL };
    delete withoutAdvisor.advisor;
    const document = documentFromForm('global', formFromDocument('global', withoutAdvisor));
    expect(document).not.toHaveProperty('advisor');
  });

  it('sends a malformed number as typed so the runner names the field', () => {
    const form = formFromDocument('global', GLOBAL);
    form.budget.maxRunSeconds = '10m';
    form.riskThreshold = '2';
    const document = documentFromForm('global', form);
    expect((document.budget as Record<string, unknown>).maxRunSeconds).toBe('10m');
    expect((document.advisor as Record<string, unknown>).riskThreshold).toBe('2');
  });

  it('builds a project document from only what the owner narrowed', () => {
    const empty = formFromDocument('project', null);
    expect(documentFromForm('project', empty)).toEqual({ version: 1 });

    const form = formFromDocument('project', null);
    form.hardDeny = ['publish_branch'];
    form.effects.edit = 'require_approval';
    form.scopeOverride.commands = true;
    form.scope.commands = 'npm test\n npm test \n\nnpm run lint';
    form.budget.maxRunSeconds = '120';
    form.advisorEnabled = 'off';
    form.minConfidence = '0.9';
    form.advisorFallback = 'deny';
    expect(documentFromForm('project', form)).toEqual({
      version: 1,
      hardDeny: ['publish_branch'],
      rules: { edit: 'require_approval' },
      scope: { commands: ['npm test', 'npm run lint'] },
      budget: { maxRunSeconds: 120 },
      advisor: { enabled: false, minConfidence: 0.9, fallback: 'deny' }
    });
  });

  it('round-trips a project override, including an empty class restriction', () => {
    const project = { version: 1, allowedActionClasses: [], rules: { test: 'allow' }, scope: { networkHosts: [] }, advisor: { riskThreshold: 0.2 } };
    expect(documentFromForm('project', formFromDocument('project', project))).toEqual(project);
  });

  it('splits textarea lines into a trimmed, de-duplicated list', () => {
    expect(linesToList(' a \r\nb\n\na\n')).toEqual(['a', 'b']);
  });
});

describe('simulation', () => {
  it('builds an action descriptor without empty fields or free text', () => {
    expect(actionFromSimulation(EMPTY_SIMULATION)).toEqual({ version: 1, actionClass: 'edit', repository: '' });
    expect(actionFromSimulation({
      ...EMPTY_SIMULATION, actionClass: 'package_install', repository: ' owner/name ', command: 'npm  install left-pad', paths: 'a\nb',
      packageEcosystem: 'npm', packageName: 'left-pad', host: 'registry.npmjs.org', platformEffects: ['docker_access', 'not_an_effect']
    })).toEqual({
      version: 1, actionClass: 'package_install', repository: 'owner/name', paths: ['a', 'b'], command: ['npm', 'install', 'left-pad'],
      package: { ecosystem: 'npm', name: 'left-pad', registry: '' }, host: 'registry.npmjs.org', platformEffects: ['docker_access']
    });
  });
});

describe('runner answers', () => {
  it('reads a policy view and the version every write is fenced on', () => {
    const view = readPolicyView({ head: { revisionId: 'rev_1', version: 3, document: GLOBAL }, global: { document: GLOBAL, source: 'stored' }, effective: { hardDeny: ['network'] } });
    expect(view.head?.version).toBe(3);
    expect(expectedVersion(view)).toBe(3);
    expect(view.effective?.hardDeny).toEqual(['network']);
    const unsaved = readPolicyView({ head: null, projectState: 'active', global: { document: GLOBAL } });
    expect(expectedVersion(unsaved)).toBe(0);
    expect(savedDocument('project', unsaved)).toEqual({ version: 1 });
    expect(savedDocument('global', unsaved)).toEqual(GLOBAL);
  });

  it('binds a weakening confirmation to the digest the owner reviewed', () => {
    expect(confirmation(null)).toEqual({ confirmWeakening: false });
    expect(confirmation('a'.repeat(64))).toEqual({ confirmWeakening: true, weakeningDigest: 'a'.repeat(64) });
    const weaker = readValidation({ valid: true, weakenings: ['hardDeny: network removed'], weakeningDigest: '' });
    expect(weaker.weakeningDigest).toBeNull();
    expect(unconfirmable(weaker)).toBe(true);
    expect(unconfirmable(readValidation({ valid: true, weakenings: ['x'], weakeningDigest: 'd' }))).toBe(false);
  });

  it('reads history pages and the project overview', () => {
    expect(readHistory({ revisions: [{ revisionId: 'rev_2', version: 2, createdAt: 't', note: '', rollbackOf: 'rev_1' }], headRevisionId: 'rev_2', nextBeforeVersion: 2 }))
      .toEqual({ revisions: [{ revisionId: 'rev_2', version: 2, createdAt: 't', note: null, rollbackOf: 'rev_1' }], headRevisionId: 'rev_2', nextBeforeVersion: 2 });
    expect(readOverview({ projects: [{ projectId: 'prj_a', head: { version: 4 } }, { projectId: 'prj_b', head: null, orphaned: true }], projectsTruncated: true }))
      .toEqual({ projects: [{ projectId: 'prj_a', version: 4, orphaned: false }, { projectId: 'prj_b', version: null, orphaned: true }], projectsTruncated: true });
  });

  it('describes the advisor without claiming it granted anything', () => {
    expect(advisorSummary(undefined)).toBe('Off');
    expect(advisorSummary({ enabled: true, riskThreshold: 0.4, minConfidence: 0.8, fallback: 'deny' })).toBe('On: escalates at risk 0.4 or above, needs confidence 0.8, otherwise Deny');
    expect(decisionAdvisorSummary(null)).toBe('Not required');
    expect(decisionAdvisorSummary({ consulted: true, effect: 'escalate', risk: 0.9 })).toBe('Jev consulted: escalated to a human (risk 0.9)');
    expect(decisionAdvisorSummary({ consulted: false, fallbackReason: 'unconfigured', fallback: 'require_approval' })).toBe('Jev not consulted (no TypeSafe key), falls back to Require approval');
  });
});

describe('capability presets', () => {
  it('round-trips a bound preset on both scopes and leaves it out when none is bound', () => {
    expect(documentFromForm('global', formFromDocument('global', { ...GLOBAL, preset: 'ship-pr' }))).toEqual({ ...GLOBAL, preset: 'ship-pr' });
    expect(documentFromForm('project', formFromDocument('project', { version: 1, preset: 'research' }))).toEqual({ version: 1, preset: 'research' });
    expect(documentFromForm('global', formFromDocument('global', GLOBAL))).not.toHaveProperty('preset');
    // A value the runner does not know is dropped rather than sent on.
    expect(formFromDocument('global', { ...GLOBAL, preset: 'root' }).preset).toBe('');
  });

  it('pins the classes each preset admits, matching the runner contract', () => {
    expect(POLICY_PRESET_CLASSES).toEqual({
      research: ['read', 'test'],
      'safe-coding': ['read', 'edit', 'test', 'vcs_local'],
      'ship-pr': ['read', 'edit', 'test', 'vcs_local', 'publish_branch', 'open_pr', 'update_branch'],
      'full-autonomy': ['read', 'edit', 'test', 'vcs_local', 'publish_branch', 'open_pr', 'merge', 'update_branch']
    });
  });

  it('activates a global preset with explicit allow rules and keeps the rest of the policy', () => {
    const form = applyPreset('global', formFromDocument('global', GLOBAL), 'safe-coding', null);
    const document = documentFromForm('global', form);
    expect(document.preset).toBe('safe-coding');
    expect(document.allowedActionClasses).toEqual(['read', 'edit', 'test', 'vcs_local', 'open_pr']);
    expect(document.hardDeny).toEqual(['network']);
    expect(document.mandatoryApproval).toEqual(['open_pr']);
    expect(document.defaults).toMatchObject({ read: { effect: 'allow' }, edit: { effect: 'allow', delegable: true }, test: { effect: 'allow' }, vcs_local: { effect: 'allow' } });
    expect(document.scope).toEqual(GLOBAL.scope);
    expect(document.budget).toEqual(GLOBAL.budget);
  });

  it('activates a project preset by narrowing to the classes the global policy also allows', () => {
    const form = applyPreset('project', formFromDocument('project', { version: 1 }), 'ship-pr', GLOBAL);
    expect(documentFromForm('project', form)).toEqual({ version: 1, allowedActionClasses: ['read', 'edit', 'test', 'open_pr'], preset: 'ship-pr' });
    const kept = applyPreset('project', formFromDocument('project', { version: 1, allowedActionClasses: ['read', 'edit'] }), 'research', GLOBAL);
    expect(documentFromForm('project', kept).allowedActionClasses).toEqual(['read']);
  });

  it('reads the effective preset and names it', () => {
    expect(readEffective({ preset: 'research' })?.preset).toBe('research');
    expect(readEffective({ preset: 'anything' })?.preset).toBeNull();
    expect(presetSummary('research')).toMatch(/^Research: /u);
    expect(presetSummary(null)).toMatch(/^None/u);
  });
});

describe('project auto-merge opt-in', () => {
  it('round-trips the opt-in on a project and never writes one on the global policy', () => {
    expect(documentFromForm('project', formFromDocument('project', { version: 1, autoMerge: { method: 'squash' } }))).toEqual({ version: 1, autoMerge: { method: 'squash' } });
    expect(documentFromForm('project', formFromDocument('project', { version: 1 }))).not.toHaveProperty('autoMerge');
    // Only a project can opt in: a global document carrying one is not echoed back.
    expect(formFromDocument('global', { ...GLOBAL, autoMerge: { method: 'merge' } }).autoMerge).toBe('');
    expect(documentFromForm('global', formFromDocument('global', { ...GLOBAL, autoMerge: { method: 'merge' } }))).not.toHaveProperty('autoMerge');
    // An unknown method is dropped rather than sent on.
    expect(formFromDocument('project', { version: 1, autoMerge: { method: 'force' } }).autoMerge).toBe('');
  });

  it('requires an approving review unless the owner turns it off, and writes only the off setting', () => {
    expect(formFromDocument('project', { version: 1, autoMerge: { method: 'squash' } }).autoMergeRequireReview).toBe(true);
    expect(formFromDocument('project', { version: 1 }).autoMergeRequireReview).toBe(true);
    const off = { version: 1, autoMerge: { method: 'merge', requireApprovingReview: false } };
    expect(formFromDocument('project', off).autoMergeRequireReview).toBe(false);
    expect(documentFromForm('project', formFromDocument('project', off))).toEqual(off);
    expect(documentFromForm('project', formFromDocument('project', { version: 1, autoMerge: { method: 'merge', requireApprovingReview: true } })))
      .toEqual({ version: 1, autoMerge: { method: 'merge' } });
    // Without the opt-in the review setting writes nothing.
    expect(documentFromForm('project', { ...formFromDocument('project', { version: 1 }), autoMergeRequireReview: false })).not.toHaveProperty('autoMerge');
  });

  it('reads the effective opt-in and describes it without claiming a merge is guaranteed', () => {
    expect(readEffective({ autoMerge: { method: 'rebase' } })?.autoMerge).toEqual({ method: 'rebase', requireApprovingReview: true });
    expect(readEffective({ autoMerge: { method: 'rebase', requireApprovingReview: false } })?.autoMerge).toEqual({ method: 'rebase', requireApprovingReview: false });
    expect(readEffective({ autoMerge: { method: 'yolo' } })?.autoMerge).toBeNull();
    expect(readEffective({})?.autoMerge).toBeNull();
    expect(autoMergeSummary(null)).toMatch(/^Off/u);
    expect(autoMergeSummary({ method: 'squash', requireApprovingReview: true })).toMatch(/^On \(Squash\): .*only after someone else approves its head commit, every required check is green/u);
    expect(autoMergeSummary({ method: 'squash', requireApprovingReview: false })).toMatch(/^On \(Squash\), without review: .*with no human approval$/u);
  });
});
