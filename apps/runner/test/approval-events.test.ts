import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentActionDescriptorSchema,
  ApprovalDecidedPayloadSchema,
  ApprovalRequestedPayloadSchema,
  type AgentActionDescriptorInput,
  type GlobalExecutionPolicy,
  type RunnerPrincipalSelector
} from '@cloud-harness/contracts';
import { CodingActionStore } from '../src/agent-governance/action-store.js';
import { AgentApprovalService, type ApprovalWorkflowPort } from '../src/agent-governance/approval-service.js';
import { recordActivationRequest, resolveActivationRequests } from '../src/approval-feed/activation-requests.js';
import { emitReauthorizationRequested, reauthorizationItemId } from '../src/approval-feed/reauthorization.js';
import { withEventSavepoint } from '../src/event-outbox.js';
import { GitHubUserAuthorizationStore } from '../src/github-user-authorization-store.js';
import { McpOAuthStore } from '../src/mcp-oauth-store.js';
import { MetadataStore } from '../src/metadata-store.js';
import { PackageStore, type CreatePackagePlanInput } from '../src/package-store.js';
import { SecretKeyring } from '../src/secret-keyring.js';
import { StateStore } from '../src/state-store.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, CODING_REPOSITORY, createPolicyService, insertCodingWorkflow } from './support/coding-policy.js';
import { pair } from './github-user-fixtures.js';
import { disableNotifications, enableNotifications } from './support/notification-fixtures.js';

const REQUESTED = 'cloudharness.approval.requested';
const DECIDED = 'cloudharness.approval.decided';
const SECRET_COMMAND = 'sudo env API_TOKEN=sk-live-eventsecret0123456789 apt-get install curl';
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const FAR_FUTURE = 9_000_000_000_000_000;

const roots: string[] = [];
const closers: (() => void)[] = [];
beforeEach(() => enableNotifications([]));
afterEach(() => {
  disableNotifications();
  for (const close of closers.splice(0)) { try { close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type OutboxRow = { name: string; payload_json: string };

function open() {
  const root = mkdtempSync(join(tmpdir(), 'cloud-harness-approval-events-'));
  roots.push(root);
  const path = join(root, 'state.db');
  const store = new StateStore(path);
  closers.push(() => store.close());
  const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
  const otherId = store.resolvePrincipal({ kind: 'owner', ownerId: 'other' });
  return { root, path, store, database: store.database, ownerId, otherId };
}

let subscriptionSequence = 0;
/** Subscribes the principal to both approval events, never expiring within the test. */
function subscribe(database: DatabaseSync, ownerId: string, names: readonly string[] = [REQUESTED, DECIDED]): void {
  for (const name of names) {
    subscriptionSequence += 1;
    database.prepare(`INSERT INTO event_subscriptions (id, owner_id, name, arguments_json, url, state, secret_generation,
      secret_json, expires_at, created_at, updated_at) VALUES (?, ?, ?, '{}', 'https://hooks.example.com/x', 'ACTIVE', 1, '{}', ?, 0, 0)`)
      .run(`sub_${subscriptionSequence.toString(16).padStart(32, '0')}`, ownerId, name, FAR_FUTURE);
  }
}

function outbox(database: DatabaseSync): { name: string; payload: Record<string, unknown> }[] {
  return (database.prepare('SELECT name, payload_json FROM event_outbox ORDER BY rowid').all() as OutboxRow[])
    .map((row) => ({ name: row.name, payload: JSON.parse(row.payload_json) as Record<string, unknown> }));
}

/** Every payload matches its contract and never carries a command, digest or title. */
function expectRedacted(events: ReturnType<typeof outbox>): void {
  for (const event of events) {
    const schema = event.name === REQUESTED ? ApprovalRequestedPayloadSchema : ApprovalDecidedPayloadSchema;
    expect(() => schema.parse(event.payload)).not.toThrow();
  }
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain('sk-live-eventsecret');
  expect(serialized).not.toContain('apt-get');
  expect(serialized).not.toMatch(/digest|summary|title|command/i);
}

describe('approval events', () => {
  it('announces a privilege grant request and its decision once each, without the command', () => {
    const { store, database, ownerId } = open();
    subscribe(database, ownerId);
    const approved = store.createPrivilegeGrant({ ownerId, workspaceId: WORKSPACE, command: SECRET_COMMAND });
    store.approvePrivilegeGrant(ownerId, approved.id);
    const rejected = store.createPrivilegeGrant({ ownerId, workspaceId: WORKSPACE, command: SECRET_COMMAND });
    store.rejectPrivilegeGrant(ownerId, rejected.id);
    const events = outbox(database);
    expect(events.map((event) => [event.name, event.payload.approvalId, event.payload.state])).toEqual([
      [REQUESTED, approved.id, 'PENDING'], [DECIDED, approved.id, 'APPROVED'], [REQUESTED, rejected.id, 'PENDING'], [DECIDED, rejected.id, 'DENIED']
    ]);
    expect(events[0]!.payload).toMatchObject({ kind: 'privilege_grant', subject: { type: 'workspace', id: WORKSPACE }, workspaceId: WORKSPACE, dashboardUrl: '/dashboard/approvals' });
    expectRedacted(events);
  });

  it('writes nothing without a matching subscription, and nothing for another principal\'s subscription', () => {
    const { store, database, ownerId, otherId } = open();
    subscribe(database, otherId);
    subscribe(database, ownerId, ['cloudharness.task.completed']);
    const grant = store.createPrivilegeGrant({ ownerId, workspaceId: WORKSPACE, command: SECRET_COMMAND });
    store.approvePrivilegeGrant(ownerId, grant.id);
    expect(outbox(database)).toEqual([]);
  });

  it('rolls an event back with the transition that carried it', () => {
    const { store, database, ownerId } = open();
    subscribe(database, ownerId);
    expect(() => withEventSavepoint(database, () => {
      store.createPrivilegeGrant({ ownerId, workspaceId: WORKSPACE, command: SECRET_COMMAND });
      throw new Error('the surrounding change failed');
    })).toThrow(/surrounding change failed/);
    expect(database.prepare('SELECT COUNT(*) AS count FROM privilege_grants').get()).toEqual({ count: 0 });
    expect(outbox(database)).toEqual([]);
  });

  it('announces a package plan waiting on the owner, its decision and its expiry, but not a policy-approved plan', () => {
    const { database, ownerId } = open();
    subscribe(database, ownerId);
    const packages = new PackageStore(database);
    const now = 1_800_000_000_000;
    const input = (name: string, approvalMode: CreatePackagePlanInput['approvalMode'] = 'required'): CreatePackagePlanInput => ({
      ownerId, scope: 'owner', workspaceId: null, ecosystem: 'npm', packageName: name, version: '1.0.0', requestedSpec: 'latest',
      lockText: '{"lockfileVersion":3}', approvalMode, now,
      content: {
        source: { registry: 'https://registry.npmjs.org/', resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz` },
        integrity: 'sha512-abc', dependencyCount: 1, sizeEstimateBytes: 4_096, binaries: [name], conflicts: [], lifecycleScripts: false,
        runtime: { imageId: 'sha256:executor-image-one', node: 'v24.11.0', npm: '11.6.0', uv: null, python: null }
      }
    });
    packages.createPlan(input('chm-policy', 'none'));
    expect(outbox(database)).toEqual([]);
    const approved = packages.createPlan(input('chm-approved'));
    packages.approvePlan({ ownerId, planId: approved.id, planDigest: approved.digest, decidedBy: ownerId, now });
    const rejected = packages.createPlan(input('chm-rejected'));
    packages.rejectPlan({ ownerId, planId: rejected.id, decidedBy: ownerId, now });
    const expiring = packages.createPlan(input('chm-expiring'));
    packages.expirePlans(expiring.expiresAt);
    const events = outbox(database);
    expect(events.map((event) => [event.name, event.payload.approvalId, event.payload.state])).toEqual([
      [REQUESTED, approved.id, 'PENDING'], [DECIDED, approved.id, 'APPROVED'],
      [REQUESTED, rejected.id, 'PENDING'], [DECIDED, rejected.id, 'DENIED'],
      [REQUESTED, expiring.id, 'PENDING'], [DECIDED, expiring.id, 'EXPIRED']
    ]);
    expect(events[0]!.payload).toMatchObject({ kind: 'package_plan', workspaceId: null, dashboardUrl: '/dashboard/approvals' });
    expectRedacted(events);
  });

  it('announces an agent action approval request, its decision and an expiry', () => {
    const { database, ownerId } = open();
    subscribe(database, ownerId);
    const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: 'owner' };
    const resolve = () => ownerId;
    const policy: GlobalExecutionPolicy = {
      ...CODING_GLOBAL_POLICY,
      defaults: { ...CODING_GLOBAL_POLICY.defaults, publish_branch: { effect: 'require_approval', delegable: false } }
    };
    const policies = createPolicyService(database, resolve, owner);
    policies.saveGlobal(policy);
    let clock = Date.now();
    const workflows: ApprovalWorkflowPort = {
      wait: (id, approvalId, generation, at) => Number(database.prepare(`UPDATE automation_workflows SET state = 'WAITING_FOR_HUMAN', approval_id = ?,
        approval_generation = ?, waiting_since = ? WHERE id = ? AND state = 'RUNNING'`).run(approvalId, generation, at, id).changes) === 1,
      resume: (id, approvalId) => Number(database.prepare(`UPDATE automation_workflows SET state = 'RUNNING', waiting_since = NULL
        WHERE id = ? AND state = 'WAITING_FOR_HUMAN' AND approval_id = ?`).run(id, approvalId).changes) === 1,
      fail: (id, code) => Number(database.prepare(`UPDATE automation_workflows SET state = 'FAILED', error_code = ? WHERE id = ? AND state = 'WAITING_FOR_HUMAN'`)
        .run(code, id).changes) === 1
    };
    const approvals = new AgentApprovalService({
      database, enabled: () => true, ttlSeconds: () => 3_600, resolvePrincipal: resolve, workflows, now: () => clock
    });
    const request = (workflowId: string) => {
      insertCodingWorkflow(database, { id: workflowId, ownerId, workspaceId: WORKSPACE, codingPhase: 'PUSH', agentId: 'agent_1', agentGeneration: 1 });
      const push: AgentActionDescriptorInput = { version: 1, actionClass: 'publish_branch', repository: CODING_REPOSITORY, branch: `agent/${workflowId.slice(-8)}` };
      const descriptor = AgentActionDescriptorSchema.parse(push);
      const decision = policies.service.evaluate(ownerId, CODING_PROJECT, descriptor, { usage: {} });
      const record = new CodingActionStore(database).record({
        principalId: ownerId, workflowId, workspaceId: WORKSPACE, agentId: 'agent_1', agentGeneration: 1, idempotencyKey: `automation:${workflowId}:push`,
        origin: 'runner', step: 'push', descriptor, projectId: CODING_PROJECT, decision, state: 'REJECTED'
      }).record;
      const approval = approvals.request({
        principalId: ownerId, workflowId, record, decision, generation: 1, repository: CODING_REPOSITORY,
        diff: { artifactId: null, files: 1, additions: 1, deletions: 0 }, contentDigest: 'c'.repeat(64), expiresAt: clock + 3_600_000, trace: null
      })!;
      return { approval, decision };
    };
    const decided = request(`wfl_${'1'.repeat(32)}`);
    approvals.decideFromFeed(ownerId, decided.approval.approvalId, 'approve', decided.decision.inputFingerprint);
    const expiring = request(`wfl_${'2'.repeat(32)}`);
    clock += 3_600_001;
    approvals.sweep();
    const events = outbox(database);
    expect(events.map((event) => [event.name, event.payload.approvalId, event.payload.state])).toEqual([
      [REQUESTED, decided.approval.approvalId, 'PENDING'], [DECIDED, decided.approval.approvalId, 'APPROVED'],
      [REQUESTED, expiring.approval.approvalId, 'PENDING'], [DECIDED, expiring.approval.approvalId, 'EXPIRED']
    ]);
    expect(events[0]!.payload).toMatchObject({ kind: 'agent_action', subject: { type: 'workflow', id: `wfl_${'1'.repeat(32)}` }, workspaceId: null });
    expectRedacted(events);
  });

  it('announces an activation request once and its resolution once', () => {
    const { database, ownerId } = open();
    subscribe(database, ownerId);
    const subject = { principalId: ownerId, subjectType: 'model_profile' as const, subjectId: 'coding' };
    const request = recordActivationRequest(database, { ...subject, subjectName: 'Coding' }, 1_000);
    // A replayed disabled save reuses the open request and announces nothing new.
    recordActivationRequest(database, { ...subject, subjectName: 'Coding' }, 2_000);
    resolveActivationRequests(database, subject, 3_000);
    resolveActivationRequests(database, subject, 4_000);
    const events = outbox(database);
    expect(events.map((event) => [event.name, event.payload.approvalId, event.payload.state])).toEqual([
      [REQUESTED, request.requestId, 'PENDING'], [DECIDED, request.requestId, 'RESOLVED']
    ]);
    expect(events[0]!.payload).toMatchObject({ kind: 'activation', subject: { type: 'model_profile', id: 'coding' }, dashboardUrl: '/dashboard/models' });
    expectRedacted(events);
  });

  it('announces each break of a connection as its own request', () => {
    const { database, ownerId } = open();
    subscribe(database, ownerId);
    emitReauthorizationRequested(database, ownerId, { type: 'mcp', serverId: 'srv_linear' }, 1_000);
    emitReauthorizationRequested(database, ownerId, { type: 'mcp', serverId: 'srv_linear' }, 1_000);
    emitReauthorizationRequested(database, ownerId, { type: 'mcp', serverId: 'srv_linear' }, 2_000);
    const events = outbox(database);
    const id = reauthorizationItemId(ownerId, { type: 'mcp', serverId: 'srv_linear' });
    expect(events.map((event) => [event.name, event.payload.approvalId])).toEqual([[REQUESTED, id], [REQUESTED, id]]);
    expect(events[0]!.payload).toMatchObject({ kind: 'reauthorization', subject: { type: 'mcp_connection', id: 'srv_linear' }, dashboardUrl: '/dashboard/mcp-servers' });
    expectRedacted(events);
  });

  it('announces an MCP OAuth grant that needs reauthorization and a revoked GitHub authorization', () => {
    const { path, database, ownerId } = open();
    subscribe(database, ownerId);
    const keyring = new SecretKeyring(1, [{ version: 1, key: randomBytes(32) }]);
    const metadata = new MetadataStore(path, keyring);
    closers.push(() => metadata.close());
    let clock = 1_800_000_000_000;
    const oauth = new McpOAuthStore(metadata.database, keyring, () => clock);
    const server = metadata.mcpGateway.createServer(ownerId, {
      name: 'oauth-server', transport: 'streamable-http', endpoint: 'https://mcp.example.com/mcp', headers: [], permissionDefault: 'allow', enabled: true
    }, 0)!;
    oauth.saveGrant(ownerId, server.id, {
      expectedGeneration: 0, issuer: 'https://as.example.com', registrationMode: 'cimd', grantedScopes: 'read', requestedScopes: 'read',
      expiresAt: null, refreshed: false, blob: '{"tokens":{"access_token":"super-secret-token"}}'
    });
    expect(oauth.markGrant(ownerId, server.id, 'reauthorization_required', 'refresh failed')).toBe(true);
    clock += 1_000;
    // Already broken: a second failure is not a new request.
    oauth.markGrant(ownerId, server.id, 'reauthorization_required', 'refresh failed again');

    const github = new GitHubUserAuthorizationStore(metadata.database, keyring, () => clock);
    github.connect(ownerId, { ...pair(clock, 'one'), githubUserId: '789', login: 'alice' });
    expect(github.markRevoked(ownerId, 1, 'bad_refresh_token')).toMatchObject({ status: 'revoked' });

    const events = outbox(database);
    expect(events.map((event) => [event.name, event.payload.approvalId])).toEqual([
      [REQUESTED, reauthorizationItemId(ownerId, { type: 'mcp', serverId: server.id })],
      [REQUESTED, reauthorizationItemId(ownerId, { type: 'github_user' })]
    ]);
    expect(JSON.stringify(events)).not.toMatch(/super-secret-token|ghu_|ghr_|refresh failed/);
    expectRedacted(events);
  });
});
