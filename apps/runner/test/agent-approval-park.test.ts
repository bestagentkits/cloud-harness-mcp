import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentProxyOperationSchema,
  BROKERED_ONLY_PROXY_OPERATIONS,
  RunnerAgentsConfigSchema,
  type GlobalExecutionPolicy,
  type RunnerPrincipalSelector,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { CodingActionBroker, type AgentToolRequest } from '../src/agent-governance/action-broker.js';
import { AgentParkStore } from '../src/agent-governance/agent-park.js';
import { AgentApprovalService, type AgentApprovalExpiry } from '../src/agent-governance/approval-service.js';
import type { AgentApprovalRecord } from '../src/agent-governance/approval-store.js';
import { AgentManager, type AgentApprovalParkPort, type AgentToolExecutor } from '../src/agent-manager.js';
import type { AgentGatewayControl, AgentLeaseGrant, AgentLeaseRevocation } from '../src/agent-gateway-control.js';
import type { AgentLaunchSpec, AgentLauncher, AgentRuntimeProcess } from '../src/agent-launcher.js';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import type { AgentRuntimeRegistry } from '../src/agent-runtime-registry.js';
import { narrowableRegistry } from './support/synthetic-runtime-adapter.js';
import { ApprovalRememberService } from '../src/approval-feed/approval-remember.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { ModelSpendLedger } from '../src/model-spend-ledger.js';
import { initializeNotificationSchema } from '../src/notifications/notification-schema.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, createPolicyService, VERIFY_COMMAND } from './support/coding-policy.js';
import { disableNotifications, enableNotifications } from './support/notification-fixtures.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const T0 = Date.parse('2026-12-01T00:00:00Z');

/** Tests need the owner's approval; everything else of the coding loop is allowed. */
const TESTS_NEED_APPROVAL: GlobalExecutionPolicy = {
  ...CODING_GLOBAL_POLICY,
  preset: 'safe-coding',
  defaults: { ...CODING_GLOBAL_POLICY.defaults, test: { effect: 'require_approval', delegable: false } }
};

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => enableNotifications([]));
afterEach(async () => {
  disableNotifications();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function brokerSetup(options: { approvalsEnabled?: boolean } = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  initializeNotificationSchema(database);
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner);
  policies.saveGlobal(TESTS_NEED_APPROVAL);
  const clock = { now: T0 };
  let approvalsEnabled = options.approvalsEnabled ?? true;
  let workspaceGeneration = 1;
  const broker = new CodingActionBroker({
    database,
    enabled: () => true,
    policies: policies.service,
    presets: { isEnabled: true, boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId) },
    workspaces: { generation: () => workspaceGeneration, repositoryCount: () => 1, repository: () => 'acme/widgets', project: () => ({ state: 'active', projectId: CODING_PROJECT }) },
    now: () => clock.now
  });
  const audits: string[] = [];
  const decisions: Array<{ approvalId: string; state: string; expiry: AgentApprovalExpiry | null }> = [];
  const approvals = new AgentApprovalService({
    database,
    enabled: () => approvalsEnabled,
    ttlSeconds: () => 3_600,
    resolvePrincipal: (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'),
    workflows: { wait: () => false, resume: () => false, fail: () => false },
    workspaceGeneration: () => workspaceGeneration,
    audit: (_database, _principal, action) => { audits.push(action); },
    now: () => clock.now
  });
  approvals.onAgentDecision((record: AgentApprovalRecord, expiry) => decisions.push({ approvalId: record.approvalId, state: record.state, expiry }));
  broker.useAgentApprovals({
    enabled: () => approvals.enabled,
    lift: (principalId, rootAgentId, stepKey, digest) => approvals.liftForAgent(principalId, rootAgentId, stepKey, digest),
    request: (input) => {
      const record = approvals.requestForAgent(input);
      return record ? { approvalId: record.approvalId } : null;
    }
  });
  const agentId = `agent_${'a'.repeat(24)}`;
  database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(agentId, OWNER);
  const binding = broker.admitInteractive({ ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, preset: 'safe-coding' });
  const tool = (toolInput: Record<string, unknown>, overrides: Partial<AgentToolRequest> = {}): AgentToolRequest => ({
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId, agentGeneration: 1, rootAgentId: agentId,
    requestId: `req-${Math.random()}`, operation: 'exec_run', toolInput,
    usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 }, signal: new AbortController().signal, ...overrides
  });
  const run = () => database.prepare('SELECT state, agent_id, approval_id, waiting_since, paused_ms, error_code FROM interactive_coding_runs WHERE id = ?')
    .get(binding.workflowId) as { state: string; agent_id: string; approval_id: string | null; waiting_since: number | null; paused_ms: number; error_code: string | null };
  return {
    database, broker, approvals, clock, audits, decisions, agentId, binding, tool, run,
    setApprovalsEnabled: (value: boolean) => { approvalsEnabled = value; },
    setWorkspaceGeneration: (value: number) => { workspaceGeneration = value; }
  };
}

const ok = async (): Promise<RunnerResponse> => ({ ok: true, message: 'done', data: { exitCode: 0 }, truncated: false });
const heldApproval = (result: RunnerResponse) => (result.data as { approvalId?: string; alternativeHint: { code: string; approvalId?: string } });

describe('owner approvals of held agent tool calls', () => {
  it('asks the owner once for a held call and runs the identical call once after an approve', async () => {
    const context = brokerSetup();
    const inner = vi.fn(ok);
    const held = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), inner);
    expect(held.ok).toBe(false);
    expect(held.message).toMatch(/ACTION_REQUIRES_APPROVAL/u);
    const { approvalId, alternativeHint } = heldApproval(held);
    expect(approvalId).toMatch(/^apv_[a-f0-9]{32}$/u);
    expect(alternativeHint).toMatchObject({ code: 'wait_for_approval', approvalId, dashboardUrl: '/dashboard/approvals' });
    expect(context.approvals.store.get(approvalId!)).toMatchObject({ state: 'PENDING', subjectKind: 'agent', agentId: context.agentId });
    expect(context.audits).toContain('agent.approval.requested');
    // Asking again while it waits names the same approval instead of opening a second one.
    expect(heldApproval(await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), inner)).approvalId).toBe(approvalId);
    expect(inner).not.toHaveBeenCalled();

    const pending = context.approvals.store.get(approvalId!)!;
    context.approvals.decideFromFeed(OWNER, approvalId!, 'approve', pending.descriptorDigest);
    expect(context.decisions).toEqual([{ approvalId, state: 'APPROVED', expiry: null }]);
    const ran = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), inner);
    expect(ran.ok).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(context.approvals.store.get(approvalId!)).toMatchObject({ state: 'CONSUMED' });
    // Single use: the next identical call is held again under a new approval.
    const again = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), inner);
    expect(heldApproval(again).approvalId).toMatch(/^apv_/u);
    expect(heldApproval(again).approvalId).not.toBe(approvalId);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('refuses a call whose payload differs from the approved one as stale and runs nothing', async () => {
    const context = brokerSetup();
    const inner = vi.fn(ok);
    const { approvalId } = heldApproval(await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), inner));
    context.approvals.decideFromFeed(OWNER, approvalId!, 'approve', context.approvals.store.get(approvalId!)!.descriptorDigest);
    // The same described action with a different tool payload is not what the owner approved.
    const stale = await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND, note: 'changed' }), inner);
    expect(stale.message).toMatch(/APPROVAL_STALE/u);
    expect(heldApproval(stale).approvalId).toBe(approvalId);
    expect(inner).not.toHaveBeenCalled();
    expect(context.approvals.store.get(approvalId!)!.state).not.toBe('APPROVED');
    expect(context.audits).toContain('agent.approval.stale');
  });

  it('never asks for or lifts a denied action', async () => {
    const context = brokerSetup();
    const inner = vi.fn(ok);
    const denied = await context.broker.executeAgentTool(context.tool({ command: 'node scripts/deploy.mjs' }), inner);
    expect(denied.message).toMatch(/ACTION_DENIED/u);
    expect(heldApproval(denied).approvalId).toBeUndefined();
    expect(heldApproval(denied).alternativeHint.code).toBe('not_available');
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM agent_action_approvals').get()).toEqual({ count: 0 });
    expect(inner).not.toHaveBeenCalled();
  });

  it('only refuses a held call while agent approvals are off or the call names no lineage', async () => {
    const off = brokerSetup({ approvalsEnabled: false });
    const result = await off.broker.executeAgentTool(off.tool({ command: VERIFY_COMMAND }), vi.fn(ok));
    expect(result.message).toMatch(/ACTION_REQUIRES_APPROVAL/u);
    expect(heldApproval(result)).toMatchObject({ alternativeHint: { code: 'not_available' } });
    expect(heldApproval(result).approvalId).toBeUndefined();
    const unrooted = brokerSetup();
    const plain = await unrooted.broker.executeAgentTool(unrooted.tool({ command: VERIFY_COMMAND }, { rootAgentId: undefined }), vi.fn(ok));
    expect(heldApproval(plain).approvalId).toBeUndefined();
  });

  it('reports a deny, an expiry and a recreated workspace to the parked agent', async () => {
    const context = brokerSetup();
    const ask = async (command: Record<string, unknown>) => heldApproval(await context.broker.executeAgentTool(context.tool(command), vi.fn(ok))).approvalId!;
    const denied = await ask({ command: VERIFY_COMMAND });
    context.approvals.decideFromFeed(OWNER, denied, 'deny', context.approvals.store.get(denied)!.descriptorDigest);
    expect(context.decisions.at(-1)).toEqual({ approvalId: denied, state: 'DENIED', expiry: null });

    const stale = await ask({ command: VERIFY_COMMAND });
    context.setWorkspaceGeneration(2);
    context.approvals.sweep();
    expect(context.decisions.at(-1)).toEqual({ approvalId: stale, state: 'EXPIRED', expiry: 'APPROVAL_STALE' });
    context.setWorkspaceGeneration(1);

    const expired = await ask({ command: VERIFY_COMMAND });
    expect(expired).not.toBe(denied);
    context.clock.now += 3_600_001;
    context.approvals.sweep();
    expect(context.approvals.store.get(expired)!.state).toBe('EXPIRED');
    expect(context.decisions.at(-1)).toEqual({ approvalId: expired, state: 'EXPIRED', expiry: 'APPROVAL_EXPIRED' });
  });

  it('holds, resumes onto the continuation and fails an interactive run waiting for a human', async () => {
    const context = brokerSetup();
    const { approvalId } = heldApproval(await context.broker.executeAgentTool(context.tool({ command: VERIFY_COMMAND }), vi.fn(ok)));
    expect(context.broker.holdInteractiveRun(OWNER, WORKSPACE, context.agentId, 1, approvalId!)).toBe(true);
    expect(context.run()).toMatchObject({ state: 'WAITING_FOR_HUMAN', approval_id: approvalId, waiting_since: T0 });
    expect(context.broker.holdInteractiveRun(OWNER, WORKSPACE, context.agentId, 1, approvalId!)).toBe(false);
    context.clock.now += 90_000;
    const successor = `agent_${'b'.repeat(24)}`;
    expect(context.broker.resumeInteractiveRun(OWNER, WORKSPACE, context.agentId, 1, successor, 1)).toBe(true);
    expect(context.run()).toMatchObject({ state: 'RUNNING', agent_id: successor, waiting_since: null, paused_ms: 90_000 });
    // The continuation's tools are governed by the same run and pinned policy.
    expect(context.broker.governedRun(OWNER, WORKSPACE, successor, 1)).toMatchObject({ runId: context.binding.workflowId, state: 'RUNNING' });
    expect(context.broker.holdInteractiveRun(OWNER, WORKSPACE, successor, 1, approvalId!)).toBe(true);
    expect(context.broker.failInteractiveRun(OWNER, WORKSPACE, successor, 1, 'APPROVAL_DENIED')).toBe(true);
    expect(context.run()).toMatchObject({ state: 'FAILED', error_code: 'APPROVAL_DENIED' });
  });
});

describe('agent park records', () => {
  it('moves through compare-and-set transitions and keeps the workspace only until the deadline', () => {
    const database = new DatabaseSync(':memory:');
    databases.push(database);
    const parks = new AgentParkStore(database);
    const agentId = `agent_${'p'.repeat(24)}`;
    const approvalId = `apv_${'1'.repeat(32)}`;
    parks.park({ agentId, ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, rootAgentId: agentId, approvalId, remainingTtlMs: 120_500.7, expiresAt: T0 + 1_000 }, T0);
    expect(parks.get(agentId)).toMatchObject({ state: 'PARKED', remainingTtlMs: 120_500, continuedBy: null, errorCode: null });
    expect(parks.byApproval(approvalId)?.agentId).toBe(agentId);
    expect(parks.hasOpen(OWNER, WORKSPACE, T0)).toBe(true);
    expect(parks.hasOpen(OWNER, WORKSPACE, T0 + 1_000)).toBe(false);
    expect(parks.continued(agentId, 'agent_x', T0)).toBe(false);
    expect(parks.claimResume(agentId, T0)).toBe(true);
    expect(parks.claimResume(agentId, T0)).toBe(false);
    expect(parks.openInWorkspace(OWNER, WORKSPACE)).toHaveLength(1);
    expect(parks.continued(agentId, `agent_${'s'.repeat(24)}`, T0 + 1)).toBe(true);
    expect(parks.fail(agentId, 'APPROVAL_DENIED', T0 + 2)).toBe(false);
    expect(parks.cancel(agentId, T0 + 2)).toBe(false);
    expect(parks.open(10)).toEqual([]);
    expect(parks.deleteSettledInWorkspace(OWNER, WORKSPACE)).toBe(1);
    expect(parks.get(agentId)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
// The agent manager parks a preset agent on a held call and continues it after an approve.

const ALL_OPERATIONS = AgentProxyOperationSchema.options.filter((operation) => !(BROKERED_ONLY_PROXY_OPERATIONS as readonly string[]).includes(operation));
const agentsConfig = (approvalParkEnabled = true) => RunnerAgentsConfigSchema.parse({
  image: 'cloud-harness-agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  sessionPersistenceEnabled: true,
  approvalParkEnabled,
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000,
    maxProxyOperations: ALL_OPERATIONS
  }],
  limits: { minTtlSeconds: 30, maxTtlSeconds: 3_600 }
});

class FakeGateway implements AgentGatewayControl {
  readonly revoked: string[] = [];
  async issue(input: Omit<AgentLeaseGrant, 'lease' | 'gatewayBootId'>): Promise<AgentLeaseGrant> {
    return { ...input, lease: `bearer_${'x'.repeat(48)}` };
  }
  async revokeAndDrain(leaseId: string): Promise<AgentLeaseRevocation | void> {
    this.revoked.push(leaseId);
  }
  async cancelAndDrain(): Promise<void> {}
}

class FakeLauncher implements AgentLauncher {
  readonly launches: AgentLaunchSpec[] = [];
  readonly cleanups: string[] = [];
  readonly outputs: PassThrough[] = [];
  readonly #records: Array<Array<Record<string, unknown>>> = [];
  async reconcile(): Promise<void> {}
  async launch(spec: AgentLaunchSpec): Promise<AgentRuntimeProcess> {
    this.launches.push(spec);
    const input = new PassThrough();
    const output = new PassThrough();
    const records: Array<Record<string, unknown>> = [];
    let buffered = '';
    input.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) if (line) records.push(JSON.parse(line) as Record<string, unknown>);
    });
    this.#records.push(records);
    this.outputs.push(output);
    const process = { stdin: input, stdout: output, stderr: new PassThrough() } as unknown as ChildProcessWithoutNullStreams;
    return { process, exited: Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>().promise };
  }
  async cleanup(spec: Pick<AgentLaunchSpec, 'containerName' | 'networkName'>): Promise<void> {
    this.cleanups.push(spec.containerName);
  }
  async inspect(): Promise<{ container: boolean; network: boolean }> {
    return { container: false, network: false };
  }
  received(index: number): Array<Record<string, unknown>> {
    return this.#records[index] ?? [];
  }
  emit(index: number, record: Record<string, unknown>): void {
    this.outputs[index]!.write(`${JSON.stringify(record)}\n`);
  }
}

const APPROVAL = `apv_${'7'.repeat(32)}`;

type ManagerWiring = { executor: AgentToolExecutor; port: AgentApprovalParkPort };

function managerSetup(options: { approvalParkEnabled?: boolean; parkable?: boolean; wire?: (store: StateStore) => ManagerWiring; runtimes?: AgentRuntimeRegistry } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-approval-park-'));
  directories.push(directory);
  const store = new StateStore(join(directory, 'state.db'));
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
  const now = Date.now();
  const record: WorkspaceRecord = {
    id: WORKSPACE, ownerId, idempotencyKey: 'workspace-key',
    repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
    containerName: 'executor', workspacePath: '/tmp/workspace', environmentId: null, status: 'ACTIVE', networkProfile: 'network-none',
    createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
    gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
  };
  store.create(record);
  // The executor answers like the broker does for a held call: refused, naming the pending approval.
  const calls: Array<{ requestId: string; rootAgentId: string | undefined }> = [];
  const executor: AgentToolExecutor = async ({ requestId, rootAgentId, toolInput }) => {
    calls.push({ requestId, rootAgentId });
    if (toolInput.path !== 'held.txt') return { ok: true, message: 'done', data: { written: true }, truncated: false };
    return {
      ok: false, message: 'ACTION_REQUIRES_APPROVAL: POLICY_DEFAULT',
      data: { approvalId: APPROVAL, alternativeHint: { code: 'wait_for_approval', summary: 'wait', approvalId: APPROVAL, dashboardUrl: '/dashboard/approvals' } },
      error: { code: 'FORBIDDEN', message: 'ACTION_REQUIRES_APPROVAL: POLICY_DEFAULT', retryable: false }, truncated: false
    };
  };
  const approval = { state: 'PENDING', expiresAt: now + 3_600_000 };
  const port = {
    held: [] as string[], resumed: [] as Array<{ from: string; to: string }>, failed: [] as Array<{ agentId: string; code: string }>, expired: [] as string[],
    parkable: () => options.parkable ?? true,
    holdRun: (_o: string, _w: string, agentId: string) => { port.held.push(agentId); return true; },
    resumeRun: (_o: string, _w: string, agentId: string, _g: number, successorId: string) => { port.resumed.push({ from: agentId, to: successorId }); return true; },
    failRun: (_o: string, _w: string, agentId: string, _g: number, code: string) => { port.failed.push({ agentId, code }); },
    approval: (approvalId: string) => (approvalId === APPROVAL ? approval : undefined),
    expireApproval: (approvalId: string, code: string) => { port.expired.push(`${approvalId}:${code}`); approval.state = 'EXPIRED'; }
  } satisfies AgentApprovalParkPort & Record<string, unknown>;
  const wired = options.wire?.(store);
  const repository = new AgentStateRepository(store.database, agentsConfig().limits, store.instanceId());
  const launcher = new FakeLauncher();
  const gateway = new FakeGateway();
  const manager = new AgentManager(agentsConfig(options.approvalParkEnabled ?? true), store, {
    repository, launcher, gateway, toolExecutor: wired?.executor ?? executor, approvalPark: wired?.port ?? port,
    spendLedger: new ModelSpendLedger(store.database, { log: vi.fn() }),
    ...(options.runtimes ? { runtimes: options.runtimes } : {})
  });
  cleanups.push(async () => { store.close(); });
  cleanups.push(async () => await manager.stop());
  const status = async (agentId: string) => (await manager.dispatch(ownerId, record, 'agent_status', { workspaceId: WORKSPACE, agentId })).data as Record<string, unknown>;
  return { store, record, ownerId, manager, repository, launcher, gateway, port, approval, calls, status };
}

type ManagerContext = ReturnType<typeof managerSetup>;

async function spawnHeld(context: ManagerContext): Promise<string> {
  const { manager, record, repository, launcher } = context;
  const response = await manager.dispatch(record.ownerId, record, 'agent_spawn', {
    workspaceId: WORKSPACE, prompt: 'run the tests', idempotencyKey: 'park-key', profileId: 'default',
    proxyOperations: ALL_OPERATIONS, ttlSeconds: 300, maxOutputBytes: 262_144,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000
  });
  const agentId = (response.data as { agentId: string }).agentId;
  await vi.waitFor(() => expect(repository.findAgent(record.ownerId, WORKSPACE, agentId)?.status).toBe('RUNNING'));
  launcher.emit(0, { type: 'session_message', seq: 0, message: { role: 'user', content: [{ type: 'text', text: 'run the tests' }], timestamp: 1 } });
  launcher.emit(0, {
    type: 'session_message', seq: 1,
    message: { role: 'assistant', stopReason: 'toolUse', timestamp: 2, content: [{ type: 'toolCall', id: 'toolu_held', name: 'files_write', arguments: { path: 'held.txt', content: 'x' } }] }
  });
  await vi.waitFor(() => expect(repository.findSession(agentId)?.messageCount).toBe(2));
  launcher.emit(0, { type: 'tool_request', requestId: 'toolu_held', toolCallId: 'toolu_held', operation: 'files_write', input: { path: 'held.txt', content: 'x' } });
  return agentId;
}

describe('parking an agent on an owner approval', () => {
  it('parks the agent, releasing its runtime and lease while the workspace stays, and shows it waiting', async () => {
    const context = managerSetup();
    const agentId = await spawnHeld(context);
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('CANCELLED'));
    // The held call reached the executor with the agent's lineage root, and the model saw the refusal.
    expect(context.calls).toEqual([{ requestId: 'toolu_held', rootAgentId: agentId }]);
    expect(context.launcher.received(0).some((item) => item.type === 'tool_result' && item.requestId === 'toolu_held' && item.isError === true)).toBe(true);
    expect(context.port.held).toEqual([agentId]);
    expect(context.launcher.cleanups).toHaveLength(1);
    expect(context.gateway.revoked).toHaveLength(1);
    expect(context.store.byOwnerAndId(context.ownerId, WORKSPACE)?.status).toBe('ACTIVE');
    expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(true);
    expect(context.manager.hasActiveAgents(context.ownerId, WORKSPACE)).toBe(false);
    expect(await context.status(agentId)).toMatchObject({ status: 'WAITING_FOR_HUMAN', pendingApprovalId: APPROVAL, terminalAt: null, terminalReasonCode: null });
    const listed = await context.manager.dispatch(context.ownerId, context.record, 'agent_list', { workspaceId: WORKSPACE, status: 'WAITING_FOR_HUMAN' });
    expect((listed.data as { agents: Array<{ agentId: string }> }).agents.map((agent) => agent.agentId)).toEqual([agentId]);
  });

  it('continues the parked agent once after an approve, with its remaining budget and the same run', async () => {
    const context = managerSetup();
    const agentId = await spawnHeld(context);
    await vi.waitFor(() => expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(true));
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('CANCELLED'));
    context.approval.state = 'APPROVED';
    await Promise.all([
      context.manager.onApprovalSettled(APPROVAL, 'APPROVED', null),
      context.manager.onApprovalSettled(APPROVAL, 'APPROVED', null)
    ]);
    await context.manager.onApprovalSettled(APPROVAL, 'APPROVED', null);
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(2));
    expect(context.port.resumed).toHaveLength(1);
    const successorId = context.port.resumed[0]!.to;
    expect(context.port.resumed[0]!.from).toBe(agentId);
    const successor = context.repository.findAgent(context.ownerId, WORKSPACE, successorId)!;
    expect(successor.idempotencyKey).toBe(`approval-resume:${APPROVAL}`);
    expect(successor.budget.ttlSeconds).toBeLessThanOrEqual(300);
    expect(successor.budget.ttlSeconds).toBeGreaterThanOrEqual(30);
    expect(context.repository.findSession(successorId)?.continuedFrom).toBe(agentId);
    const start = await vi.waitFor(() => {
      const found = context.launcher.received(1).find((item) => item.type === 'start') as { prompt?: string } | undefined;
      expect(found).toBeDefined();
      return found!;
    });
    expect(JSON.stringify(start)).toContain(`approval ${APPROVAL}`);
    expect(await context.status(agentId)).toMatchObject({ status: 'CONTINUED', continuedBy: successorId });
    expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(false);
  });

  it('fails the park as stale and launches no continuation when the engine refuses the resumed spawn', async () => {
    const engines = narrowableRegistry(true);
    const context = managerSetup({ runtimes: engines.runtimes });
    const agentId = await spawnHeld(context);
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('CANCELLED'));
    await vi.waitFor(() => expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(true));
    engines.narrow(['files_read']);
    context.approval.state = 'APPROVED';
    await context.manager.onApprovalSettled(APPROVAL, 'APPROVED', null);
    await vi.waitFor(() => expect(context.port.failed).toEqual([{ agentId, code: 'APPROVAL_STALE' }]));
    expect(context.port.resumed).toEqual([]);
    expect(context.launcher.launches).toHaveLength(1);
    expect(context.repository.findByIdempotency(context.ownerId, WORKSPACE, `approval-resume:${APPROVAL}`)).toBeUndefined();
  });

  it('reports a parked agent to operation_wait, then follows its continuation to the agent doing the work', async () => {
    const context = managerSetup();
    const agentId = await spawnHeld(context);
    await vi.waitFor(() => expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(true));
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('CANCELLED'));
    expect(context.manager.waitView(context.ownerId, agentId)).toMatchObject({
      agentId, workspaceId: WORKSPACE, status: 'WAITING_FOR_HUMAN', settled: true, followed: [], pendingApprovalId: APPROVAL
    });
    // Another principal never sees the agent.
    const other = context.store.resolvePrincipal({ kind: 'owner', ownerId: 'someone-else' });
    expect(() => context.manager.waitView(other, agentId)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    context.approval.state = 'APPROVED';
    await context.manager.onApprovalSettled(APPROVAL, 'APPROVED', null);
    await vi.waitFor(() => expect(context.port.resumed).toHaveLength(1));
    const successorId = context.port.resumed[0]!.to;
    await vi.waitFor(() => expect(context.manager.waitView(context.ownerId, agentId)).toMatchObject({ agentId: successorId, followed: [agentId] }));
    expect(context.manager.waitView(context.ownerId, agentId).settled).toBe(false);
  });

  it('fails a denied park and its run, and cancels a parked agent with its approval', async () => {
    const denied = managerSetup();
    const deniedId = await spawnHeld(denied);
    await vi.waitFor(() => expect(denied.repository.findAgent(denied.ownerId, WORKSPACE, deniedId)?.status).toBe('CANCELLED'));
    await vi.waitFor(() => expect(denied.manager.hasParkedAgents(denied.ownerId, WORKSPACE)).toBe(true));
    await denied.manager.onApprovalSettled(APPROVAL, 'DENIED', null);
    expect(await denied.status(deniedId)).toMatchObject({ status: 'FAILED', terminalReasonCode: 'APPROVAL_DENIED' });
    expect(denied.port.failed).toEqual([{ agentId: deniedId, code: 'APPROVAL_DENIED' }]);
    expect(denied.launcher.launches).toHaveLength(1);

    const cancelled = managerSetup();
    const cancelledId = await spawnHeld(cancelled);
    await vi.waitFor(() => expect(cancelled.manager.hasParkedAgents(cancelled.ownerId, WORKSPACE)).toBe(true));
    await vi.waitFor(() => expect(cancelled.repository.findAgent(cancelled.ownerId, WORKSPACE, cancelledId)?.status).toBe('CANCELLED'));
    const response = await cancelled.manager.dispatch(cancelled.ownerId, cancelled.record, 'agent_cancel', { workspaceId: WORKSPACE, agentId: cancelledId });
    expect(response.data).toMatchObject({ status: 'CANCELLED', affectedAgentIds: [cancelledId], receipts: [{ agentId: cancelledId, state: 'APPLIED' }] });
    // A repeated cancel returns the same receipt instead of an empty list or a second one.
    const again = await cancelled.manager.dispatch(cancelled.ownerId, cancelled.record, 'agent_cancel', { workspaceId: WORKSPACE, agentId: cancelledId });
    expect(again.data).toMatchObject({ receipts: [{ agentId: cancelledId, state: 'APPLIED' }] });
    expect(cancelled.port.expired).toEqual([`${APPROVAL}:AGENT_CANCELLED`]);
    expect(cancelled.port.failed).toEqual([{ agentId: cancelledId, code: 'CODING_AGENT_CANCELLED' }]);
    expect(await cancelled.status(cancelledId)).toMatchObject({ status: 'CANCELLED' });
    // A late approve no longer continues a cancelled agent.
    await cancelled.manager.onApprovalSettled(APPROVAL, 'APPROVED', null);
    expect(cancelled.launcher.launches).toHaveLength(1);
  });

  it('fails an open park as stale when its workspace closes', async () => {
    const context = managerSetup();
    const agentId = await spawnHeld(context);
    await vi.waitFor(() => expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(true));
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('CANCELLED'));
    await context.manager.stopWorkspace(context.ownerId, WORKSPACE, 'workspace closed');
    expect(context.port.expired).toEqual([`${APPROVAL}:APPROVAL_STALE`]);
    expect(context.port.failed).toEqual([{ agentId, code: 'APPROVAL_STALE' }]);
    expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(false);
  });

  it('does not park with the kill switch off or outside an interactive run; the agent keeps running', async () => {
    for (const options of [{ approvalParkEnabled: false }, { parkable: false }]) {
      const context = managerSetup(options);
      const agentId = await spawnHeld(context);
      await vi.waitFor(() => expect(context.launcher.received(0).some((item) => item.type === 'tool_result' && item.requestId === 'toolu_held')).toBe(true));
      expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('RUNNING');
      expect(context.port.held).toEqual([]);
      expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(false);
    }
  });
});

/** Tests need approval by default, and the owner delegated that default to project rules. */
const TESTS_NEED_DELEGABLE_APPROVAL: GlobalExecutionPolicy = {
  ...CODING_GLOBAL_POLICY,
  preset: 'safe-coding',
  defaults: { ...CODING_GLOBAL_POLICY.defaults, test: { effect: 'require_approval', delegable: true } }
};

/**
 * The runner's own wiring on one state database: the broker gates the agent's tool calls, the approval
 * service records and decides them, its listener drives the manager's park and resume (as the runner's
 * entry point does), and Approve & Remember writes the rule and decides the approval in one savepoint.
 * The agent's held write is brokered as the verify command so the real gate holds it.
 */
function rememberWiring(store: StateStore) {
  initializeAutomationSchema(store.database);
  initializeNotificationSchema(store.database);
  const resolvePrincipal = (selector: RunnerPrincipalSelector) => store.resolvePrincipal(selector);
  const principal = store.resolvePrincipal(owner);
  const policies = createPolicyService(store.database, resolvePrincipal, owner);
  policies.saveGlobal(TESTS_NEED_DELEGABLE_APPROVAL);
  const broker = new CodingActionBroker({
    database: store.database,
    enabled: () => true,
    policies: policies.service,
    presets: { isEnabled: true, boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId) },
    workspaces: { generation: () => 1, repositoryCount: () => 1, repository: () => 'acme/widgets', project: () => ({ state: 'active', projectId: CODING_PROJECT }) }
  });
  const approvals = new AgentApprovalService({
    database: store.database, enabled: () => true, ttlSeconds: () => 3_600, resolvePrincipal,
    workflows: { wait: () => false, resume: () => false, fail: () => false },
    workspaceGeneration: () => 1
  });
  broker.useAgentApprovals({
    enabled: () => approvals.enabled,
    lift: (principalId, rootAgentId, stepKey, digest) => approvals.liftForAgent(principalId, rootAgentId, stepKey, digest),
    request: (input) => {
      const record = approvals.requestForAgent(input);
      return record ? { approvalId: record.approvalId } : null;
    }
  });
  const remember = new ApprovalRememberService({
    policies: policies.service,
    approvals: {
      get: (approvalId) => approvals.store.get(approvalId),
      approve: (principalId, approvalId, digest) => approvals.decideFromFeed(principalId, approvalId, 'approve', digest),
      consume: (approvalId) => approvals.consumeAgentApproval(approvalId)
    },
    runs: broker
  });
  const ran: string[] = [];
  const admitted = new Set<string>();
  const executor: AgentToolExecutor = async (request) => {
    if (request.toolInput.path !== 'held.txt') return { ok: true, message: 'done', data: { written: true }, truncated: false };
    if (!admitted.has(request.agentId) && request.rootAgentId === request.agentId) {
      admitted.add(request.agentId);
      broker.admitInteractive({ ownerId: request.ownerId, workspaceId: request.workspaceId, workspaceGeneration: 1, agentId: request.agentId, agentGeneration: 1, preset: 'safe-coding' });
    }
    return await broker.executeAgentTool({ ...request, operation: 'exec_run', toolInput: { command: VERIFY_COMMAND } }, async () => {
      ran.push(request.agentId);
      return { ok: true, message: 'done', data: { exitCode: 0 }, truncated: false };
    });
  };
  const port: AgentApprovalParkPort = {
    parkable: () => true,
    holdRun: (ownerId, workspaceId, agentId, generation, approvalId) => broker.holdInteractiveRun(ownerId, workspaceId, agentId, generation, approvalId),
    resumeRun: (ownerId, workspaceId, agentId, generation, successorId, successorGeneration) =>
      broker.resumeInteractiveRun(ownerId, workspaceId, agentId, generation, successorId, successorGeneration),
    failRun: (ownerId, workspaceId, agentId, generation, code) => { broker.failInteractiveRun(ownerId, workspaceId, agentId, generation, code); },
    approval: (approvalId) => {
      const record = approvals.store.get(approvalId);
      return record ? { state: record.state, expiresAt: record.expiresAt } : undefined;
    },
    expireApproval: (approvalId, code) => approvals.expireAgentApproval(approvalId, code)
  };
  return { wiring: { executor, port }, approvals, remember, policies, principal, ran };
}

describe('Approve & Remember on a parked agent', () => {
  it('continues the parked agent after the remembered decision commits, and its retried call runs under the rule', async () => {
    let wired: ReturnType<typeof rememberWiring> | undefined;
    const context = managerSetup({ wire: (store) => (wired = rememberWiring(store)).wiring });
    const { approvals, remember, principal, ran } = wired!;
    const settled: Array<{ state: string; inTransaction: boolean }> = [];
    approvals.onAgentDecision((record, expiry) => {
      settled.push({ state: record.state, inTransaction: context.store.database.isTransaction });
      void context.manager.onApprovalSettled(record.approvalId, record.state, expiry);
    });
    const agentId = await spawnHeld(context);
    await vi.waitFor(() => expect(context.manager.hasParkedAgents(context.ownerId, WORKSPACE)).toBe(true));
    await vi.waitFor(() => expect(context.repository.findAgent(context.ownerId, WORKSPACE, agentId)?.status).toBe('CANCELLED'));
    const [pending] = approvals.store.list(principal, { state: 'PENDING', limit: 10 });
    expect(pending?.gate.reasonCode).toBe('RULE_REQUIRE_APPROVAL');
    expect(remember.rememberable(pending!)).toBe(true);

    const shown = remember.preview(principal, { approvalId: pending!.approvalId } as Parameters<typeof remember.preview>[1]);
    remember.decide(principal, { approvalId: pending!.approvalId } as Parameters<typeof remember.decide>[1], pending!.descriptorDigest,
      { expectedVersion: shown.expectedVersion, weakeningDigest: shown.weakeningDigest });
    // The rule replaces the approval, which is used up in the same write and can never lift a call again.
    expect(approvals.store.get(pending!.approvalId)?.state).toBe('CONSUMED');
    // The decision reaches the manager only after the savepoint committed, never inside it.
    expect(settled).toEqual([]);
    await vi.waitFor(() => expect(settled).toEqual([{ state: 'CONSUMED', inTransaction: false }]));
    await vi.waitFor(() => expect(context.launcher.launches).toHaveLength(2));
    const status = await context.status(agentId);
    expect(status).toMatchObject({ status: 'CONTINUED' });
    const successorId = status.continuedBy as string;

    // The continuation retries the held call: the remembered rule lets it through without an approval.
    context.launcher.emit(1, { type: 'tool_request', requestId: 'toolu_retry', toolCallId: 'toolu_retry', operation: 'files_write', input: { path: 'held.txt', content: 'x' } });
    await vi.waitFor(() => expect(ran).toEqual([successorId]));
    expect(approvals.store.list(principal, { state: 'PENDING', limit: 10 })).toEqual([]);
  });
});

// Keeps the digest helper the approvals bind to stable: sha256 over the gate fingerprint and the payload hash.
describe('agent action digest', () => {
  it('binds the described action and the exact payload', async () => {
    const { agentActionDigest } = await import('../src/agent-governance/approval-store.js');
    const expected = createHash('sha256').update(`${'a'.repeat(64)}:${'b'.repeat(64)}`).digest('hex');
    expect(agentActionDigest('a'.repeat(64), 'b'.repeat(64))).toBe(expected);
    expect(agentActionDigest('a'.repeat(64), 'c'.repeat(64))).not.toBe(expected);
  });
});
