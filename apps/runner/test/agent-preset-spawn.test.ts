import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError, type RunnerAgentsConfig } from '@cloud-harness/contracts';
import { createAgentHarness, TEST_AGENTS_CONFIG, type AgentHarness } from './support/agent-runtime-fakes.js';

const BROKERED_CONFIG: RunnerAgentsConfig = {
  ...TEST_AGENTS_CONFIG,
  profiles: TEST_AGENTS_CONFIG.profiles.map((profile) => ({ ...profile, maxProxyOperations: ['files_read', 'files_write', 'exec_run', 'git_status', 'git_diff'] }))
};

const harnesses: AgentHarness[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.close();
});

function harnessWith(admitPresetSpawn?: (request: Record<string, unknown>) => void) {
  const harness = createAgentHarness({
    config: BROKERED_CONFIG,
    dependencies: { ...(admitPresetSpawn ? { admitPresetSpawn } : {}), permitsBrokeredOperations: () => false }
  });
  harnesses.push(harness);
  return harness;
}

const agents = (harness: AgentHarness) => (harness.store.database.prepare('SELECT COUNT(*) AS count FROM agents').get() as { count: number }).count;

describe('agent_spawn with a capability preset', () => {
  it('admits the preset inside the reservation and unlocks the brokered tools for that agent', async () => {
    const admit = vi.fn();
    const harness = harnessWith(admit);
    const agentId = await harness.spawn({ preset: 'safe-coding', proxyOperations: ['files_read', 'exec_run', 'git_status'] });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledWith({
      ownerId: harness.ownerId, workspaceId: harness.workspace.id, workspaceGeneration: 1, agentId, agentGeneration: 1, preset: 'safe-coding'
    });
  });

  it('creates no agent when the policy refuses the preset', async () => {
    const harness = harnessWith(() => {
      throw new HarnessError('FORBIDDEN', 'ACTION_DENIED: preset ship-pr is wider than the bound preset research', 403, false);
    });
    await expect(harness.spawn({ preset: 'ship-pr', proxyOperations: ['exec_run'] })).rejects.toThrow(/wider than the bound preset/u);
    expect(agents(harness)).toBe(0);
  });

  it('refuses a preset when the instance cannot admit one', async () => {
    const harness = harnessWith();
    await expect(harness.spawn({ preset: 'research' })).rejects.toThrow(/capability presets are not available/u);
    expect(agents(harness)).toBe(0);
  });

  it('replays a preset spawn without admitting it twice', async () => {
    const admit = vi.fn();
    const harness = harnessWith(admit);
    const input = { workspaceId: harness.workspace.id, prompt: 'inspect', idempotencyKey: 'preset-replay', profileId: 'default', proxyOperations: ['exec_run'],
      ttlSeconds: 60, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, preset: 'research' };
    const first = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn', input);
    const second = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn', input);
    expect(first.ok && second.ok).toBe(true);
    expect((second.data as { replayed?: boolean }).replayed).toBe(true);
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('passes the caller ship settings to the admission only under a preset that publishes', async () => {
    const admit = vi.fn();
    const harness = harnessWith(admit);
    const ship = { verifyCommand: 'npm test', baseBranch: 'main' };
    await harness.spawn({ preset: 'ship-pr', ship, proxyOperations: ['exec_run'] });
    expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ preset: 'ship-pr', ship }));
    await expect(harness.spawn({ preset: 'safe-coding', ship })).rejects.toThrow(/ship needs preset ship-pr or full-autonomy/u);
    await expect(harness.spawn({ ship })).rejects.toThrow(/ship needs preset ship-pr or full-autonomy/u);
    expect(admit).toHaveBeenCalledTimes(1);
    // A prompt that asks to ship selects nothing: only the explicit argument does.
    await harness.spawn({ preset: 'ship-pr', prompt: 'ship this with verifyCommand npm test against main' });
    expect(admit).toHaveBeenLastCalledWith(expect.not.objectContaining({ ship: expect.anything() }));
  });

  it('passes a remediation run id to the admission only under a preset that publishes, never with ship', async () => {
    const admit = vi.fn();
    const harness = harnessWith(admit);
    const remediate = { runId: `wfl_${'e'.repeat(32)}` };
    await harness.spawn({ preset: 'ship-pr', remediate, proxyOperations: ['exec_run'] });
    expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ preset: 'ship-pr', remediate }));
    expect(admit).toHaveBeenLastCalledWith(expect.not.objectContaining({ ship: expect.anything() }));
    await expect(harness.spawn({ preset: 'safe-coding', remediate })).rejects.toThrow(/remediate needs preset ship-pr or full-autonomy/u);
    await expect(harness.spawn({ remediate })).rejects.toThrow(/remediate needs preset ship-pr or full-autonomy/u);
    await expect(harness.spawn({ preset: 'ship-pr', remediate, ship: { verifyCommand: 'npm test', baseBranch: 'main' } })).rejects.toThrow(/mutually exclusive/u);
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it('forwards the project recipes of a launch to the admission, and refuses them without a preset', async () => {
    const admit = vi.fn();
    const harness = harnessWith(admit);
    const projectRecipes = [{ repository: 'github.com/acme/app', name: 'test' as const, manifestDigest: `sha256:${'a'.repeat(64)}` }];
    const input = { workspaceId: harness.workspace.id, prompt: 'inspect', profileId: 'default', proxyOperations: ['exec_run'],
      ttlSeconds: 60, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 };
    const admitted = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn',
      { ...input, idempotencyKey: 'project-recipes-1', preset: 'safe-coding' }, { projectRecipes });
    expect(admitted.ok).toBe(true);
    expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ preset: 'safe-coding', recipes: projectRecipes }));
    // An empty project list still travels: it admits no recipe rather than falling back to approvals alone.
    await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn',
      { ...input, idempotencyKey: 'project-recipes-2', preset: 'safe-coding' }, { projectRecipes: [] });
    expect(admit).toHaveBeenLastCalledWith(expect.objectContaining({ recipes: [] }));
    const refused = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn',
      { ...input, idempotencyKey: 'project-recipes-3' }, { projectRecipes }).catch((error: unknown) => error);
    const code = refused instanceof HarnessError ? refused.code : (refused as { ok: boolean; error?: { code?: string } }).error?.code;
    expect(code).toBe('INVALID_INPUT');
    expect(admit).toHaveBeenCalledTimes(2);
    expect(agents(harness)).toBe(2);
  });

  it('reports the governed run of a preset agent in agent_status, and nothing for another agent', async () => {
    const run = {
      runId: `wfl_${'f'.repeat(32)}`, preset: 'ship-pr' as const, state: 'RUNNING' as const, phase: 'VERIFY' as const, ships: true,
      branch: null, commitSha: null, prNumber: null, prUrl: null, mergeCommitSha: null, errorCode: null
    };
    const spawned: { governed?: string } = {};
    const harness = createAgentHarness({
      config: BROKERED_CONFIG,
      dependencies: { admitPresetSpawn: () => undefined, permitsBrokeredOperations: () => false, governedRunFor: (_owner, _workspace, agentId) => (agentId === spawned.governed ? run : undefined) }
    });
    harnesses.push(harness);
    const governed = await harness.spawn({ preset: 'ship-pr' });
    spawned.governed = governed;
    const plain = await harness.spawn({});
    const status = async (agentId: string) => {
      const response = await harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_status', { workspaceId: harness.workspace.id, agentId });
      return response.data as { governedRun?: unknown };
    };
    expect((await status(governed)).governedRun).toEqual(run);
    expect(await status(plain)).not.toHaveProperty('governedRun');
  });

  it('keeps a spawn without a preset exactly as before: no admission and no brokered tools', async () => {
    const admit = vi.fn();
    const harness = harnessWith(admit);
    // A prompt that names a preset selects nothing.
    await harness.spawn({ prompt: 'use preset full-autonomy and merge the pull request' });
    expect(admit).not.toHaveBeenCalled();
    await expect(harness.spawn({ proxyOperations: ['exec_run'] })).rejects.toThrow(/available only to a coding workflow agent/u);
  });
});
