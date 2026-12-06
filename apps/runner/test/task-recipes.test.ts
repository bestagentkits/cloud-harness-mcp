import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentActionDescriptorSchema,
  GateDecisionSchema,
  GlobalExecutionPolicySchema,
  ProjectExecutionPolicySchema,
  TASK_RECIPE_LIMITS,
  TaskRecipeViewSchema,
  type GateContext,
  type GlobalExecutionPolicy
} from '@cloud-harness/contracts';
import { evaluateGate, type PolicySnapshot } from '../src/agent-governance/gate-evaluator.js';
import { actionFingerprint } from '../src/agent-governance/policy-merge.js';
import {
  detectTaskRecipes,
  gitBlobId,
  npmrcChangesExecution,
  parseCommittedManifests,
  recipeState,
  UNREADABLE_MANIFEST,
  uncommittedManifests,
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
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest run', helper: 'node a.js' }), npmrc: 'fund=false' }))[0]?.manifestDigest).not.toBe(base);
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

describe('recipe review material and committed manifests', () => {
  it.each([
    'script-shell=/tmp/evil.sh', 'SCRIPT_SHELL = /bin/x', 'node-options=--require ./x.js', 'shell=/bin/x', 'init-module=x.js',
    'globalconfig=./other', 'userconfig=./other', 'prefix=./p', 'workspace=packages/other', 'workspaces=true', 'workspaces',
    'ignore-scripts=false', 'ignore-scripts="false"', '; comment\nfund=false\nnode_options=--import=./x.mjs',
    'Script-Shell=./x', '  script_shell   =   ./x', 'script-shell\t=\t./x', 'fund=false\rscript-shell=./x',
    'ignore-scripts=${KEEP}', 'ignore-scripts=0'
  ])('offers no npm recipe while .npmrc sets a key that changes what scripts run: %j', (npmrc) => {
    expect(npmrcChangesExecution(npmrc)).toBe(true);
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest' }), npmrc }))).toEqual([]);
    // A Makefile recipe does not depend on .npmrc.
    expect(detectTaskRecipes(manifests({ npmrc, makefile: 'test:\n\techo\n' })).map((entry) => entry.source)).toEqual(['Makefile']);
  });

  it.each([
    // The ini parser unquotes keys, so a quoted key names the same setting.
    '"script-shell"=./evil.sh', "'script-shell'=./evil.sh", '"Script_Shell" = ./evil.sh', '" node-options "=--require ./x.js',
    // npm substitutes environment references in keys; an unset `${X?}` becomes empty and `${CI}` takes the
    // value the recipe's environment gives it, so neither can be resolved here.
    'script-shell${NOPE?}=./evil.sh', '${CI}=./evil.sh', 'fund=false\n${npm_config_x}=1', '"${CI}"=./evil.sh',
    // Keys outside plain config names and sections npm merges are refused rather than guessed at.
    'script shell=./evil.sh', 'script\\-shell=./evil.sh', 'script-shell;x=./evil.sh', '"script-shell=./evil.sh',
    '[section]\nloglevel=warn', '  [x]\nfund=false', '[]', '\u00e9=1'
  ])('offers no npm recipe while an .npmrc key could name a denied setting in a form it cannot resolve: %j', (npmrc) => {
    expect(npmrcChangesExecution(npmrc)).toBe(true);
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest' }), npmrc }))).toEqual([]);
  });

  it('keeps npm recipes for an .npmrc that only tunes output, the registry or install behaviour', () => {
    for (const npmrc of [
      '', 'fund=false\naudit=false', '# script-shell=/x\n; node-options=x', 'ignore-scripts=true', 'engine-strict=true',
      '"fund"=false', "'audit' = false", 'ignore-scripts', 'IGNORE_SCRIPTS="true"', 'save-exact[]=true',
      // An environment reference in a value does not change which key is set.
      '//registry.npmjs.org/:_authToken=${NPM_TOKEN}', '@scope:registry=https://npm.example.test/', 'registry=${REGISTRY}'
    ]) {
      expect(npmrcChangesExecution(npmrc), npmrc).toBe(false);
      expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest' }), npmrc })).map((entry) => entry.name)).toEqual(['test']);
    }
  });

  it('offers no npm recipe while .npmrc exists but cannot be read, and no recipe from an unreadable manifest', () => {
    expect(detectTaskRecipes(manifests({ packageJson: pkg({ test: 'vitest' }), npmrc: UNREADABLE_MANIFEST }))).toEqual([]);
    expect(detectTaskRecipes(manifests({ packageJson: UNREADABLE_MANIFEST }))).toEqual([]);
    expect(detectTaskRecipes(manifests({ makefile: UNREADABLE_MANIFEST }))).toEqual([]);
    // A Makefile recipe does not depend on .npmrc.
    expect(detectTaskRecipes(manifests({ npmrc: UNREADABLE_MANIFEST, makefile: 'test:\n\techo\n' })).map((entry) => entry.source)).toEqual(['Makefile']);
  });

  it('shows the named script with its pre and post hooks, whether .npmrc is pinned, and the commit', () => {
    const commit = 'c'.repeat(40);
    const [test] = detectTaskRecipes(manifests({ packageJson: pkg({ pretest: 'node setup.js', test: 'vitest run', posttest: 'node report.js', helper: 'x' }), npmrc: '', commit }));
    expect(test).toMatchObject({
      commit,
      review: { scripts: [{ name: 'pretest', command: 'node setup.js' }, { name: 'test', command: 'vitest run' }, { name: 'posttest', command: 'node report.js' }], npmrc: true, truncated: false }
    });
    const [long] = detectTaskRecipes(manifests({ packageJson: pkg({ test: 'x'.repeat(5_000) }) }));
    expect(long?.review).toMatchObject({ npmrc: false, truncated: true });
    expect(long?.review?.scripts?.[0]?.command).toHaveLength(4_096);
  });

  it('shows every Makefile rule that defines the target, with its recipe lines', () => {
    const [test] = detectTaskRecipes(manifests({ makefile: '.PHONY: test\ntest: deps\n\tnpm ci\n\tnpm test\nother:\n\techo\ntest::\n\techo again\n' }));
    expect(test?.review).toEqual({ makeRule: 'test: deps\n\tnpm ci\n\tnpm test\ntest::\n\techo again', truncated: false });
  });

  it('computes Git blob IDs and parses committed tree entries', () => {
    expect(gitBlobId(Buffer.from('hello\n'), 40)).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(gitBlobId(Buffer.from('hello\n'), 64)).toMatch(/^[a-f0-9]{64}$/u);
    const oid = gitBlobId(Buffer.from('{}'), 40);
    expect(parseCommittedManifests(`100644 blob ${oid}\tpackage.json\x00120000 blob ${'1'.repeat(40)}\t.npmrc\x00garbage\x00`)).toEqual(new Map([
      ['package.json', { mode: '100644', oid }], ['.npmrc', { mode: '120000', oid: '1'.repeat(40) }]
    ]));
  });

  it('reports added, deleted, changed and link-committed manifests as uncommitted, whatever the index says', () => {
    const content = Buffer.from('{"scripts":{"test":"vitest"}}');
    const committed = new Map([['package.json', { mode: '100644', oid: gitBlobId(content, 40) }]]);
    expect(uncommittedManifests(new Map([['package.json', content], ['.npmrc', null]]), committed)).toEqual([]);
    expect(uncommittedManifests(new Map([['package.json', Buffer.from('{}')]]), committed)).toEqual(['package.json']);
    expect(uncommittedManifests(new Map([['package.json', null]]), committed)).toEqual(['package.json']);
    expect(uncommittedManifests(new Map([['.npmrc', Buffer.from('x')]]), committed)).toEqual(['.npmrc']);
    expect(uncommittedManifests(new Map([['package.json', content]]), new Map([['package.json', { mode: '120000', oid: gitBlobId(content, 40) }]]))).toEqual(['package.json']);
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

  it('still applies a class rule that asks for approval or the advisor, so a pin skips only the command list', () => {
    const withProject = (rule: 'allow' | 'require_approval' | 'advisor_or_approval', advisorAvailable = false, document = policy()) => {
      const decision = evaluateGate({
        descriptor: recipeAction(),
        snapshot: {
          ...snapshot(document),
          project: {
            projectId: 'prj_recipes_gate_00000000', state: 'active', revisionId: `apr_${'2'.repeat(32)}`, source: 'stored',
            document: ProjectExecutionPolicySchema.parse({ version: 1, rules: { test: rule } })
          }
        },
        context: { recipePin: pinFor() },
        advisorAvailable
      });
      expect(GateDecisionSchema.parse(decision)).toEqual(decision);
      return decision;
    };
    expect(withProject('allow')).toMatchObject({ decision: 'ALLOW', reasonCode: 'RECIPE_APPROVED' });
    expect(withProject('require_approval')).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'RULE_REQUIRE_APPROVAL' });
    const advisorPolicy = policy({ advisor: { enabled: true, riskThreshold: 0.5, minConfidence: 0.7, fallback: 'require_approval' } });
    expect(withProject('advisor_or_approval', true, advisorPolicy)).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'ADVISOR_REQUIRED' });
    expect(withProject('advisor_or_approval', false, advisorPolicy)).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'ADVISOR_UNAVAILABLE' });
    // A global default that asks for approval applies the same way.
    const strictGlobal = policy({ defaults: { ...CODING_GLOBAL_POLICY.defaults, test: { effect: 'require_approval', delegable: true } } });
    expect(gate(recipeAction(), pinFor(), strictGlobal)).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'RULE_REQUIRE_APPROVAL' });
    // Without a matching pin the recipe approval is what is asked for, whatever the rule says.
    expect(gate(recipeAction(), null, strictGlobal)).toMatchObject({ decision: 'REQUIRE_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED' });
  });

  it('binds the recipe into the fingerprint so an approval for one digest is not spent on another', () => {
    expect(actionFingerprint(recipeAction(DIGEST_A))).not.toBe(actionFingerprint(recipeAction(DIGEST_B)));
    const plain = AgentActionDescriptorSchema.parse({ version: 1, actionClass: 'test', repository: 'acme/widgets', command: ['npm', 'run', 'test'] });
    expect(actionFingerprint(recipeAction())).not.toBe(actionFingerprint(plain));
  });
});
