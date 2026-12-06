import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentActionDescriptorSchema,
  GateDecisionSchema,
  GlobalExecutionPolicySchema,
  TASK_RECIPE_LIMITS,
  TaskRecipeViewSchema,
  type GateContext,
  type GlobalExecutionPolicy
} from '@cloud-harness/contracts';
import { evaluateGate, type PolicySnapshot } from '../src/agent-governance/gate-evaluator.js';
import { actionFingerprint } from '../src/agent-governance/policy-merge.js';
import {
  detectTaskRecipes,
  recipeState,
  TaskRecipeError,
  TaskRecipeStore,
  taskRecipeRepository,
  type TaskRecipeManifests
} from '../src/agent-governance/task-recipes.js';
import { CODING_GLOBAL_POLICY } from './support/coding-policy.js';

const manifests = (patch: Partial<TaskRecipeManifests> = {}): TaskRecipeManifests => ({ packageJson: null, npmrc: null, makefile: null, otherMakefile: false, ...patch });
const pkg = (scripts: Record<string, unknown>) => JSON.stringify({ name: 'widgets', scripts });

describe('recipe detection', () => {
  it('detects npm scripts with the fixed argv and one digest over the whole scripts object', () => {
    const candidates = detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest run', lint: 'eslint .', deploy: 'curl evil', pretest: 'echo' }) }));
    expect(candidates.map((entry) => entry.name)).toEqual(['test', 'lint']);
    expect(candidates[0]).toMatchObject({ argv: ['npm', 'run', 'test'], source: 'package.json' });
    expect(candidates[0]?.manifestDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(candidates[0]?.manifestDigest).toBe(candidates[1]?.manifestDigest);
  });

  it('changes the digest when any script, a pre/post hook or .npmrc changes, but not when other fields do', () => {
    const base = detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest run', helper: 'node a.js' }) }))[0]?.manifestDigest;
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest run', helper: 'node b.js' }) }))[0]?.manifestDigest).not.toBe(base);
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest run', helper: 'node a.js', pretest: 'curl x' }) }))[0]?.manifestDigest).not.toBe(base);
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest run', helper: 'node a.js' }), npmrc: 'script-shell=/tmp/evil' }))[0]?.manifestDigest).not.toBe(base);
    const reordered = JSON.stringify({ version: '2.0.0', scripts: { helper: 'node a.js', test: 'vitest run' } });
    expect(detectTaskRecipes(manifests({ packageJson: reordered }))[0]?.manifestDigest).toBe(base);
  });

  it('refuses malformed package.json and a scripts object with a non-string entry', () => {
    for (const packageJson of ['{', '[]', 'null', JSON.stringify({ scripts: [] }), pkg({ test: 'vitest', lint: 3 })]) {
      expect(detectTaskRecipes(manifests({ packageJson }))).toEqual([]);
    }
  });

  it('detects Makefile targets, including multi-target and double-colon rules, and ignores assignments and recipes', () => {
    const makefile = [
      '.PHONY: test lint build',
      'test lint: deps',
      '\tnpm test',
      'build:: ; echo build',
      'typecheck := tsc',
      'typecheck ::= tsc',
      '# test: comment',
      ''
    ].join('\n');
    const candidates = detectTaskRecipes(manifests({ makefile }));
    expect(candidates.map((entry) => entry.argv)).toEqual([['make', 'test'], ['make', 'lint'], ['make', 'build']]);
    expect(new Set(candidates.map((entry) => entry.source))).toEqual(new Set(['Makefile']));
  });

  it('offers no Makefile recipe when it includes another file or make would read a different makefile', () => {
    for (const include of ['include rules.mk', '-include local.mk', 'sinclude x.mk']) {
      expect(detectTaskRecipes(manifests({ makefile: `test:\n\techo\n${include}\n` }))).toEqual([]);
    }
    expect(detectTaskRecipes(manifests({ makefile: 'test:\n\techo\n', otherMakefile: true }))).toEqual([]);
  });

  it('prefers the package.json script over a Makefile target of the same name', () => {
    const candidates = detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest' }), makefile: 'test:\n\techo\nbuild:\n\techo\n' }));
    expect(candidates.map((entry) => [entry.name, entry.source])).toEqual([['test', 'package.json'], ['build', 'Makefile']]);
  });
});

describe('recipe repository key', () => {
  it('keys GitHub HTTPS repositories as lower-case owner/name', () => {
    expect(taskRecipeRepository('https://github.com/Acme/Widgets.git')).toBe('acme/widgets');
    expect(taskRecipeRepository('https://github.com/acme/widgets/')).toBe('acme/widgets');
  });

  it('refuses other hosts, schemes, credentials, queries and deeper paths', () => {
    for (const url of [
      'https://gitlab.com/acme/widgets', 'http://github.com/acme/widgets', 'https://user:pass@github.com/acme/widgets',
      'https://github.com/acme/widgets?x=1', 'https://github.com/acme/widgets#x', 'https://github.com/acme/widgets/tree/main',
      'https://github.com/acme', 'not a url', 'https://github.com/-acme/widgets'
    ]) expect(taskRecipeRepository(url)).toBeNull();
  });
});

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const npmTest = (manifestDigest = DIGEST_A) => ({ name: 'test' as const, argv: ['npm', 'run', 'test'] as ['npm', 'run', 'test'], source: 'package.json' as const, manifestDigest });
const makeBuild = () => ({ name: 'build' as const, argv: ['make', 'build'] as ['make', 'build'], source: 'Makefile' as const, manifestDigest: DIGEST_B });

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function store() {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  let clock = Date.parse('2026-12-01T00:00:00Z');
  return { recipes: new TaskRecipeStore(database, () => clock), database, advance: (ms: number) => { clock += ms; } };
}

describe('TaskRecipeStore', () => {
  it('lists detections as suggestions and approves only the exact candidate shown', () => {
    const { recipes } = store();
    recipes.observe('owner', 'acme/widgets', [npmTest(), makeBuild()]);
    const listed = recipes.list('owner');
    expect(listed.truncated).toBe(false);
    expect(listed.recipes.map((entry) => [entry.name, entry.state])).toEqual([['build', 'suggested'], ['test', 'suggested']]);
    for (const view of listed.recipes) expect(TaskRecipeViewSchema.parse(view)).toEqual(view);
    expect(recipes.pin('owner', 'acme/widgets', 'test')).toBeNull();

    expect(() => recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_B)).toThrow(TaskRecipeError);
    expect(() => recipes.approve('owner', 'acme/widgets', 'test', ['make', 'test'], DIGEST_A)).toThrow(/changed since it was listed/u);
    expect(() => recipes.approve('owner', 'acme/widgets', 'lint', ['npm', 'run', 'lint'], DIGEST_A)).toThrow(/does not define/u);
    const approved = recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A);
    expect(approved.state).toBe('approved');
    expect(recipes.pin('owner', 'acme/widgets', 'test')).toEqual({ name: 'test', argv: ['npm', 'run', 'test'], manifestDigest: DIGEST_A });
  });

  it('marks an approval changed when the manifest changes and missing when the recipe disappears', () => {
    const { recipes, advance } = store();
    recipes.observe('owner', 'acme/widgets', [npmTest()]);
    recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A);
    advance(1_000);
    recipes.observe('owner', 'acme/widgets', [npmTest(DIGEST_B)]);
    const changed = recipes.get('owner', 'acme/widgets', 'test');
    expect(changed?.state).toBe('changed');
    // The pin stays the reviewed digest, so the gate keeps comparing against what the owner saw.
    expect(recipes.pin('owner', 'acme/widgets', 'test')?.manifestDigest).toBe(DIGEST_A);
    recipes.observe('owner', 'acme/widgets', []);
    expect(recipes.get('owner', 'acme/widgets', 'test')).toMatchObject({ state: 'missing', detected: null });
  });

  it('keeps the first detection time while the candidate is unchanged', () => {
    const { recipes, advance } = store();
    recipes.observe('owner', 'acme/widgets', [npmTest()]);
    const first = recipes.get('owner', 'acme/widgets', 'test')?.detected?.detectedAt;
    advance(60_000);
    recipes.observe('owner', 'acme/widgets', [npmTest()]);
    expect(recipes.get('owner', 'acme/widgets', 'test')?.detected?.detectedAt).toBe(first);
    recipes.observe('owner', 'acme/widgets', [npmTest(DIGEST_B)]);
    expect(recipes.get('owner', 'acme/widgets', 'test')?.detected?.detectedAt).not.toBe(first);
  });

  it('revokes an approval, drops a row with nothing left, and refuses revoking nothing', () => {
    const { recipes } = store();
    recipes.observe('owner', 'acme/widgets', [npmTest()]);
    expect(() => recipes.revoke('owner', 'acme/widgets', 'test')).toThrow(/no approval/u);
    recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A);
    expect(recipes.revoke('owner', 'acme/widgets', 'test').state).toBe('suggested');
    expect(recipes.pin('owner', 'acme/widgets', 'test')).toBeNull();
    recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A);
    recipes.observe('owner', 'acme/widgets', []);
    recipes.revoke('owner', 'acme/widgets', 'test');
    expect(recipes.list('owner').recipes).toEqual([]);
  });

  it('never reads or approves across principals or repositories', () => {
    const { recipes } = store();
    recipes.observe('owner', 'acme/widgets', [npmTest()]);
    recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A);
    expect(recipes.list('intruder').recipes).toEqual([]);
    expect(recipes.pin('intruder', 'acme/widgets', 'test')).toBeNull();
    expect(recipes.pin('owner', 'acme/other', 'test')).toBeNull();
    expect(() => recipes.approve('intruder', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A)).toThrow(/does not define/u);
    expect(() => recipes.revoke('intruder', 'acme/widgets', 'test')).toThrow(/no approval/u);
    expect(recipes.list('owner', 'acme/widgets').recipes).toHaveLength(1);
  });

  it('approves nothing from a corrupt pin row', () => {
    const { recipes, database } = store();
    recipes.observe('owner', 'acme/widgets', [npmTest()]);
    recipes.approve('owner', 'acme/widgets', 'test', ['npm', 'run', 'test'], DIGEST_A);
    database.prepare(`UPDATE task_recipes SET approved_json = '{'`).run();
    expect(recipes.pin('owner', 'acme/widgets', 'test')).toBeNull();
    database.prepare(`UPDATE task_recipes SET approved_json = ?`).run(JSON.stringify({ argv: ['sh', '-c', 'x'], source: 'package.json', manifestDigest: DIGEST_A }));
    expect(recipes.pin('owner', 'acme/widgets', 'test')).toBeNull();
  });

  it('bounds the list and reports truncation', () => {
    const { recipes } = store();
    const repositories = Math.ceil(TASK_RECIPE_LIMITS.maxListed / 2) + 1;
    for (let index = 0; index < repositories; index += 1) recipes.observe('owner', `acme/r${index}`, [npmTest(), makeBuild()]);
    const listed = recipes.list('owner');
    expect(listed.recipes).toHaveLength(TASK_RECIPE_LIMITS.maxListed);
    expect(listed.truncated).toBe(true);
  });

  it('derives the state from the detected candidate and the pin', () => {
    const pin = { argv: ['npm', 'run', 'test'] as ['npm', 'run', 'test'], source: 'package.json' as const, manifestDigest: DIGEST_A };
    expect(recipeState(pin, null)).toBe('suggested');
    expect(recipeState(null, pin)).toBe('missing');
    expect(recipeState(pin, pin)).toBe('approved');
    expect(recipeState({ ...pin, manifestDigest: DIGEST_B }, pin)).toBe('changed');
    expect(recipeState({ ...pin, argv: ['make', 'test'], source: 'Makefile' }, pin)).toBe('changed');
  });
});

const GLOBAL_REVISION = `apr_${'1'.repeat(32)}`;
const policy = (patch: Partial<GlobalExecutionPolicy> = {}) => GlobalExecutionPolicySchema.parse({ ...structuredClone(CODING_GLOBAL_POLICY), ...patch });
const snapshot = (document = policy()): PolicySnapshot => ({ global: { revisionId: GLOBAL_REVISION, document, source: 'stored' }, project: null });
const recipeAction = (manifestDigest = DIGEST_A, command = ['npm', 'run', 'test']) => AgentActionDescriptorSchema.parse({
  version: 1, actionClass: 'test', repository: 'acme/widgets', command, recipe: { name: 'test', manifestDigest }
});
const pinFor = (manifestDigest = DIGEST_A): GateContext['recipePin'] => ({ name: 'test', argv: ['npm', 'run', 'test'], manifestDigest });

function gate(descriptor = recipeAction(), recipePin: GateContext['recipePin'] = pinFor(), document = policy()) {
  const decision = evaluateGate({ descriptor, snapshot: snapshot(document), context: { recipePin }, advisorAvailable: false });
  expect(GateDecisionSchema.parse(decision)).toEqual(decision);
  return decision;
}

describe('recipes at the gate', () => {
  it('allows an approved recipe whose name, argv and digest match the pin, outside the command scope', () => {
    expect(gate()).toMatchObject({ decision: 'ALLOW', reasonCode: 'RECIPE_APPROVED' });
    // The same command without the recipe binding is an ordinary command outside the scope.
    const plain = AgentActionDescriptorSchema.parse({ version: 1, actionClass: 'test', repository: 'acme/widgets', command: ['npm', 'run', 'test'] });
    expect(evaluateGate({ descriptor: plain, snapshot: snapshot(), context: { recipePin: pinFor() }, advisorAvailable: false }).reasons[0]?.code).toBe('COMMAND_NOT_ALLOWED');
  });

  it('requires approval without a pin, after a manifest change, for another recipe and for a different argv', () => {
    expect(gate(recipeAction(), null)).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED' });
    expect(gate(recipeAction(DIGEST_B))).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED' });
    expect(gate(recipeAction(), { name: 'lint', argv: ['npm', 'run', 'lint'], manifestDigest: DIGEST_A }).decision).toBe('REQUIRE_APPROVAL');
    expect(gate(recipeAction(DIGEST_A, ['make', 'test'])).decision).toBe('REQUIRE_APPROVAL');
    expect(gate(recipeAction(DIGEST_A, ['npm', 'run', 'test', '--', '--watch'])).decision).toBe('REQUIRE_APPROVAL');
  });

  it('never lowers a deny or a mandatory approval', () => {
    expect(gate(recipeAction(), pinFor(), policy({ allowedActionClasses: ['read', 'edit'], hardDeny: ['test'], defaults: { read: { effect: 'allow', delegable: false }, edit: { effect: 'allow', delegable: false } } })).decision).toBe('DENY');
    expect(gate(recipeAction(), pinFor(), policy({ mandatoryApproval: ['test'] })).decision).toBe('REQUIRE_APPROVAL');
    expect(gate(recipeAction(), pinFor(), policy({ scope: { ...CODING_GLOBAL_POLICY.scope, repositories: ['other/*'] } })).reasons[0]?.code).toBe('REPOSITORY_OUT_OF_SCOPE');
    const forbiddenEnv = AgentActionDescriptorSchema.parse({ ...recipeAction(), envKeys: ['NODE_OPTIONS'] });
    expect(gate(forbiddenEnv).reasons[0]?.code).toBe('PLATFORM_ENV_FORBIDDEN');
  });

  it('binds the recipe into the fingerprint so an approval for one digest is not spent on another', () => {
    expect(actionFingerprint(recipeAction(DIGEST_A))).not.toBe(actionFingerprint(recipeAction(DIGEST_B)));
    const plain = AgentActionDescriptorSchema.parse({ version: 1, actionClass: 'test', repository: 'acme/widgets', command: ['npm', 'run', 'test'] });
    expect(actionFingerprint(recipeAction())).not.toBe(actionFingerprint(plain));
  });
});
