import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RunnerAgentsConfigSchema } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { agentSessionId } from '../src/agent-session-identity.js';
import { downgradeStateSchemaToV18, downgradeStateSchemaToV19, downgradeStateSchemaToV20, migratePrincipalSchema } from '../src/principal-store.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

const schemaVersion = (database: DatabaseSync) => (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
const hasSessionColumn = (database: DatabaseSync, table = 'agent_tombstones') => (database.prepare(`SELECT count(*) AS count FROM pragma_table_info('${table}') WHERE name='session_id'`).get() as { count: number }).count === 1;
const limits = RunnerAgentsConfigSchema.parse({
  image: 'agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
  }]
}).limits;
const AGENT = `agent_${'s'.repeat(24)}`;
const WORKSPACE = `ws_${'w'.repeat(24)}`;

describe('state schema v21', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function open(): { store: StateStore; path: string } {
    const directory = mkdtempSync(join(tmpdir(), 'state-v21-'));
    directories.push(directory);
    const path = join(directory, 'state.sqlite');
    return { store: new StateStore(path), path };
  }

  /** A closed workspace whose one finished agent is compacted into a tombstone. */
  function compactOne(store: StateStore): { repository: AgentStateRepository; ownerId: string } {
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
    const repository = new AgentStateRepository(store.database, limits);
    repository.reserveSpawn({
      id: AGENT, ownerId, workspaceId: WORKSPACE, workspaceGeneration: 1, idempotencyKey: 'spawn-key',
      payloadHash: 'p'.repeat(64), promptHash: 'q'.repeat(64), profileId: 'default', proxyOperations: ['files_read'],
      budget: { ttlSeconds: 30, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
      containerName: `container-${AGENT}`, networkName: `network-${AGENT}`, gatewayLeaseId: `lease-${AGENT}`,
      now, expiresAt: now + 30_000, runtime: 'pi-coding'
    });
    store.database.prepare("UPDATE agents SET status='SUCCEEDED', terminal_at=? WHERE id=?").run(now - limits.retentionSeconds * 1_000 - 1_000, AGENT);
    store.updateFenced(WORKSPACE, 1, ['ACTIVE'], { status: 'CLOSED' });
    expect(repository.compactClosedWorkspace(ownerId, WORKSPACE, 1, now)).toBe(1);
    return { repository, ownerId };
  }

  it('creates the tombstone session column and keeps the session of a compacted agent', () => {
    const { store } = open();
    try {
      expect(schemaVersion(store.database)).toBe(21);
      expect(hasSessionColumn(store.database)).toBe(true);
      expect(hasSessionColumn(store.database, 'agents')).toBe(true);
      const { repository, ownerId } = compactOne(store);
      expect(repository.findTombstone(ownerId, WORKSPACE, AGENT)?.sessionId).toBe(agentSessionId(ownerId, AGENT));
      migratePrincipalSchema(store.database);
      expect(schemaVersion(store.database)).toBe(21);
    } finally {
      store.close();
    }
  });

  it('backfills a known root on upgrade and leaves an agent whose root may be gone without a session', () => {
    const { store, path } = open();
    const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
    const now = Date.now();
    const workspace = (id: string, status: 'ACTIVE'): WorkspaceRecord => ({
      id, ownerId, idempotencyKey: `key-${id}`,
      repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
      containerName: `executor-${id}`, workspacePath: '/tmp/workspace', environmentId: null, status, networkProfile: 'network-none',
      createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
      gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
    });
    const open1 = `ws_${'a'.repeat(24)}`;
    const closed = `ws_${'c'.repeat(24)}`;
    try {
      store.create(workspace(open1, 'ACTIVE'));
      store.create(workspace(closed, 'ACTIVE'));
      const repository = new AgentStateRepository(store.database, limits);
      const spawn = (id: string, workspaceId: string) => repository.reserveSpawn({
        id, ownerId, workspaceId, workspaceGeneration: 1, idempotencyKey: `spawn-${id}`,
        payloadHash: 'p'.repeat(64), promptHash: 'q'.repeat(64), profileId: 'default', proxyOperations: ['files_read'],
        budget: { ttlSeconds: 30, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
        containerName: `container-${id}`, networkName: `network-${id}`, gatewayLeaseId: `lease-${id}`,
        now, expiresAt: now + 30_000, runtime: 'pi-coding'
      });
      const root = `agent_${'r'.repeat(24)}`;
      const continued = `agent_${'n'.repeat(24)}`;
      const lost = `agent_${'l'.repeat(24)}`;
      spawn(root, open1);
      spawn(continued, open1);
      spawn(lost, closed);
      store.updateFenced(closed, 1, ['ACTIVE'], { status: 'CLOSED' });
      // A v20 continuation records its root only in its session row.
      store.database.prepare(`INSERT INTO agent_sessions (agent_id, owner_id, workspace_id, workspace_generation, root_agent_id, continued_from, head_sha256, state, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?, 'h', 'SEALED', 1, 1)`).run(continued, ownerId, open1, root, root);
      downgradeStateSchemaToV20(store.database);
      // A database that never had v21 stored no session at all.
      store.database.exec('UPDATE agents SET session_id=NULL');
    } finally {
      store.close();
    }
    const reopened = new StateStore(path);
    try {
      const repository = new AgentStateRepository(reopened.database, limits);
      const session = (workspaceId: string, id: string) => repository.findAgent(ownerId, workspaceId, id)?.sessionId;
      expect(session(open1, `agent_${'r'.repeat(24)}`)).toBe(agentSessionId(ownerId, `agent_${'r'.repeat(24)}`));
      expect(session(open1, `agent_${'n'.repeat(24)}`)).toBe(agentSessionId(ownerId, `agent_${'r'.repeat(24)}`));
      expect(session(closed, `agent_${'l'.repeat(24)}`)).toBeNull();
    } finally {
      reopened.close();
    }
  });

  it('downgrades to v20 and upgrades again without losing a session that can no longer be derived', () => {
    const { store, path } = open();
    const continued = `agent_${'k'.repeat(24)}`;
    const root = `agent_${'q'.repeat(24)}`;
    let ownerId = '';
    try {
      ({ ownerId } = compactOne(store));
      // A continuation in a closed workspace: its session row is gone, only its stored ID names the root.
      const other = `ws_${'o'.repeat(24)}`;
      const now = Date.now();
      store.create({
        id: other, ownerId, idempotencyKey: 'other-key', repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
        containerName: 'executor-other', workspacePath: '/tmp/workspace', environmentId: null, status: 'ACTIVE', networkProfile: 'network-none',
        createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
        gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
      });
      new AgentStateRepository(store.database, limits).reserveSpawn({
        id: continued, ownerId, workspaceId: other, workspaceGeneration: 1, idempotencyKey: 'spawn-continued',
        payloadHash: 'p'.repeat(64), promptHash: 'q'.repeat(64), profileId: 'default', proxyOperations: ['files_read'],
        budget: { ttlSeconds: 30, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
        containerName: `container-${continued}`, networkName: `network-${continued}`, gatewayLeaseId: `lease-${continued}`,
        now, expiresAt: now + 30_000, runtime: 'pi-coding'
      });
      store.database.prepare('UPDATE agents SET session_id=? WHERE id=?').run(agentSessionId(ownerId, root), continued);
      store.updateFenced(other, 1, ['ACTIVE'], { status: 'CLOSED' });

      downgradeStateSchemaToV20(store.database);
      expect(schemaVersion(store.database)).toBe(20);
      expect(() => downgradeStateSchemaToV20(store.database)).toThrow(/must be version 21/u);
    } finally {
      store.close();
    }
    const reopened = new StateStore(path);
    try {
      expect(schemaVersion(reopened.database)).toBe(21);
      const repository = new AgentStateRepository(reopened.database, limits);
      expect(repository.findTombstone(ownerId, WORKSPACE, AGENT)?.sessionId).toBe(agentSessionId(ownerId, AGENT));
      expect(repository.findAgent(ownerId, `ws_${'o'.repeat(24)}`, continued)?.sessionId).toBe(agentSessionId(ownerId, root));
    } finally {
      reopened.close();
    }
  });

  it('steps deeper downgrades down through v20', () => {
    const { store } = open();
    try {
      downgradeStateSchemaToV19(store.database);
      expect(schemaVersion(store.database)).toBe(19);
    } finally {
      store.close();
    }
    const { store: other } = open();
    try {
      downgradeStateSchemaToV18(other.database);
      expect(schemaVersion(other.database)).toBe(18);
    } finally {
      other.close();
    }
  });
});
