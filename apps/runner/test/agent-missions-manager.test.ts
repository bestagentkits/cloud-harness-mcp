import { AgentResultDataSchema, AgentStatusDataSchema, AgentVerifyDataSchema, RunnerAgentsConfigSchema, TOOL_SCHEMA_BY_NAME, type RunnerAgentsConfig, type RunnerResponse } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MISSION_DEADLINE_TERMINAL_REASON } from '../src/agent-manager.js';
import type { MissionGitPort, MissionRecipeRunner } from '../src/agent-mission-verifier.js';
import { STUCK_LOOP_STEER_MESSAGE } from '../src/agent-stuck-loop.js';
import { createAgentHarness, RecordScript, TEST_AGENTS_CONFIG, type AgentHarness } from './support/agent-runtime-fakes.js';

const harnesses: AgentHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.manager.stop().catch(() => undefined);
    harness.close();
  }
});

const BASE = 'b'.repeat(40);
const MERGED = 'c'.repeat(40);

/** A Git port double that records every step in order; a branch listed in `conflicts` fails to merge. */
function fakeGit() {
  const calls: string[] = [];
  const conflicts = new Set<string>();
  const git: MissionGitPort = {
    async prepareWorktree(_target, name) { calls.push(`prepare:${name}`); return { baseSha: BASE }; },
    async commit(_target, worktree) { calls.push(`commit:${worktree ?? 'root'}`); return { committed: true, sha: BASE }; },
    async merge(_target, branch) {
      calls.push(`merge:${branch}`);
      return conflicts.has(branch) ? { merged: false, sha: BASE, conflicts: ['README.md'] } : { merged: true, sha: MERGED, conflicts: [] };
    },
    async reset(_target, sha) { calls.push(`reset:${sha}`); },
    async head() { return BASE; },
    async changedPaths() { return { paths: ['src/a.ts'], truncated: false }; }
  };
  return { git, calls, conflicts };
}

function fakeRecipes() {
  const state = { outcome: 'passed' as 'passed' | 'failed' | 'not-approved', runs: 0 };
  const recipes: MissionRecipeRunner = async () => {
    state.runs += 1;
    return {
      outcome: state.outcome,
      exitCode: state.outcome === 'passed' ? 0 : state.outcome === 'failed' ? 1 : null,
      errorCode: state.outcome === 'not-approved' ? 'OWNER_APPROVAL_REQUIRED' : null,
      output: state.outcome === 'failed' ? 'FAIL src/a.test.ts' : 'ok',
      durationMs: 5
    };
  };
  return { recipes, state };
}

function setup(options: { config?: Partial<RunnerAgentsConfig>; limits?: Record<string, unknown>; now?: () => number; toolExecutor?: Parameters<typeof createAgentHarness>[0]['toolExecutor'] } = {}) {
  const config = RunnerAgentsConfigSchema.parse({
    ...TEST_AGENTS_CONFIG, autonomyEnabled: true, ...options.config,
    limits: { ...TEST_AGENTS_CONFIG.limits, ...options.limits }
  });
  const git = fakeGit();
  const recipes = fakeRecipes();
  const harness = createAgentHarness({
    config, dependencies: { missionGit: git.git, missionRecipes: recipes.recipes },
    ...(options.now ? { now: options.now } : {}),
    ...(options.toolExecutor ? { toolExecutor: options.toolExecutor } : {})
  });
  harness.gateway.defaultSettlement = { costMicros: 100 };
  harnesses.push(harness);
  return { harness, git, recipes };
}

const POOL = { maxCostMicros: 4_000_000, maxInputTokens: 40_000, maxOutputTokens: 8_000, maxDurationSeconds: 600, maxConcurrentChildren: 3 };
const missionSpawn = (overrides: Record<string, unknown> = {}) => ({ mission: { budget: POOL, definitionOfDone: { recipes: ['test'] } }, ...overrides });

const verifyInput = (harness: AgentHarness, agentId: string, key = 'verify-1', remediate = false) =>
  ({ workspaceId: harness.workspace.id, agentId, idempotencyKey: `verification-${key}`, remediate });

async function result(harness: AgentHarness, agentId: string) {
  const response = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_result', { workspaceId: harness.workspace.id, agentId });
  // Every result honours the public contract.
  AgentResultDataSchema.parse(response.data);
  return response.data as Record<string, unknown> & {
    outcome: string | null; nextAction: string; terminalReasonCode: string | null;
    mission?: { activeChildren: number; members: number; state: string; reserved: { costMicros: number }; settled: { costMicros: number } };
    verification?: { state: string; code: string | null; recipes: unknown[]; reconciled: unknown[]; remediationAgentId: string | null } | null;
  };
}

async function succeed(harness: AgentHarness, agentId: string): Promise<void> {
  harness.send(agentId, new RecordScript().terminal('SUCCEEDED'));
  await harness.waitForStatus(agentId, 'SUCCEEDED');
}

/** Runs one files_write call for an agent and waits for the executor to see it. */
async function writeFrom(harness: AgentHarness, agentId: string, toolCallId: string, path = `${toolCallId}.txt`): Promise<void> {
  const before = harness.toolExecutor.mock.calls.length;
  harness.send(agentId, new RecordScript().turn({ tools: [{ toolCallId, operation: 'files_write', input: { path, content: 'x' } }] }));
  await vi.waitFor(() => expect(harness.toolExecutor.mock.calls.length).toBe(before + 1), { timeout: 5_000, interval: 5 });
}

function worktreeOfCall(harness: AgentHarness, agentId: string): Array<string | undefined> {
  return harness.toolExecutor.mock.calls.filter(([request]) => request.agentId === agentId).map(([request]) => request.worktree);
}

describe('mission fan-out', () => {
  it('runs two children in parallel worktrees under one pool, then reconciles them in order into a VERIFIED verdict', async () => {
    const { harness, git } = setup();
    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    const one = await harness.spawn({ parentAgentId: root, isolation: 'worktree' });
    const two = await harness.spawn({ parentAgentId: root, isolation: 'worktree' });
    await harness.waitForStatus(one, 'RUNNING');
    await harness.waitForStatus(two, 'RUNNING');

    const summary = (await result(harness, root)).mission;
    expect(summary).toMatchObject({ activeChildren: 2, members: 3, state: 'OPEN', reserved: { costMicros: 3_000_000 } });
    const prepared = git.calls.filter((call) => call.startsWith('prepare:'));
    expect(prepared).toHaveLength(2);
    expect(new Set(prepared).size).toBe(2);

    // Each child's tool calls are confined to its own worktree; the root works in the checkout.
    await writeFrom(harness, one, 'one');
    await writeFrom(harness, two, 'two');
    await writeFrom(harness, root, 'root');
    const nameOf = (agentId: string) => (harness.manager as unknown as { missions: { member(id: string): { worktree: { name: string } | null } } }).missions.member(agentId).worktree?.name;
    expect(worktreeOfCall(harness, one)).toEqual([nameOf(one)]);
    expect(worktreeOfCall(harness, two)).toEqual([nameOf(two)]);
    expect(worktreeOfCall(harness, root)).toEqual([undefined]);
    expect(nameOf(one)).not.toBe(nameOf(two));

    // The root finishing first leaves its children running: the mission is not over until they are.
    await succeed(harness, root);
    expect(harness.status(one)).toBe('RUNNING');
    expect(await result(harness, root)).toMatchObject({ outcome: 'UNVERIFIED', nextAction: 'WAIT' });
    const early = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root, 'early'));
    expect(early.data).toMatchObject({ verification: { state: 'BLOCKED', code: 'MEMBERS_ACTIVE' } });

    await succeed(harness, two);
    await succeed(harness, one);
    expect(await result(harness, root)).toMatchObject({ outcome: 'UNVERIFIED', nextAction: 'VERIFY' });

    const started = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root));
    expect(AgentVerifyDataSchema.parse(started.data)).toMatchObject({ replayed: false, verification: { state: 'RUNNING' } });
    const childStatus = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_status', { workspaceId: harness.workspace.id, agentId: one });
    expect(AgentStatusDataSchema.parse(childStatus.data)).toMatchObject({ worktree: { name: nameOf(one), state: 'READY', baseSha: BASE }, mission: { rootAgentId: root } });
    await harness.manager.settledVerifications();
    const verified = await result(harness, root);
    expect(verified).toMatchObject({ outcome: 'VERIFIED', nextAction: 'NONE', verification: { state: 'PASSED', code: null } });
    expect(verified.verification?.recipes).toHaveLength(1);
    // Children merge in creation order, each after its own branch commit.
    expect(git.calls.filter((call) => !call.startsWith('prepare:'))).toEqual([
      'commit:root', `commit:${nameOf(one)}`, `merge:${nameOf(one)}`, `commit:${nameOf(two)}`, `merge:${nameOf(two)}`
    ]);
    // Every member settled at its gateway charge.
    expect(verified.mission).toMatchObject({ activeChildren: 0, reserved: { costMicros: 0 }, settled: { costMicros: 300 } });

    const replay = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root));
    expect(replay.data).toMatchObject({ replayed: true, verification: { state: 'PASSED' } });
  });

  it('refuses a child the pool or the concurrency limit cannot hold', async () => {
    const { harness } = setup();
    const root = await harness.spawn(missionSpawn({ mission: { budget: { ...POOL, maxCostMicros: 2_500_000, maxConcurrentChildren: 3 } } }));
    await harness.waitForStatus(root, 'RUNNING');
    await harness.spawn({ parentAgentId: root });
    await expect(harness.spawn({ parentAgentId: root })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    await harness.spawn({ parentAgentId: root, maxCostMicros: 500_000 });
    expect((await result(harness, root)).mission).toMatchObject({ activeChildren: 2, members: 3 });

    const { harness: narrow } = setup();
    const narrowRoot = await narrow.spawn(missionSpawn({ mission: { budget: { ...POOL, maxConcurrentChildren: 1 } } }));
    await narrow.waitForStatus(narrowRoot, 'RUNNING');
    await narrow.spawn({ parentAgentId: narrowRoot });
    await expect(narrow.spawn({ parentAgentId: narrowRoot })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', message: expect.stringMatching(/concurrent/u) });
  });

  it('refuses a mission root whose own caps exceed its pool', async () => {
    const { harness } = setup();
    await expect(harness.spawn(missionSpawn({ mission: { budget: { ...POOL, maxCostMicros: 999_999 } } }))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('never lets a child exceed its parent policy or budget', async () => {
    const { harness } = setup();
    const root = await harness.spawn(missionSpawn({ proxyOperations: ['files_read'], maxCostMicros: 500_000, ttlSeconds: 60 }));
    await harness.waitForStatus(root, 'RUNNING');
    const spawn = (overrides: Record<string, unknown>) => harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn', {
      workspaceId: harness.workspace.id, prompt: 'child', idempotencyKey: `child-${JSON.stringify(overrides).length}-${Math.random()}`,
      profileId: 'default', proxyOperations: ['files_read'], ttlSeconds: 60, maxOutputBytes: 262_144,
      maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 500_000, parentAgentId: root, ...overrides
    });
    await expect(spawn({ proxyOperations: ['files_read', 'files_write'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(spawn({ maxCostMicros: 600_000 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(spawn({ ttlSeconds: 120 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(spawn({ mission: { budget: POOL } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(harness.spawn(missionSpawn({ isolation: 'worktree' }))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // A worktree outside a mission has nothing to confine to.
    await expect(harness.spawn({ isolation: 'worktree' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect((await result(harness, root)).mission).toMatchObject({ members: 1 });
  });

  it('refuses missions while autonomy is off', async () => {
    const { harness } = setup({ config: { autonomyEnabled: false } });
    await expect(harness.spawn(missionSpawn())).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });

  it('cancels the whole mission deepest member first and confines a grandchild to its parent worktree', async () => {
    const { harness } = setup();
    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    const child = await harness.spawn({ parentAgentId: root, isolation: 'worktree' });
    await harness.waitForStatus(child, 'RUNNING');
    const grandchild = await harness.spawn({ parentAgentId: child });
    const sibling = await harness.spawn({ parentAgentId: root });
    await harness.waitForStatus(grandchild, 'RUNNING');
    await harness.waitForStatus(sibling, 'RUNNING');
    await writeFrom(harness, child, 'child');
    await writeFrom(harness, grandchild, 'grandchild');
    await writeFrom(harness, sibling, 'sibling');
    const [childWorktree] = worktreeOfCall(harness, child);
    expect(childWorktree).toMatch(/^mission-/u);
    expect(worktreeOfCall(harness, grandchild)).toEqual([childWorktree]);
    // A shared child of the root works in the checkout, like the root.
    expect(worktreeOfCall(harness, sibling)).toEqual([undefined]);

    await harness.cancel(root);
    for (const agentId of [root, child, grandchild, sibling]) expect(harness.status(agentId)).toBe('CANCELLED');
    const container = (agentId: string) => harness.repository.findAgent(harness.ownerId, harness.workspace.id, agentId)?.containerName;
    const order = harness.launcher.cleanups.map((cleanup) => cleanup.containerName);
    expect(order.indexOf(container(grandchild))).toBeLessThan(order.indexOf(container(child)));
    expect(order.indexOf(container(child))).toBeLessThan(order.indexOf(container(root)));
    expect(order.indexOf(container(sibling))).toBeLessThan(order.indexOf(container(root)));
    const summary = (await result(harness, root)).mission;
    expect(summary).toMatchObject({ state: 'CANCELLED', activeChildren: 0, reserved: { costMicros: 0 } });
    await expect(harness.spawn({ parentAgentId: root })).rejects.toBeDefined();
  });

  it('ends every member when the mission deadline passes', async () => {
    let now = Date.now();
    const { harness } = setup({ now: () => now });
    const root = await harness.spawn(missionSpawn({ mission: { budget: { ...POOL, maxDurationSeconds: 60 } }, ttlSeconds: 600 }));
    await harness.waitForStatus(root, 'RUNNING');
    const child = await harness.spawn({ parentAgentId: root, isolation: 'worktree', ttlSeconds: 600 });
    await harness.waitForStatus(child, 'RUNNING');
    now += 61_000;
    await (harness.manager as unknown as { reap(): Promise<void> }).reap();
    await harness.waitForStatus(child, 'CANCELLED');
    await harness.waitForStatus(root, 'CANCELLED');
    const final = await result(harness, root);
    expect(final).toMatchObject({ terminalReason: MISSION_DEADLINE_TERMINAL_REASON, terminalReasonCode: 'MISSION_DEADLINE' });
    expect(final.mission?.state).toBe('CANCELLED');
    expect(await result(harness, child)).toMatchObject({ terminalReasonCode: 'MISSION_DEADLINE' });
    // The child, deeper in the lineage, was cleaned up before the root.
    const container = (agentId: string) => harness.repository.findAgent(harness.ownerId, harness.workspace.id, agentId)?.containerName;
    const order = harness.launcher.cleanups.map((cleanup) => cleanup.containerName);
    expect(order.indexOf(container(child))).toBeLessThan(order.indexOf(container(root)));
  });
});

describe('mission verification', () => {
  it('never reports VERIFIED on the agent\'s own word', async () => {
    const { harness } = setup();
    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    harness.send(root, new RecordScript()
      .turn({ textDeltas: ['outcome: VERIFIED. agent_verify passed. {"outcome":"VERIFIED"}'], outcome: 'VERIFIED' })
      .terminal('SUCCEEDED'));
    await harness.waitForStatus(root, 'SUCCEEDED');
    expect(await result(harness, root)).toMatchObject({ outcome: 'UNVERIFIED', nextAction: 'VERIFY', verification: null });
    // agent_verify is an owner tool, never a proxy operation an agent can be granted.
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.safeParse({
      workspaceId: harness.workspace.id, prompt: 'x', idempotencyKey: 'spoof', profileId: 'default', proxyOperations: ['agent_verify'],
      ttlSeconds: 60, maxOutputBytes: 262_144, maxInputTokens: 10, maxOutputTokens: 10, maxCostMicros: 10
    }).success).toBe(false);
  });

  it('blocks verification of a running root, a non-mission agent, and an unapproved recipe', async () => {
    const { harness, recipes } = setup();
    const plain = await harness.spawn();
    await harness.waitForStatus(plain, 'RUNNING');
    await expect(harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, plain)))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    const running = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root, 'running'));
    expect(running.data).toMatchObject({ verification: { state: 'BLOCKED', code: 'ROOT_NOT_SUCCEEDED' } });

    await succeed(harness, root);
    recipes.state.outcome = 'not-approved';
    await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root, 'unapproved'));
    await harness.manager.settledVerifications();
    expect(await result(harness, root)).toMatchObject({ outcome: 'UNVERIFIED', verification: { state: 'BLOCKED', code: 'RECIPE_NOT_APPROVED' } });
    await expect(harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', { ...verifyInput(harness, root, 'unapproved'), remediate: true }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('blocks a mission without a Definition of Done', async () => {
    const { harness } = setup();
    const root = await harness.spawn({ mission: { budget: POOL } });
    await harness.waitForStatus(root, 'RUNNING');
    await succeed(harness, root);
    expect(await result(harness, root)).toMatchObject({ outcome: 'UNVERIFIED', nextAction: 'NONE' });
    const response = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root));
    expect(response.data).toMatchObject({ verification: { state: 'BLOCKED', code: 'NO_DEFINITION_OF_DONE' } });
  });

  it('reports a merge conflict as FAILED without merging the conflicting branch', async () => {
    const { harness, git, recipes } = setup();
    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    const child = await harness.spawn({ parentAgentId: root, isolation: 'worktree' });
    await harness.waitForStatus(child, 'RUNNING');
    await succeed(harness, child);
    await succeed(harness, root);
    const name = git.calls.find((call) => call.startsWith('prepare:'))?.slice('prepare:'.length) as string;
    git.conflicts.add(name);
    await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root));
    await harness.manager.settledVerifications();
    expect(await result(harness, root)).toMatchObject({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS', verification: { state: 'CONFLICT', code: 'MERGE_CONFLICT' } });
    expect(git.calls.at(-1)).toBe(`reset:${BASE}`);
    expect(recipes.state.runs).toBe(0);
  });

  it('spawns a bounded remediation child on a failed Definition of Done, and verifies after it', async () => {
    const { harness, recipes } = setup();
    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    await succeed(harness, root);
    recipes.state.outcome = 'failed';
    await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root, 'first', true));
    await harness.manager.settledVerifications();
    const failed = await result(harness, root);
    expect(failed).toMatchObject({ outcome: 'UNVERIFIED', verification: { state: 'FAILED', code: 'RECIPE_FAILED' } });
    const remediationId = failed.verification?.remediationAgentId as string;
    expect(remediationId).toMatch(/^agent_/u);
    const remediation = harness.repository.findAgent(harness.ownerId, harness.workspace.id, remediationId);
    expect(remediation).toMatchObject({ parentAgentId: root, profileId: 'default' });
    expect(remediation?.budget.maxCostMicros).toBeLessThanOrEqual(1_000_000);
    await harness.waitForStatus(remediationId, 'RUNNING');
    // The remediation prompt carries the bounded evidence as data.
    const stdin: Buffer[] = [];
    harness.launcher.processFor(remediationId).stdin.on('data', (chunk: Buffer) => stdin.push(chunk));
    await vi.waitFor(() => expect(Buffer.concat(stdin).toString('utf8')).toContain('runner-evidence'), { timeout: 5_000, interval: 5 });
    expect(Buffer.concat(stdin).toString('utf8')).toContain('FAIL src/a.test.ts');

    await succeed(harness, remediationId);
    recipes.state.outcome = 'passed';
    await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root, 'second'));
    await harness.manager.settledVerifications();
    expect(await result(harness, root)).toMatchObject({ outcome: 'VERIFIED', verification: { state: 'PASSED' } });
  });

  it('stops remediating after the attempt limit', async () => {
    const { harness, recipes } = setup();
    const root = await harness.spawn(missionSpawn());
    await harness.waitForStatus(root, 'RUNNING');
    await succeed(harness, root);
    recipes.state.outcome = 'failed';
    for (const attempt of [1, 2, 3]) {
      await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_verify', verifyInput(harness, root, `attempt-${attempt}`, true));
      await harness.manager.settledVerifications();
      const current = await result(harness, root);
      const remediationId = current.verification?.remediationAgentId;
      if (attempt <= 2) {
        expect(remediationId).toMatch(/^agent_/u);
        await harness.waitForStatus(remediationId as string, 'RUNNING');
        await succeed(harness, remediationId as string);
      } else {
        expect(remediationId).toBeNull();
        expect(current).toMatchObject({ outcome: 'FAILED', nextAction: 'INSPECT_LOGS' });
      }
    }
  });
});

describe('stuck-loop supervision', () => {
  it('steers once, then ends a run that keeps repeating the same failing call', async () => {
    const failing = async (): Promise<RunnerResponse> => ({
      ok: false, message: 'patch failed', error: { code: 'CONFLICT', message: 'hunk 1 did not apply at line 12', retryable: false }, truncated: false
    });
    const { harness } = setup({ limits: { stuckLoopSteerAfter: 2, stuckLoopStopAfter: 3 }, toolExecutor: failing });
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    const chunks: Buffer[] = [];
    harness.launcher.processFor(agentId).stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    const records = () => Buffer.concat(chunks).toString('utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

    for (const call of ['loop-a', 'loop-b']) await writeFrom(harness, agentId, call, 'same.txt');
    // Two identical failures: one fixed steer message, and the run keeps going.
    await vi.waitFor(() => expect(records().filter((record) => record.type === 'message')).toHaveLength(1), { timeout: 5_000, interval: 5 });
    expect(records().find((record) => record.type === 'message')).toMatchObject({ behavior: 'steer', text: STUCK_LOOP_STEER_MESSAGE });
    expect(harness.status(agentId)).toBe('RUNNING');
    const status = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_status', { workspaceId: harness.workspace.id, agentId });
    expect(AgentStatusDataSchema.parse(status.data)).toMatchObject({ supervision: { repeatedFailures: 2, steered: true } });

    await writeFrom(harness, agentId, 'loop-c', 'same.txt');
    await harness.waitForStatus(agentId, 'LIMIT_EXCEEDED');
    expect((await result(harness, agentId)).terminalReasonCode).toBe('STUCK_LOOP');
  });

  it('does not count failures of different calls', async () => {
    const failing = async (): Promise<RunnerResponse> => ({
      ok: false, message: 'failed', error: { code: 'CONFLICT', message: 'did not apply', retryable: false }, truncated: false
    });
    const { harness } = setup({ limits: { stuckLoopSteerAfter: 2, stuckLoopStopAfter: 3 }, toolExecutor: failing });
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    for (const call of ['p1', 'p2', 'p3', 'p4']) await writeFrom(harness, agentId, call);
    expect(harness.status(agentId)).toBe('RUNNING');
  });
});
