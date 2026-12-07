import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalItem, RunnerConfig } from '@cloud-harness/contracts';
import type { AgentManager, AgentWaitView } from '../src/agent-manager.js';
import { StateStore } from '../src/state-store.js';
import { WorkspaceService, type ApprovalWaitFeed } from '../src/workspace-service.js';

const APPROVAL = `apv_${'a'.repeat(32)}`;
const OTHER_APPROVAL = `apv_${'b'.repeat(32)}`;
const AGENT = `agent_${'c'.repeat(24)}`;
const DIGEST = 'd'.repeat(64);

const directories: string[] = [];
const stores: StateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function item(state: ApprovalItem['state']): ApprovalItem {
  return {
    approvalId: APPROVAL, kind: 'agent_action', state, title: 'Agent action', summary: 'files_write held.txt',
    subject: { type: 'agent', id: AGENT }, workspaceId: null, decidable: state === 'PENDING', digest: DIGEST,
    dashboardUrl: '/dashboard/approvals', createdAt: new Date(0).toISOString(), expiresAt: new Date(3_600_000).toISOString(),
    decidedAt: state === 'PENDING' ? null : new Date(1_000).toISOString(), rememberable: false, risk: null
  };
}

/** A fake feed scoped like the real one: only the owning principal sees its item. */
class FakeFeed implements ApprovalWaitFeed {
  state: ApprovalItem['state'] = 'PENDING';
  reads = 0;
  constructor(private readonly ownerId: () => string) {}
  get(principalId: string, approvalId: string): ApprovalItem | null {
    this.reads += 1;
    if (principalId !== this.ownerId() || approvalId !== APPROVAL) return null;
    return item(this.state);
  }
}

function setup(options: { feed?: boolean; views?: AgentWaitView[] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'operation-wait-targets-'));
  directories.push(directory);
  const config = {
    jobsRoot: join(directory, 'jobs'), stateDb: join(directory, 'state.db'),
    idleTtlSeconds: 3600, wallTtlSeconds: 14400, maxOutputBytes: 262144, maxWorkspaceBytes: 104857600, minFreeBytes: 1048576
  } as RunnerConfig;
  const store = new StateStore(config.stateDb);
  stores.push(store);
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner-wait' });
  const otherId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner-other' });
  const views = options.views ?? [];
  const waited: Array<{ ownerId: string; agentId: string }> = [];
  // Only waitView is reached on this path; the rest of the manager is not exercised here.
  const manager = {
    waitView(owner: string, agentId: string): AgentWaitView {
      waited.push({ ownerId: owner, agentId });
      if (owner !== ownerId) throw Object.assign(new Error('agent was not found'), { code: 'NOT_FOUND' });
      return views.length > 1 ? views.shift()! : views[0]!;
    }
  } as unknown as AgentManager;
  const service = new WorkspaceService(config, store, { manager });
  const feed = new FakeFeed(() => ownerId);
  if (options.feed !== false) service.useApprovalFeed(feed);
  return { service, ownerId, otherId, feed, waited };
}

describe('operation_wait on an approval', () => {
  it('returns once the approval is decided, without the digest or what it covers', async () => {
    const { service, ownerId, feed } = setup();
    setTimeout(() => { feed.state = 'APPROVED'; }, 300);
    const result = await service.execute(ownerId, 'operation_wait', { approvalId: APPROVAL, timeoutMs: 5_000 });
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({
      approvalId: APPROVAL, kind: 'agent_action', status: 'APPROVED', terminal: true, workspaceId: null,
      dashboardUrl: '/dashboard/approvals', expiresAt: new Date(3_600_000).toISOString(), decidedAt: new Date(1_000).toISOString()
    });
    expect(feed.reads).toBeGreaterThan(1);
    const text = JSON.stringify(result);
    expect(text).not.toContain(DIGEST);
    expect(text).not.toContain('held.txt');
  });

  it('times out retryably while the approval stays pending, and never decides it', async () => {
    const { service, ownerId, feed } = setup();
    const result = await service.execute(ownerId, 'operation_wait', { approvalId: APPROVAL, timeoutMs: 300 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(result.error?.deadline).toBeDefined();
    expect(result.data).toMatchObject({ approvalId: APPROVAL, status: 'PENDING', terminal: false });
    expect(feed.state).toBe('PENDING');
    expect(JSON.stringify(result)).not.toContain(DIGEST);
  });

  it('reports an unknown id and another principal\'s approval as not found', async () => {
    const { service, ownerId, otherId } = setup();
    await expect(service.execute(ownerId, 'operation_wait', { approvalId: OTHER_APPROVAL, timeoutMs: 300 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.execute(otherId, 'operation_wait', { approvalId: APPROVAL, timeoutMs: 300 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('is unavailable when the instance has no approval feed', async () => {
    const { service, ownerId } = setup({ feed: false });
    await expect(service.execute(ownerId, 'operation_wait', { approvalId: APPROVAL, timeoutMs: 300 })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('operation_wait on an agent', () => {
  const running: AgentWaitView = { agentId: AGENT, workspaceId: 'ws_x', status: 'RUNNING', settled: false, followed: [] };

  it('returns when the agent parks on an owner approval, naming the approval', async () => {
    const parked: AgentWaitView = { agentId: AGENT, workspaceId: 'ws_x', status: 'WAITING_FOR_HUMAN', settled: true, followed: [], pendingApprovalId: APPROVAL, terminalReasonCode: null };
    const { service, ownerId, waited } = setup({ views: [running, parked] });
    const result = await service.execute(ownerId, 'operation_wait', { agentId: AGENT, timeoutMs: 5_000 });
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({
      agentId: AGENT, requestedAgentId: AGENT, workspaceId: 'ws_x', status: 'WAITING_FOR_HUMAN', terminal: false,
      approvalId: APPROVAL, dashboardUrl: '/dashboard/approvals'
    });
    expect(waited.length).toBe(2);
  });

  it('reports the agent a continuation carried the work on to, once it is terminal', async () => {
    const successor = `agent_${'e'.repeat(24)}`;
    const done: AgentWaitView = { agentId: successor, workspaceId: 'ws_x', status: 'SUCCEEDED', settled: true, followed: [AGENT], terminalReasonCode: null };
    const { service, ownerId } = setup({ views: [done] });
    const result = await service.execute(ownerId, 'operation_wait', { agentId: AGENT, timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ agentId: successor, requestedAgentId: AGENT, workspaceId: 'ws_x', status: 'SUCCEEDED', terminal: true, followed: [AGENT] });
  });

  it('times out retryably while the agent still works', async () => {
    const { service, ownerId } = setup({ views: [running] });
    const result = await service.execute(ownerId, 'operation_wait', { agentId: AGENT, timeoutMs: 300 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(result.data).toMatchObject({ agentId: AGENT, status: 'RUNNING', terminal: false });
  });

  it('scopes the lookup to the calling principal', async () => {
    const { service, otherId } = setup({ views: [running] });
    await expect(service.execute(otherId, 'operation_wait', { agentId: AGENT, timeoutMs: 300 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('operation_wait targets', () => {
  it('refuses a mission as not supported on this instance', async () => {
    const { service, ownerId } = setup();
    await expect(service.execute(ownerId, 'operation_wait', { missionId: `msn_${'f'.repeat(24)}`, timeoutMs: 300 }))
      .rejects.toMatchObject({ code: 'NOT_SUPPORTED', message: 'missions are not available on this instance' });
  });

  it('needs exactly one target', async () => {
    const { service, ownerId } = setup();
    await expect(service.execute(ownerId, 'operation_wait', { timeoutMs: 300 })).rejects.toBeDefined();
    await expect(service.execute(ownerId, 'operation_wait', { approvalId: APPROVAL, agentId: AGENT, timeoutMs: 300 })).rejects.toBeDefined();
  });
});
