import { describe, expect, it } from 'vitest';
import {
  AGENT_ACTION_CLASSES,
  AgentActionDescriptorSchema,
  CAPABILITY_PRESET_CLASSES,
  CAPABILITY_PRESETS,
  DEFAULT_GLOBAL_EXECUTION_POLICY,
  GlobalExecutionPolicySchema,
  narrowerPreset,
  presetGlobalPolicy,
  presetProjectPolicy,
  presetWithin,
  ProjectExecutionPolicySchema,
  type AgentActionClass,
  type AgentActionDescriptorInput,
  type CapabilityPreset,
  type GateContext,
  type GlobalExecutionPolicy,
  type ProjectExecutionPolicy
} from '@cloud-harness/contracts';
import { evaluateGate } from '../src/agent-governance/gate-evaluator.js';
import { policyWeakenings, resolveEffectivePolicy } from '../src/agent-governance/policy-merge.js';
import { isSecretPath, pathSegments } from '../src/agent-governance/sensitive-paths.js';

const globalWith = (preset?: CapabilityPreset): GlobalExecutionPolicy => ({ ...DEFAULT_GLOBAL_EXECUTION_POLICY, ...(preset ? { preset } : {}) });

describe('capability preset order', () => {
  it('is a total order in which a preset covers exactly the presets at or below it', () => {
    for (const [index, preset] of CAPABILITY_PRESETS.entries()) {
      for (const [other, candidate] of CAPABILITY_PRESETS.entries()) {
        expect(presetWithin(candidate, preset)).toBe(other <= index);
        expect(narrowerPreset(candidate, preset)).toBe(other <= index ? candidate : preset);
      }
    }
    expect(narrowerPreset(null, 'ship-pr')).toBe('ship-pr');
    expect(narrowerPreset('research', undefined)).toBe('research');
    expect(narrowerPreset(null, null)).toBeNull();
  });
});

describe('preset merge', () => {
  it('binds the global preset, or a project preset that narrows it', () => {
    expect(resolveEffectivePolicy(globalWith(), null).preset).toBeNull();
    expect(resolveEffectivePolicy(globalWith('ship-pr'), null).preset).toBe('ship-pr');
    expect(resolveEffectivePolicy(globalWith('ship-pr'), { version: 1, preset: 'research' }).preset).toBe('research');
    // A project may bind a preset where the global policy binds none.
    expect(resolveEffectivePolicy(globalWith(), { version: 1, preset: 'safe-coding' }).preset).toBe('safe-coding');
  });

  it('ignores a project preset above the global one and lists it', () => {
    const effective = resolveEffectivePolicy(globalWith('research'), { version: 1, preset: 'full-autonomy' });
    expect(effective.preset).toBe('research');
    expect(effective.ignoredProjectFields).toContain('preset: full-autonomy is wider than the global research');
  });

  it('counts binding, raising and removing a preset as weakenings, and lowering one as none', () => {
    const effective = (preset?: CapabilityPreset) => resolveEffectivePolicy(globalWith(preset), null);
    expect(policyWeakenings(effective(), effective('research'))).toEqual(['preset: binds research, which interactive agents may now spawn under']);
    expect(policyWeakenings(effective('safe-coding'), effective('ship-pr'))).toEqual(['preset: safe-coding becomes ship-pr']);
    expect(policyWeakenings(effective('ship-pr'), effective())).toEqual(['preset: no longer bounds agents by ship-pr']);
    expect(policyWeakenings(effective('ship-pr'), effective('research'))).toEqual([]);
    expect(policyWeakenings(effective('ship-pr'), effective('ship-pr'))).toEqual([]);
  });
});

/** A policy that allows every class outright, so only the preset can refuse an action. */
const OPEN: GlobalExecutionPolicy = GlobalExecutionPolicySchema.parse({
  version: 1, hardDeny: [], mandatoryApproval: [], allowedActionClasses: [...AGENT_ACTION_CLASSES],
  defaults: Object.fromEntries(AGENT_ACTION_CLASSES.map((actionClass) => [actionClass, { effect: 'allow', delegable: true }])),
  scope: { repositories: ['acme/*'], branchPrefixes: ['agent/'], pathScopes: ['*'], commands: ['*'], packages: ['*'], registries: ['*'], networkHosts: ['*'] },
  budget: DEFAULT_GLOBAL_EXECUTION_POLICY.budget,
  approval: DEFAULT_GLOBAL_EXECUTION_POLICY.approval
});
const PROJECT = `prj_${'p'.repeat(32)}`;

const EXTRA: Record<AgentActionClass, Partial<AgentActionDescriptorInput>> = {
  read: {}, edit: { paths: ['src/a.ts'] }, test: { command: ['npm', 'test'] }, vcs_local: { command: ['git', 'commit', '-m', 'x'] },
  publish_branch: { branch: 'agent/x' }, open_pr: { branch: 'agent/x' }, network: { host: 'example.com' },
  package_install: { package: { ecosystem: 'npm', name: 'left-pad', registry: 'registry.npmjs.org' } }, merge: { branch: 'agent/x' }, update_branch: { branch: 'agent/x' }
};
/** A merge needs the project's opt-in; the other classes are decided without a project. */
const OPT_IN: ProjectExecutionPolicy = { version: 1, autoMerge: { method: 'squash', requireApprovingReview: true } };

function gate(options: { global?: CapabilityPreset; project?: ProjectExecutionPolicy; context?: GateContext }, actionClass: AgentActionClass, extra: Partial<AgentActionDescriptorInput> = {}) {
  const document = GlobalExecutionPolicySchema.parse({ ...OPEN, ...(options.global ? { preset: options.global } : {}) });
  const project = options.project ?? (actionClass === 'merge' ? OPT_IN : undefined);
  return evaluateGate({
    descriptor: AgentActionDescriptorSchema.parse({ version: 1, actionClass, repository: 'acme/widgets', ...EXTRA[actionClass], ...extra }),
    snapshot: {
      global: { revisionId: null, document, source: 'stored' },
      project: project ? { projectId: PROJECT, state: 'active', revisionId: null, document: project, source: 'stored' } : null
    },
    ...(options.context ? { context: options.context } : {})
  });
}

describe('auto-merge opt-in', () => {
  it('denies every merge without the project opt-in, however open the rules', () => {
    expect(gate({ project: { version: 1 } }, 'merge')).toMatchObject({ decision: 'DENY', reasonCode: 'AUTO_MERGE_NOT_ENABLED' });
    expect(gate({ global: 'full-autonomy', project: { version: 1 } }, 'merge')).toMatchObject({ decision: 'DENY', reasonCode: 'AUTO_MERGE_NOT_ENABLED' });
    expect(gate({ global: 'full-autonomy', project: OPT_IN }, 'merge').decision).toBe('ALLOW');
  });

  it('keeps a merge inside the full-autonomy preset only, also with the opt-in', () => {
    for (const preset of ['research', 'safe-coding', 'ship-pr'] as const) {
      expect(gate({ global: preset, project: OPT_IN }, 'merge')).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED' });
    }
    // A caller narrowing to ship-pr cannot merge under a full-autonomy policy.
    expect(gate({ global: 'full-autonomy', project: OPT_IN, context: { preset: 'ship-pr' } }, 'merge')).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED' });
  });

  it('accepts the opt-in only from a project, and counts adding it as a weakening', () => {
    expect(GlobalExecutionPolicySchema.safeParse({ ...OPEN, autoMerge: { method: 'merge' } }).success).toBe(false);
    expect(resolveEffectivePolicy(OPEN, null).autoMerge).toBeNull();
    const on = resolveEffectivePolicy(OPEN, OPT_IN);
    expect(on.autoMerge).toEqual({ method: 'squash', requireApprovingReview: true });
    expect(policyWeakenings(resolveEffectivePolicy(OPEN, { version: 1 }), on)).toEqual(['autoMerge: full-autonomy runs may now merge their pull requests (squash)']);
    expect(policyWeakenings(on, resolveEffectivePolicy(OPEN, { version: 1 }))).toEqual([]);
  });

  it('requires an approving review by default, and counts turning that off as a weakening', () => {
    expect(ProjectExecutionPolicySchema.parse({ version: 1, autoMerge: { method: 'merge' } }).autoMerge).toEqual({ method: 'merge', requireApprovingReview: true });
    const unreviewed = resolveEffectivePolicy(OPEN, ProjectExecutionPolicySchema.parse({ version: 1, autoMerge: { method: 'squash', requireApprovingReview: false } }));
    expect(unreviewed.autoMerge).toEqual({ method: 'squash', requireApprovingReview: false });
    const off = 'autoMerge.requireApprovingReview: full-autonomy runs may now merge without an approving review';
    expect(policyWeakenings(resolveEffectivePolicy(OPEN, OPT_IN), unreviewed)).toEqual([off]);
    expect(policyWeakenings(resolveEffectivePolicy(OPEN, { version: 1 }), unreviewed)).toEqual(['autoMerge: full-autonomy runs may now merge their pull requests (squash)', off]);
    expect(policyWeakenings(unreviewed, resolveEffectivePolicy(OPEN, OPT_IN))).toEqual([]);
    expect(policyWeakenings(unreviewed, unreviewed)).toEqual([]);
  });
});

describe('preset ceiling in the gate', () => {
  it('leaves the policy alone when no preset is bound and none was asked for', () => {
    for (const actionClass of AGENT_ACTION_CLASSES) expect(gate({}, actionClass).decision).toBe('ALLOW');
  });

  it('admits exactly the classes of the bound preset and denies the rest, whatever the rules allow', () => {
    for (const preset of CAPABILITY_PRESETS) {
      for (const actionClass of AGENT_ACTION_CLASSES) {
        const decision = gate({ global: preset }, actionClass, actionClass === 'test' ? { command: ['grep', '-r', 'TODO', 'src'] } : {});
        if (CAPABILITY_PRESET_CLASSES[preset].includes(actionClass)) expect(decision.decision, `${preset} ${actionClass}`).toBe('ALLOW');
        else expect(decision).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED', reasons: [expect.objectContaining({ source: 'global' })] });
      }
    }
  });

  it('lets the caller narrow the bound preset and never widen it', () => {
    // Narrower: a research run under a ship-pr policy cannot edit.
    expect(gate({ global: 'ship-pr', context: { preset: 'research' } }, 'edit')).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED', reasons: [expect.objectContaining({ source: 'runtime' })] });
    // Wider: a full-autonomy run under a research policy is still bounded by research.
    expect(gate({ global: 'research', context: { preset: 'full-autonomy' } }, 'edit')).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED', reasons: [expect.objectContaining({ source: 'global' })] });
    expect(gate({ global: 'research', context: { preset: 'full-autonomy' } }, 'publish_branch').decision).toBe('DENY');
    // A run admitted under a preset stays bounded by it even where the policy binds none.
    expect(gate({ context: { preset: 'safe-coding' } }, 'open_pr').reasonCode).toBe('PRESET_CLASS_EXCLUDED');
  });

  it('applies a project preset that narrows the global one', () => {
    const narrowed = gate({ global: 'ship-pr', project: ProjectExecutionPolicySchema.parse({ version: 1, preset: 'research' }) }, 'edit');
    expect(narrowed).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED', reasons: [expect.objectContaining({ source: 'project' })] });
    // A project preset above the global one is ignored, so it cannot unlock publishing.
    expect(gate({ global: 'safe-coding', project: ProjectExecutionPolicySchema.parse({ version: 1, preset: 'full-autonomy' }) }, 'publish_branch').reasonCode).toBe('PRESET_CLASS_EXCLUDED');
  });

  it('runs only read-only commands under research', () => {
    expect(gate({ global: 'research' }, 'test', { command: ['rg', 'needle', 'src'] }).decision).toBe('ALLOW');
    expect(gate({ global: 'research' }, 'test', { command: ['cat', 'README.md'] }).decision).toBe('ALLOW');
    for (const command of [['npm', 'test'], ['node', 'script.mjs'], ['env', 'npm', 'test'], ['sh', '-c', 'cat x | node y'], ['rg', '--pre', 'node', 'x']]) {
      expect(gate({ global: 'research' }, 'test', { command }).reasonCode, command.join(' ')).toBe('PRESET_COMMAND_EXCLUDED');
    }
    expect(gate({ global: 'safe-coding' }, 'test', { command: ['npm', 'test'] }).decision).toBe('ALLOW');
  });

  it('bounds a pinned recipe and an env-carrying command by the preset before any pin or rule', () => {
    const manifestDigest = 'a'.repeat(64);
    const recipe = { command: ['npm', 'run', 'test'], recipe: { name: 'test' as const, manifestDigest } };
    const recipePin = { name: 'test' as const, argv: ['npm', 'run', 'test'], manifestDigest };
    // An approved recipe still runs repository code, which research never admits.
    expect(gate({ global: 'research', context: { recipePin } }, 'test', recipe).reasonCode).toBe('PRESET_COMMAND_EXCLUDED');
    expect(gate({ global: 'safe-coding', context: { recipePin } }, 'test', recipe).reasonCode).toBe('RECIPE_APPROVED');
    // Env keys neither widen nor hide the command: research still judges the program behind an assignment.
    expect(gate({ global: 'research' }, 'test', { command: ['rg', 'needle'], envKeys: ['CI'] }).decision).toBe('ALLOW');
    expect(gate({ global: 'research' }, 'test', { command: ['CI=1', 'npm', 'test'] }).reasonCode).toBe('PRESET_COMMAND_EXCLUDED');
  });

  it('refuses a data-only program told to write a file under research', () => {
    for (const command of [
      ['sort', '-o', 'src/x.ts', 'README.md'], ['sort', '-uo', '.github/workflows/ci.yml', 'README.md'], ['sort', '--output=.env', 'README.md'],
      ['sort', '--outp', 'src/x.ts', 'README.md'], ['uniq', 'README.md', '.github/workflows/ci.yml'], ['uniq', '-c', 'README.md', 'src/x.ts'],
      ['uniq', '-f', '1', 'README.md', 'out.txt'], ['uniq', '--', '-in', 'out'], ['tee', 'src/x.ts'], ['split', 'README.md', 'src/part'],
      ['sort', '-r', '-o', 'x', 'README.md'], ['env', 'sort', '-o', 'x', 'README.md']
    ]) {
      expect(gate({ global: 'research' }, 'test', { command }).reasonCode, command.join(' ')).toBe('PRESET_COMMAND_EXCLUDED');
    }
    // Reading, filtering and printing stay allowed.
    for (const command of [['sort', '-r', 'README.md'], ['sort', '-t', ',', '-k', '2', 'data.csv'], ['uniq', '-c', 'README.md'], ['uniq', '-f', '1', 'README.md'], ['uniq', '-']]) {
      expect(gate({ global: 'research' }, 'test', { command }).decision, command.join(' ')).toBe('ALLOW');
    }
    // Outside research the policy alone decides, as before.
    expect(gate({ global: 'safe-coding' }, 'test', { command: ['sort', '-o', 'src/x.ts', 'README.md'] }).decision).toBe('ALLOW');
  });

  it('never lets a preset change CI definitions or secret files', () => {
    for (const path of ['.github/workflows/ci.yml', './.gitlab-ci.yml', '.env', 'config/.env.production', 'deploy/server.pem', 'home/.ssh/config', 'id_ed25519']) {
      expect(gate({ global: 'full-autonomy' }, 'edit', { paths: [path] }).reasonCode, path).toBe('PRESET_PROTECTED_PATH');
    }
    expect(gate({ global: 'full-autonomy' }, 'edit', { paths: ['.env.example'] }).decision).toBe('ALLOW');
    // The deny holds under every preset, even where the policy itself would allow the change.
    for (const preset of CAPABILITY_PRESETS.filter((value) => CAPABILITY_PRESET_CLASSES[value].includes('edit'))) {
      expect(gate({ global: preset }, 'edit', { paths: ['.github/workflows/ci.yml'] }).reasonCode, preset).toBe('PRESET_PROTECTED_PATH');
    }
  });

  it('treats every ecosystem\'s dependency manifest like package.json under a preset', () => {
    for (const path of ['requirements.txt', 'svc/go.mod', 'crates/core/Cargo.toml', 'pyproject.toml', 'Gemfile.lock', 'pom.xml', '.pypirc', 'package.json']) {
      for (const actionClass of ['edit', 'vcs_local', 'publish_branch', 'open_pr'] as const) {
        expect(gate({ global: 'full-autonomy' }, actionClass, { paths: [path] }), `${actionClass} ${path}`).toMatchObject({ decision: 'DENY', reasonCode: 'PRESET_CLASS_EXCLUDED' });
      }
    }
    expect(gate({ global: 'ship-pr' }, 'edit', { paths: ['src/requirements.ts'] }).decision).toBe('ALLOW');
    // Reading one is still a read, and without a preset the policy alone decides, as before.
    expect(gate({ global: 'safe-coding' }, 'read', { paths: ['go.mod'] }).decision).toBe('ALLOW');
    expect(gate({}, 'edit', { paths: ['requirements.txt'] }).decision).toBe('ALLOW');
    // Reading them is a read, which the preset does not restrict further.
    expect(gate({ global: 'safe-coding' }, 'read', { paths: ['.github/workflows/ci.yml'] }).decision).toBe('ALLOW');
    // Without a preset the policy alone decides, exactly as before.
    expect(gate({}, 'edit', { paths: ['.github/workflows/ci.yml'] }).decision).toBe('ALLOW');
  });

  it('keeps every hard limit of the policy below the preset', () => {
    const denied = GlobalExecutionPolicySchema.parse({ ...OPEN, preset: 'full-autonomy', hardDeny: ['edit'], allowedActionClasses: AGENT_ACTION_CLASSES.filter((value) => value !== 'edit') });
    const decision = evaluateGate({
      descriptor: AgentActionDescriptorSchema.parse({ version: 1, actionClass: 'edit', repository: 'acme/widgets', paths: ['src/a.ts'] }),
      snapshot: { global: { revisionId: null, document: denied, source: 'stored' }, project: null }
    });
    expect(decision.reasonCode).toBe('GLOBAL_HARD_DENY');
  });
});

describe('isSecretPath', () => {
  it('names credential files and leaves templates and code alone', () => {
    const secret = (path: string) => isSecretPath(pathSegments(path));
    for (const path of ['.env', '.env.local', 'app/prod.env', '.netrc', '.git-credentials', 'certs/tls.key', 'a/.aws/credentials', '.config/gcloud/x.json', 'keys/id_rsa',
      'infra/terraform.tfstate', 'infra/terraform.tfstate.backup', 'kubeconfig', 'deploy/kubeconfig.yaml', 'vault/team.kdbx', 'keys/putty.ppk',
      'secrets/db.gpg', 'service-account.json', 'gcp/service_account_key.json', 'serviceaccount-prod.json']) expect(secret(path), path).toBe(true);
    for (const path of ['.env.example', '.env.sample', 'src/environment.ts', 'docs/keys.md', 'src/key.ts', 'src/tfstate.ts', 'kubeconfig.example',
      'docs/service-account.md', 'src/accounts.json']) expect(secret(path), path).toBe(false);
  });
});

describe('preset templates', () => {
  it('activates a preset on the global policy with explicit allow rules and keeps everything else', () => {
    const base = GlobalExecutionPolicySchema.parse({ ...DEFAULT_GLOBAL_EXECUTION_POLICY, hardDeny: ['edit', 'network'], mandatoryApproval: ['vcs_local'] });
    const template = GlobalExecutionPolicySchema.parse(presetGlobalPolicy(base, 'safe-coding'));
    expect(template.preset).toBe('safe-coding');
    expect(template.allowedActionClasses).toEqual(['read', 'edit', 'test', 'vcs_local']);
    expect(template.hardDeny).toEqual(['network']);
    expect(template.mandatoryApproval).toEqual(['vcs_local']);
    for (const actionClass of CAPABILITY_PRESET_CLASSES['safe-coding']) expect(template.defaults[actionClass]?.effect).toBe('allow');
    expect(template.scope).toEqual(base.scope);
    expect(template.budget).toEqual(base.budget);
  });

  it('reports the activation as a weakening the owner must confirm', () => {
    const before = resolveEffectivePolicy(DEFAULT_GLOBAL_EXECUTION_POLICY, null);
    const after = resolveEffectivePolicy(presetGlobalPolicy(DEFAULT_GLOBAL_EXECUTION_POLICY, 'ship-pr'), null);
    const weakenings = policyWeakenings(before, after);
    expect(weakenings).toContain('preset: binds ship-pr, which interactive agents may now spawn under');
    expect(weakenings.length).toBeGreaterThan(1);
  });

  it('activates a project preset by narrowing only, within the global classes', () => {
    const global = presetGlobalPolicy(DEFAULT_GLOBAL_EXECUTION_POLICY, 'safe-coding');
    const project = ProjectExecutionPolicySchema.parse(presetProjectPolicy({ version: 1, hardDeny: ['network'] }, 'research', global));
    expect(project).toEqual({ version: 1, hardDeny: ['network'], allowedActionClasses: ['read', 'test'], preset: 'research' });
    const effective = resolveEffectivePolicy(global, project);
    expect(effective.ignoredProjectFields).toEqual([]);
    expect(policyWeakenings(resolveEffectivePolicy(global, null), effective)).toEqual([]);
  });
});
