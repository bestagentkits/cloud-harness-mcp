import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { downgradeStateSchemaToV17, migratePrincipalSchema } from '../src/principal-store.js';
import { StateStore } from '../src/state-store.js';

const schemaVersion = (database: DatabaseSync) => (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
const columns = (database: DatabaseSync, table: string) =>
  (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
const repositoryKey = 'a'.repeat(64);

describe('state schema v18', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function open(): { store: StateStore; path: string } {
    const directory = mkdtempSync(join(tmpdir(), 'state-v18-'));
    directories.push(directory);
    const path = join(directory, 'state.sqlite');
    return { store: new StateStore(path), path };
  }

  function item(database: DatabaseSync, id: string) {
    return database.prepare('SELECT kind, scope, project_id, repository_key, source_memory_id, deleted_at FROM knowledge_items WHERE id = ?').get(id) as
      { kind: string; scope: string; project_id: string | null; repository_key: string | null; source_memory_id: string | null; deleted_at: number | null } | undefined;
  }

  /** The row schema v10 wrote for a legacy repository memory: a `kn_` id under a synthetic project. */
  function insertV10Copy(database: DatabaseSync, principalId: string, memoryId: string, title: string, deletedAt: number | null = null): string {
    const id = `kn_${memoryId.slice(4)}`;
    database.prepare(`
      INSERT INTO knowledge_items (id, principal_id, kind, scope, project_id, workspace_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
      VALUES (?, ?, 'memory', 'project', ?, NULL, ?, 'body', ?, NULL, NULL, 1, 1, 1, NULL, ?, '{}')
    `).run(id, principalId, `prj_imported_${repositoryKey.slice(0, 16)}`, title, 'c'.repeat(64), deletedAt);
    return id;
  }

  it('adds the repository key and source memory columns idempotently', () => {
    const { store } = open();
    try {
      expect(schemaVersion(store.database)).toBe(18);
      expect(columns(store.database, 'knowledge_items')).toEqual(expect.arrayContaining(['repository_key', 'source_memory_id']));
      migratePrincipalSchema(store.database);
      expect(schemaVersion(store.database)).toBe(18);
    } finally {
      store.close();
    }
  });

  it('links v10 memory copies to their source and moves repository copies to the repository scope', () => {
    const { store, path } = open();
    let copyId = '';
    let ownerCopyId = '';
    let memoryId = '';
    try {
      const principalId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
      const memory = store.createMemory({ principalId, scope: 'repository', repositoryKey, name: 'build steps', content: 'npm ci' });
      const ownerMemory = store.createMemory({ principalId, scope: 'owner', name: 'style', content: 'short' });
      memoryId = memory.id;
      downgradeStateSchemaToV17(store.database);
      expect(schemaVersion(store.database)).toBe(17);
      copyId = insertV10Copy(store.database, principalId, memory.id, 'build steps');
      ownerCopyId = `kn_${ownerMemory.id.slice(4)}`;
      store.database.prepare(`
        INSERT INTO knowledge_items (id, principal_id, kind, scope, project_id, workspace_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
        VALUES (?, ?, 'memory', 'owner', NULL, NULL, 'style', 'short', ?, NULL, NULL, 1, 1, 1, NULL, NULL, '{}')
      `).run(ownerCopyId, principalId, 'c'.repeat(64));
    } finally {
      store.close();
    }
    const reopened = new StateStore(path);
    try {
      expect(schemaVersion(reopened.database)).toBe(18);
      expect(item(reopened.database, copyId)).toMatchObject({ scope: 'repository', project_id: null, repository_key: repositoryKey, source_memory_id: memoryId });
      expect(item(reopened.database, ownerCopyId)).toMatchObject({ scope: 'owner', repository_key: null });
      expect(item(reopened.database, ownerCopyId)!.source_memory_id).toMatch(/^mem_/);
      expect(reopened.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it('refuses to downgrade while note, runbook or repository knowledge exists, and drops it only with consent', () => {
    const { store } = open();
    try {
      const principalId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
      const note = store.knowledge.createItem({ principalId, kind: 'note', scope: 'owner', title: 'accepted', content: 'a note' });
      const runbook = store.knowledge.createItem({ principalId, kind: 'runbook', scope: 'owner', title: 'deploy', content: 'steps' });
      const repository = store.knowledge.createItem({ principalId, kind: 'memory', scope: 'repository', repositoryKey, title: 'repo fact', content: 'fact' });
      const memory = store.knowledge.createItem({ principalId, kind: 'memory', scope: 'owner', title: 'kept', content: 'kept' });

      expect(() => downgradeStateSchemaToV17(store.database)).toThrow(/allowDataLoss required/);
      expect(schemaVersion(store.database)).toBe(18);
      expect(item(store.database, note.id)).toBeDefined();

      downgradeStateSchemaToV17(store.database, true);
      expect(schemaVersion(store.database)).toBe(17);
      expect(columns(store.database, 'knowledge_items')).not.toContain('repository_key');
      const v17Item = (id: string) => store.database.prepare('SELECT kind, scope FROM knowledge_items WHERE id = ?').get(id);
      for (const id of [note.id, runbook.id, repository.id]) expect(v17Item(id)).toBeUndefined();
      expect(v17Item(memory.id)).toEqual({ kind: 'memory', scope: 'owner' });
      expect(store.database.prepare('SELECT count(*) AS count FROM knowledge_tags WHERE item_id = ?').get(note.id)).toEqual({ count: 0 });
    } finally {
      store.close();
    }
  });

  it('returns memory copies in the repository scope to the synthetic project on downgrade', () => {
    const { store } = open();
    try {
      const principalId = store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' });
      const memory = store.createMemory({ principalId, scope: 'repository', repositoryKey, name: 'build steps', content: 'npm ci' });
      const copyId = `kn_${memory.id.slice(4)}`;
      store.database.prepare(`
        INSERT INTO knowledge_items (id, principal_id, kind, scope, project_id, workspace_id, repository_key, source_memory_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
        VALUES (?, ?, 'memory', 'repository', NULL, NULL, ?, ?, 'build steps', 'npm ci', ?, NULL, NULL, 1, 1, 1, NULL, NULL, '{}')
      `).run(copyId, principalId, repositoryKey, memory.id, 'c'.repeat(64));

      downgradeStateSchemaToV17(store.database);
      expect(schemaVersion(store.database)).toBe(17);
      const row = store.database.prepare('SELECT scope, project_id FROM knowledge_items WHERE id = ?').get(copyId);
      expect(row).toEqual({ scope: 'project', project_id: `prj_imported_${repositoryKey.slice(0, 16)}` });
    } finally {
      store.close();
    }
  });
});
