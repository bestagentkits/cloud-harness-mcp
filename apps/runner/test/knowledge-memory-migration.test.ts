import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { knowledgeIdForMemory, type MemoryMirrorCleaner } from '../src/knowledge-store.js';
import { StateStore } from '../src/state-store.js';

const repositoryKey = 'b'.repeat(64);
const otherRepositoryKey = 'c'.repeat(64);
const SECRET = 'synthetic-secret-value-0123456789';
const cleaner: MemoryMirrorCleaner = () => (text) => text.split(SECRET).join('[REDACTED]');

describe('knowledge kinds, repository scope and the memory migration', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function open(): { store: StateStore; principalId: string; otherPrincipalId: string } {
    const directory = mkdtempSync(join(tmpdir(), 'knowledge-migration-'));
    directories.push(directory);
    const store = new StateStore(join(directory, 'state.sqlite'));
    return {
      store,
      principalId: store.resolvePrincipal({ kind: 'owner', ownerId: 'owner' }),
      otherPrincipalId: store.resolvePrincipal({ kind: 'owner', ownerId: 'someone-else' })
    };
  }

  it('lets note and runbook titles repeat while memory titles stay unique', () => {
    const { store, principalId } = open();
    try {
      const first = store.knowledge.createItem({ principalId, kind: 'note', scope: 'owner', title: 'Use pnpm', content: 'one' });
      const second = store.knowledge.createItem({ principalId, kind: 'note', scope: 'owner', title: 'Use pnpm', content: 'two' });
      const runbook = store.knowledge.createItem({ principalId, kind: 'runbook', scope: 'owner', title: 'Use pnpm', content: 'steps' });
      expect([first.kind, second.kind, runbook.kind]).toEqual(['note', 'note', 'runbook']);
      store.knowledge.createItem({ principalId, kind: 'memory', scope: 'owner', title: 'Use pnpm', content: 'fact' });
      expect(() => store.knowledge.createItem({ principalId, kind: 'memory', scope: 'owner', title: 'Use pnpm', content: 'again' })).toThrow();
      expect(store.knowledge.listItems({ principalId, kind: 'runbook' }).items.map((item) => item.id)).toEqual([runbook.id]);
    } finally {
      store.close();
    }
  });

  it('scopes repository items by key and keeps them private to their principal', () => {
    const { store, principalId, otherPrincipalId } = open();
    try {
      expect(() => store.knowledge.createItem({ principalId, kind: 'runbook', scope: 'repository', title: 'no key', content: 'x' })).toThrow();
      const mine = store.knowledge.createItem({ principalId, kind: 'runbook', scope: 'repository', repositoryKey, title: 'Release', content: 'steps' });
      store.knowledge.createItem({ principalId, kind: 'runbook', scope: 'repository', repositoryKey: otherRepositoryKey, title: 'Release', content: 'other repo' });
      const owner = store.knowledge.createItem({ principalId, kind: 'note', scope: 'owner', title: 'Owner note', content: 'x' });
      expect(mine.repositoryKey).toBe(repositoryKey);

      const listed = store.knowledge.listItems({ principalId, repositoryKey }).items.map((item) => item.id).sort();
      expect(listed).toEqual([mine.id, owner.id].sort());
      expect(store.knowledge.readItem({ principalId: otherPrincipalId, id: mine.id })).toBeNull();
      expect(store.knowledge.listItems({ principalId: otherPrincipalId }).items).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('previews without writing, copies redacted memories once and never touches the source', () => {
    const { store, principalId } = open();
    try {
      const memory = store.createMemory({ principalId, scope: 'owner', name: 'deploy', content: `token ${SECRET}`, tags: ['ops', 'Not A Tag!'] });
      const repository = store.createMemory({ principalId, scope: 'repository', repositoryKey, name: 'build', content: 'npm ci' });

      const preview = store.knowledge.migrateMemories({ principalId, dryRun: true, limit: 100, cleaner });
      expect(preview).toMatchObject({ dryRun: true, scanned: 2, copied: 2, redacted: 1, pendingBefore: 2, conflicts: [] });
      expect(store.knowledge.readItem({ principalId, id: knowledgeIdForMemory(memory.id) })).toBeNull();

      const run = store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 100, cleaner });
      expect(run).toMatchObject({ dryRun: false, scanned: 2, copied: 2, redacted: 1, pendingBefore: 2 });
      const copy = store.knowledge.readItem({ principalId, id: knowledgeIdForMemory(memory.id) })!;
      expect(copy.content).toBe('token [REDACTED]');
      expect(copy.content).not.toContain(SECRET);
      expect(copy).toMatchObject({ kind: 'memory', scope: 'owner', sourceMemoryId: memory.id, tags: ['ops'] });
      const repositoryCopy = store.knowledge.readItem({ principalId, id: knowledgeIdForMemory(repository.id) })!;
      expect(repositoryCopy).toMatchObject({ scope: 'repository', repositoryKey, sourceMemoryId: repository.id });

      const source = store.database.prepare('SELECT content, deleted_at FROM memories WHERE id = ?').get(memory.id);
      expect(source).toEqual({ content: `token ${SECRET}`, deleted_at: null });

      const again = store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 100, cleaner });
      expect(again).toMatchObject({ scanned: 2, copied: 0, updated: 0, unchanged: 2, pendingBefore: 0 });
    } finally {
      store.close();
    }
  });

  it('reports title conflicts by id and reason, keeps owner-deleted copies deleted, and pages with a cursor', () => {
    const { store, principalId } = open();
    try {
      store.knowledge.createItem({ principalId, kind: 'memory', scope: 'owner', title: 'taken', content: 'hand-written' });
      const clash = store.createMemory({ principalId, scope: 'owner', name: 'taken', content: `secret ${SECRET}` });
      const deleted = store.createMemory({ principalId, scope: 'owner', name: 'gone', content: 'x' });
      store.createMemory({ principalId, scope: 'owner', name: 'third', content: 'y' });

      const first = store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 2, cleaner });
      expect(first.scanned).toBe(2);
      expect(first.nextCursor).toBeDefined();
      const second = store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 2, cursor: first.nextCursor, cleaner });
      expect(second.scanned).toBe(1);
      expect(second.nextCursor).toBeUndefined();
      const conflicts = [...first.conflicts, ...second.conflicts];
      expect(conflicts).toEqual([{ memoryId: clash.id, scope: 'owner', reason: 'title_in_use' }]);
      expect(JSON.stringify(conflicts)).not.toContain(SECRET);

      const copyId = knowledgeIdForMemory(deleted.id);
      const copy = store.knowledge.readItem({ principalId, id: copyId })!;
      expect(store.knowledge.deleteItem({ principalId, id: copyId, expectedGeneration: copy.generation }).success).toBe(true);
      const rerun = store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 100, cleaner });
      expect(rerun.copied).toBe(0);
      expect(store.knowledge.readItem({ principalId, id: copyId })).toBeNull();
    } finally {
      store.close();
    }
  });

  it('retires the copy when its memory is deleted', () => {
    const { store, principalId } = open();
    try {
      const memory = store.createMemory({ principalId, scope: 'owner', name: 'temp', content: 'x' });
      store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 100, cleaner });
      expect(store.knowledge.readItem({ principalId, id: knowledgeIdForMemory(memory.id) })).not.toBeNull();
      expect(store.deleteMemory({ principalId, id: memory.id, expectedGeneration: memory.generation })).toBe(true);
      expect(store.knowledge.readItem({ principalId, id: knowledgeIdForMemory(memory.id) })).toBeNull();
    } finally {
      store.close();
    }
  });

  it('migrates only the calling principal’s memories', () => {
    const { store, principalId, otherPrincipalId } = open();
    try {
      const foreign = store.createMemory({ principalId: otherPrincipalId, scope: 'owner', name: 'theirs', content: 'x' });
      const result = store.knowledge.migrateMemories({ principalId, dryRun: false, limit: 100, cleaner });
      expect(result).toMatchObject({ scanned: 0, copied: 0, pendingBefore: 0 });
      expect(store.knowledge.readItem({ principalId: otherPrincipalId, id: knowledgeIdForMemory(foreign.id) })).toBeNull();
    } finally {
      store.close();
    }
  });
});
