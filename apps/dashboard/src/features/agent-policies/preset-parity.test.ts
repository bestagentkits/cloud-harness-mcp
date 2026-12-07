import { describe, expect, it } from 'vitest';
// The runner's own builders, read from source: the Dashboard does not depend on the built contracts package.
import {
  AGENT_ACTION_CLASSES,
  CAPABILITY_PRESET_CLASSES,
  DEFAULT_GLOBAL_EXECUTION_POLICY,
  GlobalExecutionPolicySchema,
  presetGlobalPolicy,
  presetProjectPolicy,
  ProjectExecutionPolicySchema
} from '../../../../../packages/contracts/src/agent-policy-api';
import { CAPABILITY_PRESETS } from '../../../../../packages/contracts/src/capability-presets';
import { applyPreset, documentFromForm, formFromDocument, POLICY_ACTION_CLASSES, POLICY_PRESET_CLASSES, POLICY_PRESETS } from './policy-model';

/** Global policies the owner may already have saved before activating a preset. */
const GLOBALS = [
  DEFAULT_GLOBAL_EXECUTION_POLICY,
  GlobalExecutionPolicySchema.parse({
    version: 1,
    hardDeny: ['network', 'edit', 'merge'],
    mandatoryApproval: ['open_pr'],
    allowedActionClasses: ['read', 'open_pr'],
    defaults: { read: { effect: 'require_approval', delegable: true }, edit: { effect: 'advisor_or_approval', delegable: true }, test: { effect: 'require_approval', delegable: false } },
    scope: { repositories: ['owner/*'], branchPrefixes: ['agent/'], pathScopes: ['src/**'], commands: ['npm test'], packages: [], registries: [], networkHosts: [] },
    budget: { maxCostMicrosPerRun: 5_000_000, maxInputTokensPerRun: 100, maxOutputTokensPerRun: 50, maxRunSeconds: 600, maxConcurrentRuns: 2 },
    approval: { ttlSeconds: 900, approverRoles: ['owner'] },
    advisor: { enabled: true, riskThreshold: 0.4, minConfidence: 0.8, fallback: 'deny' },
    preset: 'research'
  })
];

const PROJECTS = [null, ProjectExecutionPolicySchema.parse({ version: 1, allowedActionClasses: ['read', 'edit', 'merge'], hardDeny: ['network'] })];

describe('Dashboard preset activation matches the contracts builders', () => {
  it('names the same presets, classes and preset ceilings', () => {
    expect([...POLICY_PRESETS]).toEqual([...CAPABILITY_PRESETS]);
    expect([...POLICY_ACTION_CLASSES]).toEqual([...AGENT_ACTION_CLASSES]);
    for (const preset of POLICY_PRESETS) expect([...POLICY_PRESET_CLASSES[preset]]).toEqual([...CAPABILITY_PRESET_CLASSES[preset]]);
  });

  it.each(GLOBALS.flatMap((global) => POLICY_PRESETS.map((preset) => [preset, global] as const)))('builds the same Global policy for %s', (preset, global) => {
    const form = applyPreset('global', formFromDocument('global', global), preset, null);
    const dashboard = GlobalExecutionPolicySchema.parse(documentFromForm('global', form));
    expect(dashboard).toEqual(GlobalExecutionPolicySchema.parse(presetGlobalPolicy(global, preset)));
  });

  it.each(PROJECTS.flatMap((project) => GLOBALS.flatMap((global) => POLICY_PRESETS.map((preset) => [preset, project, global] as const))))(
    'builds the same Project policy for %s', (preset, project, global) => {
      const form = applyPreset('project', formFromDocument('project', project), preset, global);
      const dashboard = ProjectExecutionPolicySchema.parse(documentFromForm('project', form));
      expect(dashboard).toEqual(ProjectExecutionPolicySchema.parse(presetProjectPolicy(project, preset, global)));
    }
  );
});
