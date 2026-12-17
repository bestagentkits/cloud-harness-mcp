import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { RunnerAgentsConfigSchema, type AgentRuntimeKind } from '@cloud-harness/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentStateRepository } from '../src/agent-state-repository.js';
import { downgradeStateSchemaToV18, downgradeStateSchemaToV19, migratePrincipalSchema } from '../src/principal-store.js';
import { StateStore, type WorkspaceRecord } from '../src/state-store.js';

const schemaVersion = (database: DatabaseSync) => (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
const limits = RunnerAgentsConfigSchema.parse({
  image: 'agent:test',
  gatewayUrl: 'http://model-gateway:3210',
  profiles: [{
    id: 'default', displayName: 'Default', provider: 'test', model: 'test/model',
    inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1,
    maxInputTokens: 10_000, maxOutputTokens: 2_000, maxCostMicros: 1_000_000, maxProxyOperations: ['files_read']
  }]
}).limits;
const PI_AGENT = `agent_${'p'.repeat(24)}`;

describe('state schema v20', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function open(): { store: StateStore; path: string } {
    const directory = mkdtempSync(join(tmpdir(), 'state-v20-'));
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

  const messagesSql = (database: DatabaseSync) => (database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_messages'").get() as { sql: string }).sql;
  function message(database: DatabaseSync, ids: ReturnType<typeof seed>, key: string, mode: string, state: string, requestId: string | null): void {
    database.prepare(`INSERT INTO agent_messages (owner_id, workspace_id, agent_id, agent_generation, runner_epoch, idempotency_key, payload_hash, mode, state, created_at, updated_at, error, request_id)
      VALUES (?, ?, ?, 1, 1, ?, 'h', ?, ?, 1, 1, NULL, ?)`).run(ids.ownerId, ids.workspaceId, PI_AGENT, key, mode, state, requestId);
  }
  const rows = (database: DatabaseSync) => database.prepare('SELECT idempotency_key AS key, mode, state FROM agent_messages ORDER BY idempotency_key').all();

  it('accepts the engine receipt states, cancel receipts and a request id, and refuses anything else', () => {
    const { store } = open();
    try {
      expect(schemaVersion(store.database)).toBe(21);
      const ids = seed(store);
      reserve(ids, PI_AGENT, 'pi-coding');
      for (const state of ['RESERVED', 'SENT', 'ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'UNKNOWN']) message(store.database, ids, `key-${state}`, 'steer', state, `cmd-${state}`);
      message(store.database, ids, '#cancel:1', 'cancel', 'APPLIED', 'cmd-cancel');
      expect(() => message(store.database, ids, 'key-bad-state', 'steer', 'DELIVERED', null)).toThrow(/CHECK constraint/u);
      expect(() => message(store.database, ids, 'key-bad-mode', 'pause', 'SENT', null)).toThrow(/CHECK constraint/u);
      migratePrincipalSchema(store.database);
      expect(schemaVersion(store.database)).toBe(21);
    } finally {
      store.close();
    }
  });

  it('downgrades to v19 by mapping engine states to SENT and dropping cancel receipts, then upgrades again with every row', () => {
    const { store, path } = open();
    try {
      const ids = seed(store);
      reserve(ids, PI_AGENT, 'pi-coding');
      message(store.database, ids, 'key-acked', 'steer', 'ACKNOWLEDGED', 'cmd-a');
      message(store.database, ids, 'key-applied', 'followUp', 'APPLIED', 'cmd-b');
      message(store.database, ids, 'key-unknown', 'steer', 'UNKNOWN', 'cmd-c');
      message(store.database, ids, '#cancel:1', 'cancel', 'SENT', 'cmd-d');
      downgradeStateSchemaToV19(store.database);
      expect(schemaVersion(store.database)).toBe(19);
      expect(messagesSql(store.database)).not.toContain('ACKNOWLEDGED');
      expect(messagesSql(store.database)).not.toContain('request_id');
      expect(rows(store.database)).toEqual([
        { key: 'key-acked', mode: 'steer', state: 'SENT' },
        { key: 'key-applied', mode: 'followUp', state: 'SENT' },
        { key: 'key-unknown', mode: 'steer', state: 'UNKNOWN' }
      ]);
      expect(store.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      store.close();
    }
    const reopened = new StateStore(path);
    try {
      expect(schemaVersion(reopened.database)).toBe(21);
      expect(messagesSql(reopened.database)).toContain('ACKNOWLEDGED');
      expect(reopened.database.prepare('SELECT count(*) AS count FROM agent_messages WHERE request_id IS NULL').get()).toEqual({ count: 3 });
    } finally {
      reopened.close();
    }
  });

  it('steps a deeper downgrade down from v20 through v19', () => {
    const { store } = open();
    try {
      downgradeStateSchemaToV18(store.database);
      expect(schemaVersion(store.database)).toBe(18);
    } finally {
      store.close();
    }
  });
});
