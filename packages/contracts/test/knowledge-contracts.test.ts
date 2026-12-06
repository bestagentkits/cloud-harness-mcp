import { describe, it, expect } from 'vitest';
import {
  KnowledgeItemSchema,
  KnowledgeLinkSchema,
  KnowledgeGraphResultSchema,
  KnowledgeSearchResultItemSchema,
  TOOL_SCHEMA_BY_NAME,
  MetadataRunnerRequestSchema,
  KnowledgeMemoryMigrationInputSchema,
  KnowledgeMemoryMigrationResultSchema,
  KNOWLEDGE_MEMORY_MIGRATION_LIMITS
} from '../src/index.js';

describe('Knowledge Contracts & Schemas', () => {
  it('validates a well-formed owner memory item', () => {
    const memory = KnowledgeItemSchema.parse({
      id: 'kn_mem1234567890',
      principalId: 'p_owner1',
      kind: 'memory',
      scope: 'owner',
      title: 'Architecture Guide',
      content: '# Architecture\nDetails here...',
      contentSha256: 'a'.repeat(64),
      generation: 1,
      createdAt: 1725177600000,
      updatedAt: 1725177600000,
      tags: ['arch', 'design']
    });
    expect(memory.id).toBe('kn_mem1234567890');
    expect(memory.kind).toBe('memory');
    expect(memory.scope).toBe('owner');
    expect(memory.projectId).toBeUndefined();
  });

  it('validates a well-formed project journal item', () => {
    const journal = KnowledgeItemSchema.parse({
      id: 'kn_jnl1234567890',
      principalId: 'p_owner1',
      kind: 'journal',
      scope: 'project',
      projectId: 'prj_12345678901234567890',
      title: 'Decision on SQLite Vector KNN',
      content: 'We decided to use local embeddings...',
      contentSha256: 'b'.repeat(64),
      journalType: 'decision-record',
      occurredAt: 1725177600000,
      generation: 1,
      createdAt: 1725177600000,
      updatedAt: 1725177600000,
      tags: ['decision', 'database']
    });
    expect(journal.kind).toBe('journal');
    expect(journal.journalType).toBe('decision-record');
    expect(journal.projectId).toBe('prj_12345678901234567890');
  });

  it('rejects invalid scope / field combinations', () => {
    // Owner with projectId
    expect(() => KnowledgeItemSchema.parse({
      id: 'kn_mem1234567890',
      principalId: 'p_owner1',
      kind: 'memory',
      scope: 'owner',
      projectId: 'prj_12345678901234567890',
      title: 'Invalid',
      content: 'Content',
      contentSha256: 'c'.repeat(64),
      generation: 1,
      createdAt: 1000,
      updatedAt: 1000,
      tags: []
    })).toThrow();

    // Journal without journalType
    expect(() => KnowledgeItemSchema.parse({
      id: 'kn_jnl1234567890',
      principalId: 'p_owner1',
      kind: 'journal',
      scope: 'project',
      projectId: 'prj_12345678901234567890',
      title: 'Invalid Journal',
      content: 'Content',
      contentSha256: 'd'.repeat(64),
      generation: 1,
      createdAt: 1000,
      updatedAt: 1000,
      tags: []
    })).toThrow();

    // Memory with journalType
    expect(() => KnowledgeItemSchema.parse({
      id: 'kn_mem1234567890',
      principalId: 'p_owner1',
      kind: 'memory',
      scope: 'owner',
      title: 'Invalid Memory',
      content: 'Content',
      contentSha256: 'e'.repeat(64),
      journalType: 'engineering-log',
      generation: 1,
      createdAt: 1000,
      updatedAt: 1000,
      tags: []
    })).toThrow();
  });

  it('validates knowledge link schema', () => {
    const link = KnowledgeLinkSchema.parse({
      id: 'knl_link1234567890',
      principalId: 'p_owner1',
      sourceId: 'kn_mem1234567890',
      targetId: 'kn_jnl1234567890',
      relation: 'references',
      origin: 'wikilink',
      createdAt: 1725177600000,
      generation: 1
    });
    expect(link.relation).toBe('references');
    expect(link.origin).toBe('wikilink');
  });

  it('validates knowledge search result item schema', () => {
    const item = KnowledgeItemSchema.parse({
      id: 'kn_mem1234567890',
      principalId: 'p_owner1',
      kind: 'memory',
      scope: 'owner',
      title: 'Search Hit',
      content: 'Important info',
      contentSha256: 'f'.repeat(64),
      generation: 1,
      createdAt: 1000,
      updatedAt: 1000,
      tags: []
    });

    const searchResult = KnowledgeSearchResultItemSchema.parse({
      item,
      relevancePercent: 94.5,
      matchMode: 'hybrid',
      ftsRank: 1,
      semanticRank: 2,
      snippet: 'Found **important** info'
    });
    expect(searchResult.relevancePercent).toBe(94.5);
    expect(searchResult.matchMode).toBe('hybrid');
  });

  it('validates knowledge graph result schema', () => {
    const graph = KnowledgeGraphResultSchema.parse({
      nodes: [
        {
          id: 'kn_mem1234567890',
          kind: 'memory',
          scope: 'owner',
          title: 'Memory 1',
          tags: ['tag1'],
          updatedAt: 1000
        },
        {
          id: 'kn_jnl1234567890',
          kind: 'journal',
          scope: 'project',
          title: 'Journal 1',
          journalType: 'decision-record',
          tags: ['tag2'],
          updatedAt: 2000
        }
      ],
      edges: [
        {
          id: 'knl_link1234567890',
          sourceId: 'kn_mem1234567890',
          targetId: 'kn_jnl1234567890',
          relation: 'supports',
          origin: 'manual'
        }
      ],
      truncated: false
    });
    expect(graph.nodes.length).toBe(2);
    expect(graph.edges.length).toBe(1);
  });

  it('validates all 9 knowledge MCP tool schemas', () => {
    expect(TOOL_SCHEMA_BY_NAME.knowledge_create.parse({
      title: 'New Memory',
      content: 'Hello World',
      scope: 'owner'
    })).toMatchObject({ title: 'New Memory', scope: 'owner', expectedGeneration: 0 });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_read.parse({
      id: 'kn_123456789012'
    })).toMatchObject({ id: 'kn_123456789012' });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_update.parse({
      id: 'kn_123456789012',
      content: 'Updated content',
      expectedGeneration: 2
    })).toMatchObject({ id: 'kn_123456789012', expectedGeneration: 2 });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_delete.parse({
      id: 'kn_123456789012',
      expectedGeneration: 1
    })).toMatchObject({ id: 'kn_123456789012', expectedGeneration: 1 });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_list.parse({
      kind: 'journal',
      journalType: 'engineering-log',
      limit: 25
    })).toMatchObject({ kind: 'journal', limit: 25 });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_search.parse({
      query: 'database architecture',
      kinds: ['memory', 'journal'],
      limit: 10
    })).toMatchObject({ query: 'database architecture', limit: 10 });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_link.parse({
      sourceId: 'kn_123456789012',
      targetId: 'kn_987654321098',
      relation: 'references'
    })).toMatchObject({ relation: 'references' });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_unlink.parse({
      sourceId: 'kn_123456789012',
      targetId: 'kn_987654321098'
    })).toMatchObject({ sourceId: 'kn_123456789012' });

    expect(TOOL_SCHEMA_BY_NAME.knowledge_graph.parse({
      rootId: 'kn_123456789012',
      depth: 2
    })).toMatchObject({ depth: 2 });
  });

  it('never accepts a caller-supplied repository key on knowledge_create or knowledge_list', () => {
    const workspaceId = 'ws_0123456789abcdefghijkl';
    const repositoryKey = 'f'.repeat(64);
    const created = TOOL_SCHEMA_BY_NAME.knowledge_create.parse({
      workspaceId, kind: 'runbook', scope: 'repository', title: 'Deploy', content: 'x', expectedGeneration: 0, repositoryKey
    }) as Record<string, unknown>;
    expect(created).not.toHaveProperty('repositoryKey');
    const listed = TOOL_SCHEMA_BY_NAME.knowledge_list.parse({ workspaceId, scope: 'repository', repositoryKey }) as Record<string, unknown>;
    expect(listed).not.toHaveProperty('repositoryKey');
  });

  it('validates dashboard metadata requests', () => {
    const listReq = MetadataRunnerRequestSchema.parse({
      version: 2,
      principal: { kind: 'owner', ownerId: 'p_owner1' },
      operation: 'knowledge_dashboard_list',
      input: { kind: 'memory' }
    });
    expect(listReq.operation).toBe('knowledge_dashboard_list');

    const searchReq = MetadataRunnerRequestSchema.parse({
      version: 2,
      principal: { kind: 'owner', ownerId: 'p_owner1' },
      operation: 'knowledge_dashboard_search',
      input: { query: 'hybrid search' }
    });
    expect(searchReq.operation).toBe('knowledge_dashboard_search');
  });
  describe('note and runbook kinds, repository scope and the memory migration', () => {
    const base = {
      id: 'kn_mem1234567890', principalId: 'p_owner1', title: 'Release', content: 'Steps', contentSha256: 'a'.repeat(64),
      generation: 1, createdAt: 1725177600000, updatedAt: 1725177600000
    };

    it('accepts note and runbook items, and repository items with a repository key', () => {
      expect(KnowledgeItemSchema.parse({ ...base, kind: 'note', scope: 'owner' }).kind).toBe('note');
      const runbook = KnowledgeItemSchema.parse({ ...base, kind: 'runbook', scope: 'repository', repositoryKey: 'b'.repeat(64), sourceMemoryId: 'mem_abcdefghijklmnop' });
      expect(runbook).toMatchObject({ kind: 'runbook', scope: 'repository', repositoryKey: 'b'.repeat(64) });
    });

    it('rejects repository items without a valid key, keys on other scopes, and journal fields on notes', () => {
      expect(KnowledgeItemSchema.safeParse({ ...base, kind: 'note', scope: 'repository' }).success).toBe(false);
      expect(KnowledgeItemSchema.safeParse({ ...base, kind: 'note', scope: 'repository', repositoryKey: 'XYZ' }).success).toBe(false);
      expect(KnowledgeItemSchema.safeParse({ ...base, kind: 'note', scope: 'repository', repositoryKey: 'b'.repeat(64), projectId: 'prj_1' }).success).toBe(false);
      expect(KnowledgeItemSchema.safeParse({ ...base, kind: 'note', scope: 'owner', repositoryKey: 'b'.repeat(64) }).success).toBe(false);
      expect(KnowledgeItemSchema.safeParse({ ...base, kind: 'runbook', scope: 'owner', journalType: 'engineering-log' }).success).toBe(false);
      expect(KnowledgeItemSchema.safeParse({ ...base, kind: 'playbook', scope: 'owner' }).success).toBe(false);
    });

    it('lets knowledge tools select the repository scope and the new kinds', () => {
      const workspaceId = 'ws_' + 'a'.repeat(24);
      expect(TOOL_SCHEMA_BY_NAME.knowledge_create.safeParse({ workspaceId, kind: 'runbook', scope: 'repository', title: 'Deploy', content: 'x' }).success).toBe(true);
      expect(TOOL_SCHEMA_BY_NAME.knowledge_search.safeParse({ workspaceId, query: 'deploy', kinds: ['memory', 'journal', 'note', 'runbook'] }).success).toBe(true);
      expect(TOOL_SCHEMA_BY_NAME.knowledge_list.safeParse({ workspaceId, kind: 'note', scope: 'repository' }).success).toBe(true);
    });

    it('defaults the migration to a bounded preview and refuses unknown or oversized input', () => {
      expect(KnowledgeMemoryMigrationInputSchema.parse({})).toEqual({ dryRun: true, limit: KNOWLEDGE_MEMORY_MIGRATION_LIMITS.defaultBatch });
      expect(KnowledgeMemoryMigrationInputSchema.safeParse({ limit: KNOWLEDGE_MEMORY_MIGRATION_LIMITS.maxBatch + 1 }).success).toBe(false);
      expect(KnowledgeMemoryMigrationInputSchema.safeParse({ cursor: 'kn_notamemoryid1' }).success).toBe(false);
      expect(KnowledgeMemoryMigrationInputSchema.safeParse({ deleteSource: true }).success).toBe(false);
    });

    it('reports conflicts by memory id and reason only', () => {
      const result = { dryRun: false, scanned: 1, copied: 0, updated: 0, unchanged: 0, skipped: 0, redacted: 0, pendingBefore: 1 };
      expect(KnowledgeMemoryMigrationResultSchema.safeParse({ ...result, conflicts: [{ memoryId: 'mem_abcdefghijklmnop', scope: 'owner', reason: 'title_in_use' }] }).success).toBe(true);
      expect(KnowledgeMemoryMigrationResultSchema.safeParse({ ...result, conflicts: [{ memoryId: 'mem_abcdefghijklmnop', scope: 'owner', reason: 'title_in_use', title: 'leak' }] }).success).toBe(false);
    });

    it('accepts the Dashboard migration operation', () => {
      const request = MetadataRunnerRequestSchema.parse({
        version: 2, principal: { kind: 'owner', ownerId: 'p_owner1' }, operation: 'knowledge_dashboard_migrate_memories', input: { dryRun: true }
      });
      expect(request.operation).toBe('knowledge_dashboard_migrate_memories');
      // The Dashboard has no checkout to derive a repository key from, so it cannot create repository items.
      expect(MetadataRunnerRequestSchema.safeParse({
        version: 2, principal: { kind: 'owner', ownerId: 'p_owner1' }, operation: 'knowledge_dashboard_create',
        input: { kind: 'runbook', scope: 'repository', title: 'Deploy', content: 'x', expectedGeneration: 0 }
      }).success).toBe(false);
      expect(MetadataRunnerRequestSchema.safeParse({
        version: 2, principal: { kind: 'owner', ownerId: 'p_owner1' }, operation: 'knowledge_dashboard_create',
        input: { kind: 'runbook', scope: 'owner', title: 'Deploy', content: 'x', expectedGeneration: 0 }
      }).success).toBe(true);
    });
  });
});
