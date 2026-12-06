import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError, type CapabilityPreset, type GlobalExecutionPolicy, type RunnerPrincipalSelector, type RunnerResponse } from '@cloud-harness/contracts';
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
    workspaces: facts
  });
  let agents = 0;
  const admit = (preset: CapabilityPreset, agentId = `agent_${String(++agents).padStart(24, 'a')}`) => {
    database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(agentId, OWNER);
    return { agentId, binding: broker.admitInteractive({ ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, preset }) };
  };
  const tool = (agentId: string, operation: AgentToolRequest['operation'], toolInput: Record<string, unknown>, requestId = `req-${Math.random()}`): AgentToolRequest => ({
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, requestId, operation, toolInput,
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }, signal: new AbortController().signal
  });
  const rows = () => (database.prepare('SELECT COUNT(*) AS count FROM interactive_coding_runs').get() as { count: number }).count;
  return { database, broker, policies, admit, tool, rows, setCodingEnabled: (value: boolean) => { codingEnabled = value; } };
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

  it('labels the agent trace with its interactive run', () => {
    const context = setup();
    const { agentId, binding } = context.admit('research');
    expect(context.broker.workflowFor(OWNER, WORKSPACE, agentId)).toBe(binding.workflowId);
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
