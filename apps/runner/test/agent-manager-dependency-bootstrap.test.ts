import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessError } from '@cloud-harness/contracts';
import type { AgentDependencyBootstrapControl } from '../src/agent-manager.js';
import { createAgentHarness, type AgentHarness, type AgentHarnessOptions } from './support/agent-runtime-fakes.js';

const harnesses: AgentHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.manager.stop();
    harness.close();
  }
});

type Prepare = AgentDependencyBootstrapControl['prepare'];

function harnessWith(prepare: Prepare | undefined, options: AgentHarnessOptions = {}) {
  const control = prepare ? { prepare: vi.fn(prepare), release: vi.fn(async () => undefined) } : undefined;
  const harness = createAgentHarness({
    networkProfile: 'dependency-access',
    ...options,
    ...(control ? { dependencies: { dependencyBootstrap: control } } : {})
  });
  harnesses.push(harness);
  return { harness, prepare: control?.prepare, release: control?.release };
}

function logEvents(harness: AgentHarness, agentId: string) {
  const agent = harness.repository.findAgent(harness.ownerId, harness.workspace.id, agentId)!;
  return harness.repository.readLogs(harness.ownerId, harness.workspace.id, agentId, agent.generation, '0', 262_144).events;
}

describe('agent spawn on a dependency-access workspace', () => {
  it('runs the bootstrap in auto mode before any lease or container and records what it did', async () => {
    let leasesAtPrepare = -1;
    let processesAtPrepare = -1;
    const { harness, prepare } = harnessWith(async () => {
      leasesAtPrepare = harness.gateway.issued.length;
      processesAtPrepare = harness.launcher.processes.length;
      return { outcome: 'installed', packages: 3 };
    });
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare!.mock.calls[0]![0]).toMatchObject({
      ownerId: harness.ownerId, workspaceId: harness.workspace.id, workspaceGeneration: 1, mode: 'auto', reuseInstall: false
    });
    expect(leasesAtPrepare).toBe(0);
    expect(processesAtPrepare).toBe(0);
    expect(harness.gateway.issued).toHaveLength(1);
    const event = logEvents(harness, agentId).find((candidate) => candidate.type === 'dependency_bootstrap');
    expect(JSON.parse(event!.content)).toEqual({ mode: 'auto', outcome: 'installed', packages: 3 });
  });

  it('passes an explicit mode through', async () => {
    const { harness, prepare } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }));
    const agentId = await harness.spawn({ dependencyBootstrap: 'none' });
    await harness.waitForStatus(agentId, 'RUNNING');
    expect(prepare!.mock.calls[0]![0].mode).toBe('none');
  });

  it('fails the agent closed when the bootstrap fails, without a lease or a container', async () => {
    const { harness } = harnessWith(async () => {
      throw new HarnessError('DEPENDENCY_EGRESS_UNAVAILABLE', 'dependency egress is not attested', 503, true);
    });
    const agentId = await harness.spawn({ dependencyBootstrap: 'lockfile' });
    await harness.waitForStatus(agentId, 'FAILED');
    const agent = harness.repository.findAgent(harness.ownerId, harness.workspace.id, agentId)!;
    expect(agent.terminalReason).toMatch(/^dependency bootstrap failed: dependency egress is not attested/u);
    expect(harness.gateway.issued).toHaveLength(0);
    expect(harness.launcher.processes).toHaveLength(0);
  });

  it('aborts a running bootstrap when the agent is cancelled before it starts', async () => {
    let signal: AbortSignal | undefined;
    const { harness } = harnessWith(async (request) => {
      signal = request.signal;
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
      throw new HarnessError('UNAVAILABLE', 'dependency install was aborted', 503, true);
    });
    const agentId = await harness.spawn();
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(signal!.aborted).toBe(false);
    await harness.cancel(agentId);
    expect(signal!.aborted).toBe(true);
    await harness.waitForStatus(agentId, 'CANCELLED');
    expect(harness.gateway.issued).toHaveLength(0);
    expect(harness.launcher.processes).toHaveLength(0);
  });

  it('opens agent admission for a dependency-access workspace at startup when the bootstrap is wired', async () => {
    const { harness } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }));
    const opened = vi.spyOn(harness.repository, 'openWorkspaceAdmission');
    await harness.manager.start();
    expect(opened).toHaveBeenCalledWith(harness.ownerId, harness.workspace.id, 1, expect.any(Number));
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
  });

  it('asks to reuse the install while another agent of the workspace is running', async () => {
    const { harness, prepare } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }));
    const first = await harness.spawn();
    await harness.waitForStatus(first, 'RUNNING');
    const second = await harness.spawn();
    await harness.waitForStatus(second, 'RUNNING');
    expect(prepare!.mock.calls.map((call) => call[0].reuseInstall)).toEqual([false, true]);
  });

  it('releases the sandbox only once the last active agent of the workspace has ended', async () => {
    const { harness, release } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }));
    const first = await harness.spawn();
    await harness.waitForStatus(first, 'RUNNING');
    const second = await harness.spawn();
    await harness.waitForStatus(second, 'RUNNING');
    await harness.cancel(first);
    await harness.waitForStatus(first, 'CANCELLED');
    expect(release).not.toHaveBeenCalled();
    await harness.cancel(second);
    await harness.waitForStatus(second, 'CANCELLED');
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    const request = release!.mock.calls[0]![0] as unknown as { stillIdle: () => boolean };
    expect(request).toEqual({ ownerId: harness.ownerId, workspaceId: harness.workspace.id, workspaceGeneration: 1, stillIdle: expect.any(Function) });
    expect(request.stillIdle()).toBe(true);
    // An agent that starts while the release is still running makes the release keep the sandbox.
    const third = await harness.spawn();
    await harness.waitForStatus(third, 'RUNNING');
    expect(request.stillIdle()).toBe(false);
  });

  it('never fails an ending agent when the sandbox release fails', async () => {
    const { harness, release } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }));
    release!.mockRejectedValue(new Error('docker unavailable'));
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    await harness.cancel(agentId);
    await harness.waitForStatus(agentId, 'CANCELLED');
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  });

  it('still refuses the spawn with CONFLICT when no bootstrap is wired', async () => {
    const { harness } = harnessWith(undefined);
    await expect(harness.spawn()).rejects.toThrow(/network-disabled workspace/u);
    expect(harness.gateway.issued).toHaveLength(0);
  });
});

describe('agent spawn on a network-none workspace', () => {
  it('never runs the bootstrap', async () => {
    const { harness, prepare } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }), { networkProfile: 'network-none' });
    const agentId = await harness.spawn();
    await harness.waitForStatus(agentId, 'RUNNING');
    expect(prepare).not.toHaveBeenCalled();
    expect(logEvents(harness, agentId).some((event) => event.type === 'dependency_bootstrap')).toBe(false);
  });

  it('refuses lockfile mode as invalid input, since there is no egress to install from', async () => {
    const { harness, prepare } = harnessWith(async () => ({ outcome: 'skipped', reason: 'not requested' }), { networkProfile: 'network-none' });
    await expect(harness.manager.dispatch(harness.ownerId, harness.workspace, 'agent_spawn', {
      workspaceId: harness.workspace.id, prompt: 'inspect', idempotencyKey: 'lockfile-key', profileId: 'default',
      proxyOperations: ['files_read'], ttlSeconds: 60, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000,
      maxCostMicros: 1_000_000, dependencyBootstrap: 'lockfile'
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(prepare).not.toHaveBeenCalled();
    expect(harness.gateway.issued).toHaveLength(0);
  });
});
