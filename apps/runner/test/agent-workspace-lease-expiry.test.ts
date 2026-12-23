import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunnerAgentsConfigSchema, type RunnerConfig } from '@cloud-harness/contracts';

const docker = vi.hoisted(() => ({
  runDocker: vi.fn(async (args: string[]) => (
    args.includes('/usr/bin/du')
      ? { stdout: '0\t/workspace\n', stderr: '', exitCode: 0, truncated: false }
      : { stdout: '', stderr: '', exitCode: 0, truncated: false }
  )),
  removeContainer: vi.fn(async () => undefined),
  inspectContainer: vi.fn(async () => undefined),
  terminateContainerProcessGroup: vi.fn(async () => undefined),
  spawnDocker: vi.fn(() => ({
    stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, stdin: { write: vi.fn(), end: vi.fn() }, on: vi.fn(), kill: vi.fn()
  }))
}));

vi.mock('../src/docker-engine.js', () => docker);

import type { AgentGatewayControl, AgentLeaseGrant } from '../src/agent-gateway-control.js';
import type { AgentLauncher, AgentLaunchSpec, AgentRuntimeProcess } from '../src/agent-launcher.js';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { MetadataStore } from '../src/metadata-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import { WorkspaceService } from '../src/workspace-service.js';

const LEASE_MS = 60_000;
const principal = { kind: 'external' as const, issuer: 'https://access.example.com', subject: 'operator' };
const cleanups: Array<() => Promise<void> | void> = [];

// The lease and the agent's own deadline end at the same instant, so the test owns the clock and decides
// which one is noticed first.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.clearAllMocks();
});

const agents = RunnerAgentsConfigSchema.parse({
  image: 'cloud-harness-agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
    maxProxyOperations: ['files_read']
  }],
  limits: { minTtlSeconds: 30, maxTtlSeconds: 3_600 }
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'cloud-harness-agent-lease-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const jobsRoot = join(directory, 'jobs');
  const config = {
    jobsRoot, stateDb: join(directory, 'state.db'), idleTtlSeconds: 300, wallTtlSeconds: 900, recoverableGraceSeconds: 3_600,
    reaperIntervalSeconds: 60, maxOutputBytes: 262_144, maxWorkspaceBytes: 104_857_600, minFreeBytes: 1_048_576,
    maxActiveWorkspacesPerOwner: 3, lifecycleEnvironmentKeys: [], networkProfile: 'network-none',
    allowedGitHosts: ['github.com'], executorImage: 'cloud-harness-executor:test', agents
  } as unknown as RunnerConfig;
  mkdirSync(jobsRoot, { recursive: true });
  const store = new StateStore(config.stateDb);
  cleanups.push(() => store.close());
  const metadata = new MetadataStore(config.stateDb, new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]));
  cleanups.push(() => metadata.database.close());

  const issued: Array<Omit<AgentLeaseGrant, 'lease' | 'gatewayBootId'>> = [];
  const revoked: string[] = [];
  const gateway = {
    issue: async (input: Omit<AgentLeaseGrant, 'lease' | 'gatewayBootId'>) => {
      issued.push(input);
      return { ...input, lease: `bearer_${'x'.repeat(48)}` };
    },
    revokeAndDrain: async (leaseId: string) => { revoked.push(leaseId); },
    cancelAndDrain: async () => undefined
  } as unknown as AgentGatewayControl;

  const outputs: PassThrough[] = [];
  const removedContainers: string[] = [];
  const launcher = {
    reconcile: async () => undefined,
    launch: async (): Promise<AgentRuntimeProcess> => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      outputs.push(stdout);
      return {
        process: { stdin, stdout, stderr: new PassThrough() } as unknown as ChildProcessWithoutNullStreams,
        exited: Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>().promise
      };
    },
    cleanup: async (spec: Pick<AgentLaunchSpec, 'containerName' | 'networkName'>) => { removedContainers.push(spec.containerName); },
    inspect: async () => ({ container: false, network: false })
  } as unknown as AgentLauncher;

  const service = new WorkspaceService(config, store, metadata, undefined, undefined, undefined, { gateway, launcher });
  cleanups.push(() => service.stop());

  const ownerId = store.resolvePrincipal(principal);
  const now = Date.now();
  const id = `ws_${'l'.repeat(24)}`;
  mkdirSync(join(jobsRoot, id, 'repo'), { recursive: true });
  const record: WorkspaceRecord = {
    id, ownerId, idempotencyKey: 'lease-expiry-workspace',
    repositoryUrl: 'https://github.com/example/repo.git', repositoryRef: 'main',
    containerName: 'chm-lease-expiry', workspacePath: join(jobsRoot, id), environmentId: null,
    status: 'ACTIVE', networkProfile: 'network-none',
    // A running agent renews the idle lease, so only the wall deadline can end it underneath one.
    createdAt: now, lastActivityAt: now, expiresAt: now + LEASE_MS, hardExpiresAt: now + LEASE_MS,
    gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null, idleTtlSeconds: 300
  };
  store.create(record);
  const repository = new AgentStateRepository(store.database, agents.limits, store.instanceId());
  return { service, store, record, ownerId, repository, issued, revoked, outputs, removedContainers };
}

/**
 * Runs an agent whose 300 s TTL outlasts the workspace, then lets the workspace reaper notice the lease
 * expiry while the agent is still RUNNING, which is before the agent's own deadline timer has fired.
 */
async function expireUnderRunningAgent(context: ReturnType<typeof fixture>) {
  const { service, store, record, ownerId, repository, issued, revoked } = context;
  const spawnInput = {
    workspaceId: record.id, prompt: 'inspect the repository', idempotencyKey: 'lease-expiry-spawn', profileId: 'default',
    proxyOperations: ['files_read'], ttlSeconds: 300, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, repositoryContext: 'none'
  };
  const spawned = await service.execute(ownerId, 'agent_spawn', spawnInput);
  const agentId = (spawned.data as { agentId: string }).agentId;
  const running = await vi.waitFor(() => {
    const current = repository.findAgent(ownerId, record.id, agentId);
    expect(current).toMatchObject({ status: 'RUNNING' });
    return current!;
  });
  // Both the agent and its model lease are clamped to the workspace lease.
  expect(running.expiresAt).toBe(record.expiresAt);
  expect(issued).toEqual([expect.objectContaining({ leaseId: running.gatewayLeaseId, agentId })]);
  expect(issued[0]!.ttlMs).toBeLessThanOrEqual(LEASE_MS);
  expect(revoked).toEqual([]);

  // Moves the clock without running timers.
  vi.setSystemTime(record.expiresAt + 1);
  await (service as unknown as { reapExpired(): Promise<void> }).reapExpired();
  // The expired workspace is kept for recovery; it was not closed, so nothing cancelled the agent.
  expect(store.byId(record.id)).toMatchObject({ status: 'EXPIRED_RECOVERABLE', generation: record.generation + 1 });
  expect(docker.removeContainer).toHaveBeenCalledWith('chm-lease-expiry');
  expect(repository.findAgent(ownerId, record.id, agentId)?.status).toBe('RUNNING');

  /** The run is over for good: one lease, revoked once; one container, removed once; nothing new admitted. */
  const expectReleased = async () => {
    expect(revoked).toEqual([running.gatewayLeaseId]);
    expect(context.removedContainers).toEqual([running.containerName]);
    await expect(service.execute(ownerId, 'agent_spawn', { ...spawnInput, idempotencyKey: 'lease-expiry-respawn' }))
      .rejects.toMatchObject({ code: 'NOT_FOUND', message: 'workspace was not found' });
    expect(issued).toHaveLength(1);
  };
  return { find: () => repository.findAgent(ownerId, record.id, agentId), expectReleased };
}

const executorCalls = () => docker.runDocker.mock.calls.filter(([args]) => args.includes('/opt/harness/worker-runner.sh')).length;

describe('agent under an expiring workspace lease', () => {
  // Not CANCELLED: that is what closing the workspace records.
  it('ends TIMED_OUT, with its model lease revoked and its container removed', async () => {
    const context = fixture();
    const agent = await expireUnderRunningAgent(context);
    await vi.advanceTimersByTimeAsync(LEASE_MS);
    await vi.waitFor(() => expect(agent.find()).toMatchObject({
      status: 'TIMED_OUT', terminalReason: 'agent TTL expired', outcomeUnknown: false
    }));
    await agent.expectReleased();
  });

  it('ends INTERRUPTED without running the call when it asks for a tool after the lease expired', async () => {
    const context = fixture();
    const agent = await expireUnderRunningAgent(context);
    const callsAtExpiry = executorCalls();
    context.outputs[0]!.write(`${JSON.stringify({
      type: 'tool_request', requestId: 'request-late', toolCallId: 'call-late', operation: 'files_read', input: { path: 'README.md' }
    })}\n`);
    await vi.waitFor(() => expect(agent.find()).toMatchObject({
      status: 'INTERRUPTED', terminalReason: 'agent tool execution lost its lifecycle fence', outcomeUnknown: true
    }));
    expect(executorCalls()).toBe(callsAtExpiry);
    await agent.expectReleased();
  });
});
