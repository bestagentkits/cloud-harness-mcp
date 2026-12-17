import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RunnerAgentsConfigSchema, type AgentRuntimeKind } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { downgradeStateSchemaToV16, downgradeStateSchemaToV18, migratePrincipalSchema } from '../src/principal-store.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

const schemaVersion = (database: DatabaseSync) => (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
const agentsSql = (database: DatabaseSync) => (database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'").get() as { sql: string }).sql;
const agentIndexes = (database: DatabaseSync) =>
  (database.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='agents' ORDER BY name").all() as Array<{ name: string; sql: string | null }>);
const limits = RunnerAgentsConfigSchema.parse({
  image: 'agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
  }]
}).limits;
const CODEX_AGENT = `agent_${'c'.repeat(24)}`;
const PI_AGENT = `agent_${'p'.repeat(24)}`;

describe('state schema v19', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function open(): { store: StateStore; path: string } {
    const directory = mkdtempSync(join(tmpdir(), 'state-v19-'));
    directories.push(directory);
    const path = join(directory, 'state.sqlite');
    return { store: new StateStore(path), path };
  }

  function seed(store: StateStore): { repository: AgentStateRepository; ownerId: string; workspaceId: string } {
    const ownerId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
    const now = Date.now();
    const record: WorkspaceRecord = {
      id: `ws_${'w'.repeat(24)}`, ownerId, idempotencyKey: 'workspace-key',
      repositoryUrl: 'https://github.com/example/repository.git', repositoryRef: null,
      containerName: 'executor', workspacePath: '/tmp/workspace', environmentId: null, status: 'ACTIVE', networkProfile: 'network-none',
      createdAt: now, lastActivityAt: now, expiresAt: now + 600_000, hardExpiresAt: now + 3_600_000,
      gitAuthorName: null, gitAuthorEmail: null, mutationLockedUntil: null, generation: 1, error: null
    };
    store.create(record);
    return { repository: new AgentStateRepository(store.database, limits), ownerId, workspaceId: record.id };
  }

  function reserve(ids: ReturnType<typeof seed>, agentId: string, runtime: AgentRuntimeKind): void {
    const now = Date.now();
    ids.repository.reserveSpawn({
      id: agentId, ownerId: ids.ownerId, workspaceId: ids.workspaceId, workspaceGeneration: 1, idempotencyKey: `spawn-${agentId}`,
      payloadHash: 'p'.repeat(64), promptHash: 'q'.repeat(64), profileId: 'default', proxyOperations: ['files_read'],
      budget: { ttlSeconds: 30, maxOutputBytes: 262_144, maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000 },
      containerName: `container-${agentId}`, networkName: `network-${agentId}`, gatewayLeaseId: `lease-${agentId}`,
      now, expiresAt: now + 30_000, runtime, session: {}
    });
  }

  it('accepts the managed CLI engines, keeps rejecting unknown ones, and is idempotent', () => {
    const { store } = open();
    try {
      expect(schemaVersion(store.database)).toBe(20);
      expect(agentsSql(store.database)).toContain("'codex', 'claude-code'");
      const indexes = agentIndexes(store.database);
      migratePrincipalSchema(store.database);
      expect(schemaVersion(store.database)).toBe(20);
      expect(agentIndexes(store.database)).toEqual(indexes);
      const ids = seed(store);
      reserve(ids, CODEX_AGENT, 'codex');
      reserve(ids, PI_AGENT, 'claude-code');
      expect(ids.repository.findAgent(ids.ownerId, ids.workspaceId, CODEX_AGENT)?.runtime).toBe('codex');
      expect(ids.repository.findAgent(ids.ownerId, ids.workspaceId, PI_AGENT)?.runtime).toBe('claude-code');
      expect(() => store.database.prepare("UPDATE agents SET runtime='bridge'").run()).toThrow();
    } finally {
      store.close();
    }
  });

  it('upgrades a v18 database by rebuilding agents with every row, index and child row intact', () => {
    const { store, path } = open();
    const ids = seed(store);
    reserve(ids, PI_AGENT, 'pi-durable');
    const indexes = agentIndexes(store.database);
    downgradeStateSchemaToV18(store.database);
    expect(schemaVersion(store.database)).toBe(18);
    expect(agentsSql(store.database)).not.toContain('codex');
    expect(() => store.database.prepare(`UPDATE agents SET runtime='codex' WHERE id='${PI_AGENT}'`).run()).toThrow();
    const childRows = (store.database.prepare('SELECT count(*) as count FROM agent_sessions').get() as { count: number }).count;
    store.close();
    const reopened = new StateStore(path);
    try {
      expect(schemaVersion(reopened.database)).toBe(20);
      expect(agentIndexes(reopened.database)).toEqual(indexes);
      expect((reopened.database.prepare('SELECT runtime FROM agents WHERE id=?').get(PI_AGENT) as { runtime: string }).runtime).toBe('pi-durable');
      expect((reopened.database.prepare('SELECT count(*) as count FROM agent_sessions').get() as { count: number }).count).toBe(childRows);
      expect(reopened.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      reopened.database.prepare(`UPDATE agents SET runtime='codex' WHERE id='${PI_AGENT}'`).run();
    } finally {
      reopened.close();
    }
  });

  it('refuses to downgrade while a managed CLI agent exists unless data loss is allowed, then keeps it as a default-engine record', () => {
    const { store } = open();
    try {
      const ids = seed(store);
      reserve(ids, CODEX_AGENT, 'codex');
      expect(() => downgradeStateSchemaToV18(store.database)).toThrow(/managed CLI runtime exist/);
      // A deeper downgrade refuses before stepping down from the head.
      expect(() => downgradeStateSchemaToV16(store.database)).toThrow(/managed CLI runtime exist/);
      expect(schemaVersion(store.database)).toBe(20);
      downgradeStateSchemaToV18(store.database, true);
      expect(schemaVersion(store.database)).toBe(18);
      expect((store.database.prepare('SELECT runtime FROM agents WHERE id=?').get(CODEX_AGENT) as { runtime: string }).runtime).toBe('pi-coding');
    } finally {
      store.close();
    }
  });
});
