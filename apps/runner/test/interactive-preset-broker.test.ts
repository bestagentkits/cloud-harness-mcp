import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HarnessError, type CapabilityPreset, type GlobalExecutionPolicy, type ProjectRecipe, type RunnerPrincipalSelector, type RunnerResponse, type TaskRecipeCandidate
} from '@cloud-harness/contracts';
import { CodingActionBroker, githubRepositoryOf, type AgentToolRequest, type CodingWorkspaceFacts } from '../src/agent-governance/action-broker.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, createPolicyService, VERIFY_COMMAND } from './support/coding-policy.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const REPOSITORY = 'acme/widgets';
const OTHER_PROJECT = `prj_${'o'.repeat(32)}`;

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

type ProjectFact = ReturnType<NonNullable<CodingWorkspaceFacts['project']>>;

function setup(options: {
  globalPreset?: CapabilityPreset | null;
  projectPreset?: CapabilityPreset;
  project?: ProjectFact;
  policiesEnabled?: boolean;
  presets?: boolean;
  repositories?: number;
  repository?: string | null;
  maxConcurrentRuns?: number;
  recipes?: boolean;
} = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  // The columns of the agents table the broker joins to tell whether an interactive run is still live.
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner, new Set([CODING_PROJECT, OTHER_PROJECT]));
  const global: GlobalExecutionPolicy = {
    ...CODING_GLOBAL_POLICY,
    budget: { ...CODING_GLOBAL_POLICY.budget, maxConcurrentRuns: options.maxConcurrentRuns ?? CODING_GLOBAL_POLICY.budget.maxConcurrentRuns },
    ...(options.globalPreset === null ? {} : { preset: options.globalPreset ?? 'safe-coding' })
  };
  policies.saveGlobal(global);
  if (options.projectPreset) policies.saveProject({ version: 1, preset: options.projectPreset });
  let codingEnabled = true;
  const facts: CodingWorkspaceFacts = {
    generation: () => 1,
    repositoryCount: () => options.repositories ?? 1,
    repository: () => (options.repository === undefined ? REPOSITORY : options.repository),
    project: () => options.project ?? { state: 'active', projectId: CODING_PROJECT }
  };
  const broker = new CodingActionBroker({
    database,
    enabled: () => codingEnabled,
    policies: policies.service,
    ...(options.presets === false ? {} : {
      presets: { isEnabled: options.policiesEnabled ?? true, boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId) }
    }),
    ...(options.recipes ? { recipes: { pins: policies.service.recipes, detect: async () => detected } } : {}),
    workspaces: facts
  });
  let detected: TaskRecipeCandidate[] = [];
  let agents = 0;
  const admit = (
    preset: CapabilityPreset, agentId = `agent_${String(++agents).padStart(24, 'a')}`, recipes?: ProjectRecipe[],
    parentRecipes?: Array<Pick<ProjectRecipe, 'name' | 'manifestDigest'>>
  ) => {
    database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(agentId, OWNER);
    return {
      agentId,
      binding: broker.admitInteractive({
        ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, preset,
        ...(recipes ? { recipes } : {}), ...(parentRecipes ? { parentRecipes } : {})
      })
    };
  };
  const tool = (agentId: string, operation: AgentToolRequest['operation'], toolInput: Record<string, unknown>, requestId = `req-${Math.random()}`): AgentToolRequest => ({
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, requestId, operation, toolInput,
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }, signal: new AbortController().signal
  });
  const rows = () => (database.prepare('SELECT COUNT(*) AS count FROM interactive_coding_runs').get() as { count: number }).count;
  return {
    database, broker, policies, admit, tool, rows,
    setCodingEnabled: (value: boolean) => { codingEnabled = value; },
    setDetected: (candidates: TaskRecipeCandidate[]) => { detected = candidates; }
  };
}

const ok = async (): Promise<RunnerResponse> => ({ ok: true, message: 'done', data: { exitCode: 0 }, truncated: false });

function refusedWith(run: () => unknown, pattern: RegExp): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HarnessError);
  expect((caught as HarnessError).code).toBe('FORBIDDEN');
  expect((caught as HarnessError).message).toMatch(pattern);
}

describe('interactive preset admission', () => {
  it('binds a preset at or below the bound one to the pinned policy revisions and the workspace project', () => {
    const context = setup({ globalPreset: 'ship-pr' });
    const { binding } = context.admit('safe-coding');
    expect(binding).toMatchObject({ kind: 'interactive', preset: 'safe-coding', projectId: CODING_PROJECT, repository: REPOSITORY, coding: null, state: 'RUNNING' });
    expect(binding.pinned?.globalRevisionId).toMatch(/^apr_/u);
    expect(context.admit('ship-pr').binding.preset).toBe('ship-pr');
  });

  it('refuses a caller that asks for a wider preset than the owner bound, and records nothing', () => {
    const context = setup({ globalPreset: 'safe-coding' });
    refusedWith(() => context.admit('ship-pr'), /wider than the bound preset safe-coding/u);
    refusedWith(() => context.admit('full-autonomy'), /wider than the bound preset/u);
    expect(context.rows()).toBe(0);
  });

  it('applies the project preset, which only narrows the global one', () => {
    const narrowed = setup({ globalPreset: 'ship-pr', projectPreset: 'research' });
    refusedWith(() => narrowed.admit('safe-coding'), /wider than the bound preset research/u);
    expect(narrowed.admit('research').binding.preset).toBe('research');
    // A project preset above the global one is a widening, which a save refuses outright.
    expect(() => setup({ globalPreset: 'research', projectPreset: 'full-autonomy' })).toThrow(/POLICY_WIDENS/u);
  });

  it('fails closed without a bound preset, policies, coding, or preset admission', () => {
    refusedWith(() => setup({ globalPreset: null }).admit('research'), /no capability preset is bound/u);
    refusedWith(() => setup({ policiesEnabled: false }).admit('research'), /agent policies/u);
    refusedWith(() => setup({ presets: false }).admit('research'), /agent policies/u);
    const disabled = setup();
    disabled.setCodingEnabled(false);
    refusedWith(() => disabled.admit('research'), /CODING_DISABLED/u);
  });

  it('takes the project from the workspace environment, never from the caller, and refuses an inactive one', () => {
    refusedWith(() => setup({ project: { state: 'unknown' } }).admit('research'), /PROJECT_UNKNOWN/u);
    // A workspace without an environment runs under the global policy alone.
    const unbound = setup({ project: { state: 'none' } });
    expect(unbound.admit('research').binding.projectId).toBeNull();
  });

  it('refuses a workspace that is not exactly one GitHub checkout', () => {
    refusedWith(() => setup({ repositories: 2 }).admit('research'), /REPOSITORY_AMBIGUOUS/u);
    refusedWith(() => setup({ repository: null }).admit('research'), /REPOSITORY_AMBIGUOUS/u);
  });

  it('holds the policy budget concurrency limit across live interactive runs', () => {
    const context = setup({ maxConcurrentRuns: 1 });
    const first = context.admit('research');
    refusedWith(() => context.admit('research'), /BUDGET_EXHAUSTED/u);
    // Once the first agent has ended its run no longer holds the slot.
    context.database.prepare("UPDATE agents SET status = 'SUCCEEDED' WHERE id = ?").run(first.agentId);
    expect(context.admit('research').binding.preset).toBe('research');
  });
});

describe('interactive preset brokering', () => {
  it('decides an admitted agent command through the gate and records a receipt under the bound project', async () => {
    const context = setup();
    const { agentId, binding } = context.admit('safe-coding');
    const inner = vi.fn(ok);
    // Fields an agent adds to its tool input cannot select a project, preset or policy revision.
    const result = await context.broker.executeAgentTool(context.tool(agentId, 'exec_run', {
      command: VERIFY_COMMAND, projectId: OTHER_PROJECT, preset: 'full-autonomy', globalRevisionId: 'apr_x'
    }), inner);
    expect(result.ok).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
    const receipts = context.broker.actions.receipts(OWNER, binding.workflowId).receipts;
    expect(receipts).toEqual([expect.objectContaining({ step: 'exec_run', decision: 'ALLOW', state: 'APPLIED', projectId: CODING_PROJECT })]);
  });

  it('refuses a command outside the policy scope without running it', async () => {
    const context = setup();
    const { agentId } = context.admit('safe-coding');
    const inner = vi.fn(ok);
    const result = await context.broker.executeAgentTool(context.tool(agentId, 'exec_run', { command: 'node scripts/deploy.mjs' }), inner);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/COMMAND_NOT_ALLOWED/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('keeps an ordinary agent of the same workspace away from the brokered tools', async () => {
    const context = setup();
    context.admit('safe-coding');
    const inner = vi.fn(ok);
    const result = await context.broker.executeAgentTool(context.tool(`agent_${'z'.repeat(24)}`, 'exec_run', { command: VERIFY_COMMAND }), inner);
    expect(result.message).toMatch(/available only to a coding workflow or preset agent/u);
    expect(inner).not.toHaveBeenCalled();
    // Its plain edits pass straight through, exactly as before presets existed.
    await context.broker.executeAgentTool(context.tool(`agent_${'z'.repeat(24)}`, 'files_write', { path: 'src/a.ts', content: 'x' }), inner);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('stops the run once the policy changes after admission', async () => {
    const context = setup();
    const { agentId } = context.admit('safe-coding');
    context.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, preset: 'safe-coding', approval: { ttlSeconds: 1_800, approverRoles: ['owner'] } });
    const inner = vi.fn(ok);
    const result = await context.broker.executeAgentTool(context.tool(agentId, 'git_status', {}), inner);
    expect(result.message).toMatch(/POLICY_STALE/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('stops brokered actions at the kill switch', async () => {
    const context = setup();
    const { agentId } = context.admit('safe-coding');
    context.setCodingEnabled(false);
    const inner = vi.fn(ok);
    const result = await context.broker.executeAgentTool(context.tool(agentId, 'git_diff', {}), inner);
    expect(result.message).toMatch(/CODING_DISABLED/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('decides each mission operation through the gate and records it before running it in the runner', async () => {
    const context = setup();
    const { agentId, binding } = context.admit('safe-coding');
    const inner = vi.fn(ok);
    const spawn = await context.broker.executeAgentTool(context.tool(agentId, 'mission_spawn', { prompt: 'fix the parser' }, 'req-spawn'), inner);
    expect(spawn.ok).toBe(true);
    const status = await context.broker.executeAgentTool(context.tool(agentId, 'mission_status', {}, 'req-status'), inner);
    expect(status.ok).toBe(true);
    expect(inner).toHaveBeenCalledTimes(2);
    const receipts = context.broker.actions.receipts(OWNER, binding.workflowId).receipts;
    expect(receipts.map((receipt) => ({ step: receipt.step, decision: receipt.decision, state: receipt.state, agentId: receipt.agentId }))).toEqual(expect.arrayContaining([
      { step: 'mission_spawn', decision: 'ALLOW', state: 'APPLIED', agentId },
      { step: 'mission_status', decision: 'ALLOW', state: 'APPLIED', agentId }
    ]));
  });

  it('refuses a mission spawn the live policy no longer allows, and one from an agent without a preset', async () => {
    const stale = setup();
    const { agentId } = stale.admit('safe-coding');
    stale.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, preset: 'safe-coding', approval: { ttlSeconds: 1_800, approverRoles: ['owner'] } });
    const inner = vi.fn(ok);
    expect((await stale.broker.executeAgentTool(stale.tool(agentId, 'mission_spawn', { prompt: 'x' }), inner)).message).toMatch(/POLICY_STALE/u);
    const disabled = setup();
    const admitted = disabled.admit('safe-coding');
    disabled.setCodingEnabled(false);
    expect((await disabled.broker.executeAgentTool(disabled.tool(admitted.agentId, 'mission_spawn', { prompt: 'x' }), inner)).message).toMatch(/CODING_DISABLED/u);
    const plain = await disabled.broker.executeAgentTool(disabled.tool(`agent_${'z'.repeat(24)}`, 'mission_status', {}), inner);
    expect(plain.message).toMatch(/available only to a coding workflow or preset agent/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('never runs a mission operation in the runner once the gate refused it', async () => {
    const context = setup();
    const { agentId, binding } = context.admit('safe-coding');
    const runInRunner = vi.fn(ok);
    // The same composition the workspace service wires: a mission operation runs in the runner after the gate.
    const inner = vi.fn(async (brokered: AgentToolRequest) => await runInRunner(brokered));
    context.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, preset: 'safe-coding', approval: { ttlSeconds: 1_800, approverRoles: ['owner'] } });
    for (const operation of ['mission_spawn', 'mission_status'] as const) {
      const refused = await context.broker.executeAgentTool(context.tool(agentId, operation, operation === 'mission_spawn' ? { prompt: 'x' } : {}, `req-${operation}`), inner);
      expect(refused, operation).toMatchObject({ ok: false, message: expect.stringMatching(/POLICY_STALE/u) });
    }
    expect(runInRunner).not.toHaveBeenCalled();
    // Each refusal is still audited as a receipt of the run.
    const receipts = context.broker.actions.receipts(OWNER, binding.workflowId).receipts;
    expect(receipts.filter((receipt) => receipt.step.startsWith('mission_')).map((receipt) => receipt.decision)).toEqual(['DENY', 'DENY']);
  });

  it('labels the agent trace with its interactive run', () => {
    const context = setup();
    const { agentId, binding } = context.admit('research');
    expect(context.broker.workflowFor(OWNER, WORKSPACE, agentId)).toBe(binding.workflowId);
  });
});

describe('project recipes on an interactive run', () => {
  const DIGEST = 'd'.repeat(64);
  const STALE = 'e'.repeat(64);
  const candidate = (name: 'test' | 'lint', manifestDigest = DIGEST): TaskRecipeCandidate => ({ name, argv: ['npm', 'run', name], source: 'package.json', manifestDigest });
  const listed = (name: 'test' | 'lint', manifestDigest = DIGEST): ProjectRecipe => ({ repository: REPOSITORY, name, manifestDigest });

  function recipeSetup(maxConcurrentRuns?: number) {
    const context = setup({ recipes: true, ...(maxConcurrentRuns ? { maxConcurrentRuns } : {}) });
    context.setDetected([candidate('test'), candidate('lint')]);
    const approve = (name: 'test' | 'lint', manifestDigest = DIGEST) => {
      context.policies.service.recipes.observe(OWNER, REPOSITORY, [candidate(name, manifestDigest)]);
      context.policies.service.recipes.approve(OWNER, REPOSITORY, name, ['npm', 'run', name], manifestDigest);
    };
    return { ...context, approve };
  }

  it('admits a listed recipe the owner still approves at the listed digest and records it on the run', () => {
    const context = recipeSetup();
    context.approve('test');
    const { binding } = context.admit('safe-coding', undefined, [listed('test')]);
    expect(binding.recipes).toEqual([{ name: 'test', manifestDigest: DIGEST }]);
    // A run admitted without project recipes stays unrestricted: the owner's approval alone decides.
    expect(context.admit('safe-coding').binding.recipes).toBeUndefined();
  });

  it('refuses the spawn when the owner no longer approves a listed recipe, and records nothing', () => {
    const context = recipeSetup();
    refusedWith(() => context.admit('safe-coding', undefined, [listed('test')]), /RECIPE_APPROVAL_REQUIRED.*no longer approves/u);
    context.approve('test');
    context.policies.service.recipes.revoke(OWNER, REPOSITORY, 'test');
    refusedWith(() => context.admit('safe-coding', undefined, [listed('test')]), /RECIPE_APPROVAL_REQUIRED/u);
    expect(context.rows()).toBe(0);
  });

  it('refuses a listed recipe whose digest the owner approval no longer pins', () => {
    const context = recipeSetup();
    context.approve('test', DIGEST);
    refusedWith(() => context.admit('safe-coding', undefined, [listed('test', STALE)]), /RECIPE_APPROVAL_REQUIRED.*another manifest/u);
    expect(context.rows()).toBe(0);
  });

  it('refuses a recipe of another repository and fails closed without a recipe store', () => {
    const context = recipeSetup();
    context.approve('test');
    refusedWith(() => context.admit('safe-coding', undefined, [{ ...listed('test'), repository: 'acme/other' }]), /RECIPE_NOT_OFFERED/u);
    refusedWith(() => setup().admit('safe-coding', undefined, [listed('test')]), /RECIPE_APPROVAL_REQUIRED/u);
  });

  it('runs only admitted recipes without asking, and only while the approval pins the admitted digest', async () => {
    const context = recipeSetup();
    context.approve('test');
    context.approve('lint');
    const { agentId } = context.admit('safe-coding', undefined, [listed('test')]);
    const inner = vi.fn(ok);
    expect((await context.broker.executeAgentTool(context.tool(agentId, 'exec_run', { recipe: 'test' }), inner)).ok).toBe(true);
    // The owner approves lint, but this project launch did not admit it.
    const unlisted = await context.broker.executeAgentTool(context.tool(agentId, 'exec_run', { recipe: 'lint' }), inner);
    expect(unlisted).toMatchObject({ ok: false, data: { decision: 'REQUIRE_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
    // A re-approval under a new manifest is not the approval the run was admitted with.
    context.setDetected([candidate('test', STALE), candidate('lint')]);
    context.approve('test', STALE);
    const reapproved = await context.broker.executeAgentTool(context.tool(agentId, 'exec_run', { recipe: 'test' }), inner);
    expect(reapproved).toMatchObject({ ok: false, data: { reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('admits no recipe for an empty list, and binds nothing when the recorded list is unreadable', async () => {
    const context = recipeSetup();
    context.approve('test');
    const { agentId, binding } = context.admit('safe-coding', undefined, []);
    expect(binding.recipes).toEqual([]);
    const inner = vi.fn(ok);
    const refused = await context.broker.executeAgentTool(context.tool(agentId, 'exec_run', { recipe: 'test' }), inner);
    expect(refused).toMatchObject({ ok: false, data: { reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
    context.database.prepare("UPDATE interactive_coding_runs SET rule_snapshot_json = json_set(rule_snapshot_json, '$.recipes', 'all') WHERE id = ?").run(binding.workflowId);
    expect(context.broker.bindingForAgent(OWNER, WORKSPACE, agentId, 1)).toBeUndefined();
    expect(inner).not.toHaveBeenCalled();
  });
  it('admits a mission child at most the recipes its parent run was admitted with', async () => {
    const context = recipeSetup(10);
    context.approve('test');
    context.approve('lint');
    const root = context.admit('safe-coding', undefined, []);
    expect(context.broker.presetAdmission(OWNER, WORKSPACE, root.agentId, 1)).toEqual({ state: 'admitted', recipes: [] });
    // A child of a root admitted with no recipe gets none, even though the owner approves both.
    const child = context.admit('safe-coding', undefined, undefined, []);
    expect(child.binding.recipes).toEqual([]);
    const inner = vi.fn(ok);
    const refused = await context.broker.executeAgentTool(context.tool(child.agentId, 'exec_run', { recipe: 'test' }), inner);
    expect(refused).toMatchObject({ ok: false, message: expect.stringMatching(/^ACTION_REQUIRES_APPROVAL:/u), data: { decision: 'REQUIRE_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
    expect(inner).not.toHaveBeenCalled();
    // A child's own recipes narrow to its parent's (same name and digest), and a parent list stands alone.
    const narrowed = context.admit('safe-coding', undefined, [listed('test'), listed('lint')], [{ name: 'test', manifestDigest: DIGEST }]);
    expect(narrowed.binding.recipes).toEqual([{ name: 'test', manifestDigest: DIGEST }]);
    const stale = context.admit('safe-coding', undefined, [listed('test')], [{ name: 'test', manifestDigest: STALE }]);
    expect(stale.binding.recipes).toEqual([]);
    const inherited = context.admit('safe-coding', undefined, undefined, [{ name: 'lint', manifestDigest: DIGEST }]);
    expect(inherited.binding.recipes).toEqual([{ name: 'lint', manifestDigest: DIGEST }]);
    // A run admitted without a restriction reports no recipe list; an agent without a run reports none.
    expect(context.broker.presetAdmission(OWNER, WORKSPACE, context.admit('safe-coding').agentId, 1)).toEqual({ state: 'admitted', recipes: undefined });
    expect(context.broker.presetAdmission(OWNER, WORKSPACE, `agent_${'q'.repeat(24)}`, 1)).toEqual({ state: 'none' });
    // A recorded run this release cannot read is unreadable, never none, so a child is refused rather than ungoverned.
    context.database.prepare("UPDATE interactive_coding_runs SET preset = 'root-access' WHERE id = ?").run(inherited.binding.workflowId);
    expect(context.broker.presetAdmission(OWNER, WORKSPACE, inherited.agentId, 1)).toEqual({ state: 'unreadable' });
  });
});

describe('githubRepositoryOf', () => {
  it('names only credential-free GitHub HTTPS checkouts', () => {
    expect(githubRepositoryOf('https://github.com/acme/widgets.git')).toBe('acme/widgets');
    expect(githubRepositoryOf('https://github.com/acme/widgets')).toBe('acme/widgets');
    expect(githubRepositoryOf('https://gitlab.com/acme/widgets.git')).toBeNull();
    expect(githubRepositoryOf('https://user:token@github.com/acme/widgets.git')).toBeNull();
    expect(githubRepositoryOf('https://github.com/acme/widgets/tree/main')).toBeNull();
    expect(githubRepositoryOf('not a url')).toBeNull();
  });
});
