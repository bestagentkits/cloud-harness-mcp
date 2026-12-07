import { createHash, randomBytes } from 'node:crypto';
import { KnowledgeSearchEngine, type SearchKnowledgeParams } from './knowledge-search-engine.js';
import { KnowledgeGraphService, type KnowledgeGraphQueryParams } from './knowledge-graph-service.js';
import type {
  KnowledgeGraphResult,
  KnowledgeMemoryMigrationConflict,
  KnowledgeMemoryMigrationResult,
  KnowledgeSearchResultItem
} from '@cloud-harness/contracts';
import { KNOWLEDGE_MEMORY_MIGRATION_LIMITS } from '@cloud-harness/contracts';
import type { DatabaseSync } from 'node:sqlite';
import type {
  JournalType,
  KnowledgeItem,
  KnowledgeKind,
  KnowledgeLink,
  KnowledgeRelation,
  KnowledgeScope,
  Provenance
} from '@cloud-harness/contracts';

export interface CreateKnowledgeItemParams {
  principalId: string;
  kind?: KnowledgeKind;
  scope?: KnowledgeScope;
  projectId?: string | null;
  workspaceId?: string | null;
  /** The normalized repository key of a repository-scoped item, as for repository memories. */
  repositoryKey?: string | null;
  title: string;
  content: string;
  journalType?: JournalType | null;
  occurredAt?: number | null;
  tags?: string[];
  retentionSeconds?: number | null;
  expectedGeneration?: number;
  idempotencyKey?: string | null;
  provenance?: Provenance;
}

export interface UpdateKnowledgeItemParams {
  principalId: string;
  id: string;
  expectedGeneration: number;
  title?: string;
  content?: string;
  journalType?: JournalType | null;
  occurredAt?: number | null;
  tags?: string[];
  retentionSeconds?: number | null;
  provenance?: Provenance;
}

export interface DeleteKnowledgeItemParams {
  principalId: string;
  id: string;
  expectedGeneration: number;
}

export interface ListKnowledgeItemsParams {
  principalId: string;
  kind?: KnowledgeKind;
  scope?: KnowledgeScope;
  projectId?: string | null;
  workspaceId?: string | null;
  /**
   * Limits repository-scoped rows to this repository key; rows of other scopes are unaffected.
   * Without it, repository-scoped rows of every repository are listed.
   */
  repositoryKey?: string;
  journalType?: JournalType | null;
  tags?: string[];
  tagMatch?: 'all' | 'any';
  since?: number;
  until?: number;
  limit?: number;
  cursor?: string;
}

export interface CreateKnowledgeLinkParams {
  principalId: string;
  sourceId: string;
  targetId: string;
  relation?: KnowledgeRelation;
  origin?: 'manual' | 'wikilink';
  expectedGeneration?: number;
}

export interface DeleteKnowledgeLinkParams {
  principalId: string;
  linkId?: string;
  sourceId?: string;
  targetId?: string;
  relation?: KnowledgeRelation;
  expectedGeneration?: number;
}

export interface KnowledgeItemWithLinks extends KnowledgeItem {
  outboundLinks: KnowledgeLink[];
  backlinks: KnowledgeLink[];
}

interface KnowledgeItemRow {
  id: string;
  principal_id: string;
  kind: KnowledgeKind;
  scope: KnowledgeScope;
  project_id: string | null;
  workspace_id: string | null;
  repository_key: string | null;
  source_memory_id: string | null;
  title: string;
  content: string;
  content_sha256: string;
  journal_type: JournalType | null;
  occurred_at: number | null;
  generation: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  deleted_at: number | null;
  provenance_json: string;
}

/**
 * The repository key and source memory id appear only when set, so items of the scopes and kinds
 * that existed before them keep their exact shape.
 */
function knowledgeOrigin(repositoryKey: string | null, sourceMemoryId: string | null): Pick<KnowledgeItem, 'repositoryKey' | 'sourceMemoryId'> {
  return { ...(repositoryKey ? { repositoryKey } : {}), ...(sourceMemoryId ? { sourceMemoryId } : {}) };
}

function knowledgeItemFromRow(row: KnowledgeItemRow, tags: string[]): KnowledgeItem {
  return {
    id: row.id,
    principalId: row.principal_id,
    kind: row.kind,
    scope: row.scope,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    ...knowledgeOrigin(row.repository_key, row.source_memory_id),
    title: row.title,
    content: row.content,
    contentSha256: row.content_sha256,
    journalType: row.journal_type,
    occurredAt: row.occurred_at,
    generation: row.generation,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    deletedAt: row.deleted_at,
    tags,
    provenance: JSON.parse(row.provenance_json) as Provenance
  };
}

const REPOSITORY_KEY_PATTERN = /^[a-f0-9]{64}$/;
const KNOWLEDGE_TAG_PATTERN = /^[a-z0-9._/-]{1,50}$/;
const KNOWLEDGE_TITLE_MAX = 120;
const KNOWLEDGE_CONTENT_MAX = 262_144;
const KNOWLEDGE_TAGS_MAX = 16;

/** One legacy memory, as the memory migration and the memories_* alias copy it. */
export interface MemoryMirrorSource {
  id: string;
  principalId: string;
  scope: 'owner' | 'repository' | 'workspace';
  repositoryKey: string | null;
  workspaceId: string | null;
  name: string;
  content: string;
  tags: string[];
  expiresAt: number;
  provenance: Provenance;
  /** The memory's last write, when known: a copy older than it is rewritten even if its text matches. */
  updatedAt?: number;
}

/** Removes secrets from one text of a memory before it is copied; only the scope and workspace pick the redactor. */
export type MemoryMirrorCleaner = (memory: Pick<MemoryMirrorSource, 'scope' | 'workspaceId'>) => (text: string) => string;

export type MemoryMirrorOutcome =
  | { outcome: 'copied' | 'updated' | 'unchanged' | 'skipped'; redacted: boolean; index?: { id: string; generation: number; title: string; content: string } }
  | { outcome: 'conflict'; redacted: boolean; reason: KnowledgeMemoryMigrationConflict['reason'] };

/** The knowledge id a legacy memory is copied to: stable, so a repeated copy finds its row. */
export function knowledgeIdForMemory(memoryId: string): string {
  return `kn_${memoryId.startsWith('mem_') ? memoryId.slice(4) : memoryId}`;
}

export class KnowledgeStore {
  readonly searchEngine: KnowledgeSearchEngine;
  readonly graphService: KnowledgeGraphService;

  constructor(readonly database: DatabaseSync) {
    this.searchEngine = new KnowledgeSearchEngine(database);
    this.graphService = new KnowledgeGraphService(database);
  }
  private extractWikilinkTargetIds(markdown: string): string[] {
    const matches = markdown.matchAll(/\[\[(kn_[A-Za-z0-9_-]{10,80})(?:\|[^\]]+)?\]\]/g);
    const ids = new Set<string>();
    for (const match of matches) {
      if (match[1]) ids.add(match[1]);
    }
    return Array.from(ids);
  }

  createItem(params: CreateKnowledgeItemParams): KnowledgeItem {
    if (params.expectedGeneration !== undefined && params.expectedGeneration !== 0) {
      throw new Error('expectedGeneration must be 0 for item creation');
    }
    const kind: KnowledgeKind = params.kind ?? 'memory';
    const scope: KnowledgeScope = params.scope ?? 'owner';
    const now = Date.now();
    const id = `kn_${randomBytes(12).toString('hex')}`;
    const content = params.content ?? '';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const occurredAt = kind === 'journal' ? (params.occurredAt ?? now) : null;
    const journalType = kind === 'journal' ? (params.journalType ?? 'engineering-log') : null;
    const expiresAt = params.retentionSeconds ? now + params.retentionSeconds * 1000 : null;
    const provenance: Provenance = params.provenance ?? {
      source: scope === 'owner' ? 'owner' : scope === 'workspace' ? 'workspace' : 'repository',
      trust: 'owner-controlled',
      mutableBy: 'owner',
      contentSha256,
      discoveredAt: new Date(now).toISOString()
    };

    // Scope validation
    let projectId = params.projectId ?? null;
    let workspaceId = params.workspaceId ?? null;
    let repositoryKey = params.repositoryKey ?? null;
    if (scope === 'owner') {
      projectId = null;
      workspaceId = null;
      repositoryKey = null;
    } else if (scope === 'project') {
      if (!projectId) throw new Error('projectId is required for project-scoped knowledge');
      workspaceId = null;
      repositoryKey = null;
    } else if (scope === 'workspace') {
      if (!workspaceId) throw new Error('workspaceId is required for workspace-scoped knowledge');
      repositoryKey = null;
    } else {
      if (!repositoryKey || !REPOSITORY_KEY_PATTERN.test(repositoryKey)) throw new Error('repositoryKey is required for repository-scoped knowledge');
      projectId = null;
      workspaceId = null;
    }

    const cleanTags = Array.from(new Set((params.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)));

    this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database.prepare(`
        INSERT INTO knowledge_items
        (id, principal_id, kind, scope, project_id, workspace_id, repository_key, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?)
      `).run(
        id, params.principalId, kind, scope, projectId, workspaceId, repositoryKey, params.title.trim(), content, contentSha256,
        journalType, occurredAt, now, now, expiresAt, JSON.stringify(provenance)
      );

      // Insert tags
      for (const tag of cleanTags) {
        this.database.prepare(`
          INSERT INTO knowledge_tags (principal_id, item_id, tag)
          VALUES (?, ?, ?)
        `).run(params.principalId, id, tag);
      }

      // Insert into FTS
      this.database.prepare(`
        INSERT INTO knowledge_fts (item_id, title, tags, content)
        VALUES (?, ?, ?, ?)
      `).run(id, params.title.trim(), cleanTags.join(' '), content);

      // Reconcile wikilinks
      const wikilinkTargetIds = this.extractWikilinkTargetIds(content);
      for (const targetId of wikilinkTargetIds) {
        if (targetId === id) continue;
        const targetRow = this.database.prepare(`
          SELECT id FROM knowledge_items
          WHERE id = ? AND principal_id = ? AND deleted_at IS NULL
        `).get(targetId, params.principalId);
        if (targetRow) {
          const linkId = `knl_${randomBytes(12).toString('hex')}`;
          this.database.prepare(`
            INSERT OR IGNORE INTO knowledge_links
            (id, principal_id, source_id, target_id, relation, origin, generation, created_at)
            VALUES (?, ?, ?, ?, 'references', 'wikilink', 1, ?)
          `).run(linkId, params.principalId, id, targetId, now);
        }
      }

      // Enqueue embedding indexing job
      this.database.prepare(`
        INSERT OR REPLACE INTO knowledge_index_jobs
        (principal_id, item_id, target_generation, content_sha256, state, attempts, error_message, created_at, updated_at)
        VALUES (?, ?, 1, ?, 'PENDING', 0, NULL, ?, ?)
      `).run(params.principalId, id, contentSha256, now, now);
      this.database.exec('COMMIT');
      try {
        this.searchEngine.indexItemChunks(params.principalId, id, 1, params.title.trim(), content);
      } catch {
        // Non-blocking index error
      }
      return {
        id,
        principalId: params.principalId,
        kind,
        scope,
        projectId,
        workspaceId,
        ...knowledgeOrigin(repositoryKey, null),
        title: params.title.trim(),
        content,
        contentSha256,
        journalType,
        occurredAt,
        generation: 1,
        createdAt: now,
        updatedAt: now,
        expiresAt,
        deletedAt: null,
        tags: cleanTags,
        provenance
      };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  readItem(params: { principalId: string; id: string; includeLinks?: boolean }): KnowledgeItemWithLinks | null {
    const now = Date.now();
    const row = this.database.prepare(`
      SELECT * FROM knowledge_items
      WHERE id = ? AND principal_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
    `).get(params.id, params.principalId, now) as unknown as KnowledgeItemRow | undefined;

    if (!row) return null;

    const tagRows = this.database.prepare(`
      SELECT tag FROM knowledge_tags
      WHERE principal_id = ? AND item_id = ?
    `).all(params.principalId, row.id) as unknown as { tag: string }[];

    interface LinkRow {
      id: string;
      principal_id: string;
      source_id: string;
      target_id: string;
      relation: KnowledgeRelation;
      origin: 'manual' | 'wikilink';
      generation: number;
      created_at: number;
    }

    const outboundRows = this.database.prepare(`
      SELECT * FROM knowledge_links
      WHERE principal_id = ? AND source_id = ?
    `).all(params.principalId, row.id) as unknown as LinkRow[];

    const backlinkRows = this.database.prepare(`
      SELECT * FROM knowledge_links
      WHERE principal_id = ? AND target_id = ?
    `).all(params.principalId, row.id) as unknown as LinkRow[];

    const outboundLinks: KnowledgeLink[] = outboundRows.map((l) => ({
      id: l.id,
      principalId: l.principal_id,
      sourceId: l.source_id,
      targetId: l.target_id,
      relation: l.relation,
      origin: l.origin,
      createdAt: l.created_at,
      generation: l.generation
    }));

    const backlinks: KnowledgeLink[] = backlinkRows.map((l) => ({
      id: l.id,
      principalId: l.principal_id,
      sourceId: l.source_id,
      targetId: l.target_id,
      relation: l.relation,
      origin: l.origin,
      createdAt: l.created_at,
      generation: l.generation
    }));

    return {
      ...knowledgeItemFromRow(row, tagRows.map((t) => t.tag)),
      outboundLinks,
      backlinks
    };
  }

  updateItem(params: UpdateKnowledgeItemParams): { success: true; item: KnowledgeItem } | { success: false; conflict: { currentGeneration: number; currentContent: string; currentTitle: string; updatedAt: number } } {
    const now = Date.now();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.database.prepare(`
        SELECT * FROM knowledge_items
        WHERE id = ? AND principal_id = ? AND deleted_at IS NULL
      `).get(params.id, params.principalId) as unknown as KnowledgeItemRow | undefined;

      if (!existing) {
        this.database.exec('ROLLBACK');
        throw new Error('knowledge item not found');
      }

      if (existing.generation !== params.expectedGeneration) {
        this.database.exec('ROLLBACK');
        return {
          success: false,
          conflict: {
            currentGeneration: existing.generation,
            currentContent: existing.content,
            currentTitle: existing.title,
            updatedAt: existing.updated_at
          }
        };
      }

      const nextGeneration = existing.generation + 1;
      const title = params.title !== undefined ? params.title.trim() : existing.title;
      const content = params.content !== undefined ? params.content : existing.content;
      const contentSha256 = createHash('sha256').update(content).digest('hex');
      const journalType = existing.kind === 'journal' ? (params.journalType !== undefined ? params.journalType : existing.journal_type) : null;
      const occurredAt = existing.kind === 'journal' ? (params.occurredAt !== undefined ? params.occurredAt : existing.occurred_at) : null;
      const expiresAt = params.retentionSeconds !== undefined ? (params.retentionSeconds ? now + params.retentionSeconds * 1000 : null) : existing.expires_at;
      const provenance = params.provenance ? JSON.stringify(params.provenance) : existing.provenance_json;

      this.database.prepare(`
        UPDATE knowledge_items
        SET title = ?, content = ?, content_sha256 = ?, journal_type = ?, occurred_at = ?, generation = ?, updated_at = ?, expires_at = ?, provenance_json = ?
        WHERE id = ? AND principal_id = ? AND generation = ?
      `).run(title, content, contentSha256, journalType, occurredAt, nextGeneration, now, expiresAt, provenance, existing.id, params.principalId, existing.generation);

      // Synchronize tags if provided
      let currentTags: string[];
      if (params.tags !== undefined) {
        currentTags = Array.from(new Set(params.tags.map((t) => t.trim().toLowerCase()).filter(Boolean)));
        this.database.prepare('DELETE FROM knowledge_tags WHERE principal_id = ? AND item_id = ?').run(params.principalId, existing.id);
        for (const tag of currentTags) {
          this.database.prepare('INSERT INTO knowledge_tags (principal_id, item_id, tag) VALUES (?, ?, ?)').run(params.principalId, existing.id, tag);
        }
      } else {
        const tagRows = this.database.prepare('SELECT tag FROM knowledge_tags WHERE principal_id = ? AND item_id = ?').all(params.principalId, existing.id) as unknown as { tag: string }[];
        currentTags = tagRows.map((t) => t.tag);
      }

      // Update FTS
      this.database.prepare('DELETE FROM knowledge_fts WHERE item_id = ?').run(existing.id);
      this.database.prepare('INSERT INTO knowledge_fts (item_id, title, tags, content) VALUES (?, ?, ?, ?)').run(existing.id, title, currentTags.join(' '), content);

      // Reconcile wikilinks: remove old wikilink edges and add new
      this.database.prepare("DELETE FROM knowledge_links WHERE principal_id = ? AND source_id = ? AND origin = 'wikilink'").run(params.principalId, existing.id);
      const targetIds = this.extractWikilinkTargetIds(content);
      for (const targetId of targetIds) {
        if (targetId === existing.id) continue;
        const targetRow = this.database.prepare(`
          SELECT id FROM knowledge_items
          WHERE id = ? AND principal_id = ? AND deleted_at IS NULL
        `).get(targetId, params.principalId);
        if (targetRow) {
          const linkId = `knl_${randomBytes(12).toString('hex')}`;
          this.database.prepare(`
            INSERT OR IGNORE INTO knowledge_links
            (id, principal_id, source_id, target_id, relation, origin, generation, created_at)
            VALUES (?, ?, ?, ?, 'references', 'wikilink', 1, ?)
          `).run(linkId, params.principalId, existing.id, targetId, now);
        }
      }

      // Enqueue embedding update
      this.database.prepare(`
        INSERT OR REPLACE INTO knowledge_index_jobs
        (principal_id, item_id, target_generation, content_sha256, state, attempts, error_message, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'PENDING', 0, NULL, ?, ?)
      `).run(params.principalId, existing.id, nextGeneration, contentSha256, now, now);
      this.database.exec('COMMIT');
      try {
        this.searchEngine.indexItemChunks(params.principalId, existing.id, nextGeneration, title, content);
      } catch {
        // Non-blocking index error
      }
      return {
        success: true,
        item: {
          id: existing.id,
          principalId: existing.principal_id,
          kind: existing.kind,
          scope: existing.scope,
          projectId: existing.project_id,
          workspaceId: existing.workspace_id,
          ...knowledgeOrigin(existing.repository_key, existing.source_memory_id),
          title,
          content,
          contentSha256,
          journalType,
          occurredAt,
          generation: nextGeneration,
          createdAt: existing.created_at,
          updatedAt: now,
          expiresAt,
          deletedAt: null,
          tags: currentTags,
          provenance: JSON.parse(provenance) as Provenance
        }
      };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  deleteItem(params: DeleteKnowledgeItemParams): { success: true } | { success: false; conflict: { currentGeneration: number } } {
    const now = Date.now();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      interface ExistingRow {
        id: string;
        generation: number;
      }
      const existing = this.database.prepare(`
        SELECT id, generation FROM knowledge_items
        WHERE id = ? AND principal_id = ? AND deleted_at IS NULL
      `).get(params.id, params.principalId) as unknown as ExistingRow | undefined;

      if (!existing) {
        this.database.exec('ROLLBACK');
        throw new Error('knowledge item not found');
      }

      if (existing.generation !== params.expectedGeneration) {
        this.database.exec('ROLLBACK');
        return {
          success: false,
          conflict: { currentGeneration: existing.generation }
        };
      }

      // Soft delete item
      this.database.prepare(`
        UPDATE knowledge_items
        SET deleted_at = ?, generation = generation + 1, updated_at = ?
        WHERE id = ? AND principal_id = ?
      `).run(now, now, existing.id, params.principalId);

      // Remove from FTS
      this.database.prepare('DELETE FROM knowledge_fts WHERE item_id = ?').run(existing.id);

      // Remove pending indexing jobs
      this.database.prepare('DELETE FROM knowledge_index_jobs WHERE principal_id = ? AND item_id = ?').run(params.principalId, existing.id);

      // Delete incident links
      this.database.prepare('DELETE FROM knowledge_links WHERE principal_id = ? AND (source_id = ? OR target_id = ?)').run(params.principalId, existing.id, existing.id);

      this.database.exec('COMMIT');
      return { success: true };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  listItems(params: ListKnowledgeItemsParams): { items: KnowledgeItem[]; nextCursor?: string } {
    const now = Date.now();
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);
    const offset = Number(params.cursor ?? 0);

    let sql = `
      SELECT * FROM knowledge_items
      WHERE principal_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
    `;
    const args: (string | number | null)[] = [params.principalId, now];

    if (params.kind) {
      sql += ' AND kind = ?';
      args.push(params.kind);
    }
    if (params.scope) {
      sql += ' AND scope = ?';
      args.push(params.scope);
    }
    if (params.projectId !== undefined) {
      if (params.projectId === null) {
        sql += ' AND project_id IS NULL';
      } else {
        sql += ' AND project_id = ?';
        args.push(params.projectId);
      }
    }
    if (params.workspaceId !== undefined) {
      if (params.workspaceId === null) {
        sql += ' AND workspace_id IS NULL';
      } else {
        sql += ' AND workspace_id = ?';
        args.push(params.workspaceId);
      }
    }
    if (params.repositoryKey !== undefined) {
      sql += " AND (scope <> 'repository' OR repository_key = ?)";
      args.push(params.repositoryKey);
    }
    if (params.journalType) {
      sql += ' AND journal_type = ?';
      args.push(params.journalType);
    }
    if (params.since) {
      sql += ' AND (occurred_at >= ? OR (occurred_at IS NULL AND updated_at >= ?))';
      args.push(params.since, params.since);
    }
    if (params.until) {
      sql += ' AND (occurred_at <= ? OR (occurred_at IS NULL AND updated_at <= ?))';
      args.push(params.until, params.until);
    }

    const cleanTags = (params.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (cleanTags.length > 0) {
      const placeholders = cleanTags.map(() => '?').join(',');
      if (params.tagMatch === 'any') {
        sql += ` AND id IN (SELECT item_id FROM knowledge_tags WHERE principal_id = ? AND tag IN (${placeholders}))`;
        args.push(params.principalId, ...cleanTags);
      } else {
        sql += ` AND id IN (SELECT item_id FROM knowledge_tags WHERE principal_id = ? AND tag IN (${placeholders}) GROUP BY item_id HAVING COUNT(DISTINCT tag) = ${cleanTags.length})`;
        args.push(params.principalId, ...cleanTags);
      }
    }

    // Order: for journals, primary sort is occurred_at DESC, id DESC. For general items: COALESCE(occurred_at, updated_at) DESC, id DESC
    sql += ' ORDER BY COALESCE(occurred_at, updated_at) DESC, id DESC LIMIT ? OFFSET ?';
    args.push(limit + 1, offset);

    const rows = this.database.prepare(sql).all(...args) as unknown as KnowledgeItemRow[];
    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? String(offset + limit) : undefined;

    const items: KnowledgeItem[] = page.map((row) => {
      const tagRows = this.database.prepare(`
        SELECT tag FROM knowledge_tags WHERE principal_id = ? AND item_id = ?
      `).all(params.principalId, row.id) as unknown as { tag: string }[];
      return knowledgeItemFromRow(row, tagRows.map((t) => t.tag));
    });

    return { items, ...(nextCursor ? { nextCursor } : {}) };
  }

  /**
   * Copies one legacy memory into knowledge, or brings an earlier copy up to date. It never
   * touches the memory itself. Title and content pass `clean` first, tags that knowledge cannot
   * hold are dropped, and the copy keeps the memory's expiry and trust labels. A copy the owner
   * deleted stays deleted unless `revive` is set (a later write of the memory itself). A copy the
   * schema v18 repair marked as an unredacted v10 copy (`updated_at = 0`) that cannot be rewritten
   * (conflict or skip) is retired instead of being left readable. Runs inside the caller's
   * transaction; `dryRun` reports the outcome without writing.
   */
  mirrorMemoryInTransaction(memory: MemoryMirrorSource, clean: (text: string) => string, options: { dryRun: boolean; revive: boolean; now: number }): MemoryMirrorOutcome {
    const id = knowledgeIdForMemory(memory.id);
    const existing = this.database.prepare(`
      SELECT * FROM knowledge_items WHERE principal_id = ? AND (id = ? OR source_memory_id = ?) ORDER BY id = ? DESC LIMIT 1
    `).get(memory.principalId, id, memory.id, id) as unknown as KnowledgeItemRow | undefined;
    const failClosed = (outcome: MemoryMirrorOutcome): MemoryMirrorOutcome => {
      if (!options.dryRun && existing && existing.deleted_at === null && existing.updated_at === 0) {
        this.retireItemInTransaction(memory.principalId, existing.id, options.now);
      }
      return outcome;
    };
    const cleanName = clean(memory.name);
    const cleanContent = clean(memory.content);
    // Only a change the cleaner made counts as a redaction, not trimming or truncation.
    const redacted = cleanName !== memory.name || cleanContent !== memory.content;
    const title = cleanName.trim().slice(0, KNOWLEDGE_TITLE_MAX);
    const content = cleanContent.slice(0, KNOWLEDGE_CONTENT_MAX);
    if (title.length === 0) return failClosed({ outcome: 'conflict', redacted, reason: 'invalid_title' });
    const tags = Array.from(new Set(memory.tags.map((tag) => tag.trim().toLowerCase()).filter((tag) => KNOWLEDGE_TAG_PATTERN.test(tag)))).slice(0, KNOWLEDGE_TAGS_MAX).sort();
    const repositoryKey = memory.scope === 'repository' ? memory.repositoryKey : null;
    const workspaceId = memory.scope === 'workspace' ? memory.workspaceId : null;
    if (memory.scope === 'repository' && (!repositoryKey || !REPOSITORY_KEY_PATTERN.test(repositoryKey))) {
      return failClosed({ outcome: 'skipped', redacted });
    }
    if (memory.scope === 'workspace') {
      const workspace = workspaceId ? this.database.prepare('SELECT 1 AS present FROM workspaces WHERE id = ?').get(workspaceId) : undefined;
      if (!workspace) return failClosed({ outcome: 'conflict', redacted, reason: 'workspace_gone' });
    }
    // An id taken by another principal can only be a collision; it is never read or changed.
    const owner = this.database.prepare('SELECT principal_id FROM knowledge_items WHERE id = ?').get(id) as { principal_id: string } | undefined;
    if (owner && owner.principal_id !== memory.principalId) return failClosed({ outcome: 'skipped', redacted });
    if (existing && existing.deleted_at !== null && !options.revive) return { outcome: 'skipped', redacted };
    const sameTitle = `
      FROM knowledge_items
      WHERE principal_id = ? AND kind = 'memory' AND scope = ? AND deleted_at IS NULL AND title = ? AND id <> ?
        AND (scope = 'owner' OR (scope = 'repository' AND repository_key = ?) OR (scope = 'workspace' AND workspace_id = ?))`;
    const sameTitleArgs = [memory.principalId, memory.scope, title, existing?.id ?? id, repositoryKey ?? '', workspaceId ?? ''] as const;
    const titleTaken = this.database.prepare(`SELECT 1 AS taken ${sameTitle} AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`).get(...sameTitleArgs, options.now);
    if (titleTaken) return failClosed({ outcome: 'conflict', redacted, reason: 'title_in_use' });

    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const provenance = JSON.stringify({ ...memory.provenance, contentSha256 });
    if (existing && existing.deleted_at === null) {
      const currentTags = (this.database.prepare('SELECT tag FROM knowledge_tags WHERE principal_id = ? AND item_id = ? ORDER BY tag').all(memory.principalId, existing.id) as unknown as { tag: string }[]).map((row) => row.tag);
      const same = existing.kind === 'memory' && existing.scope === memory.scope && existing.title === title
        && existing.content_sha256 === contentSha256 && existing.expires_at === memory.expiresAt
        && existing.repository_key === repositoryKey && existing.workspace_id === workspaceId
        && existing.source_memory_id === memory.id && currentTags.join('\n') === tags.join('\n')
        && (memory.updatedAt === undefined || existing.updated_at >= memory.updatedAt);
      if (same) return { outcome: 'unchanged', redacted };
    }
    const outcome = existing ? 'updated' as const : 'copied' as const;
    if (options.dryRun) return { outcome, redacted };

    // An expired item is already unreadable; retiring it frees its title for the copy.
    const expired = (this.database.prepare(`SELECT id ${sameTitle} AND expires_at IS NOT NULL AND expires_at <= ?`).all(...sameTitleArgs, options.now) as Array<{ id: string }>).map((row) => row.id);
    for (const expiredId of expired) {
      this.database.prepare('UPDATE knowledge_items SET deleted_at = ?, generation = generation + 1, updated_at = ? WHERE id = ? AND principal_id = ?').run(options.now, options.now, expiredId, memory.principalId);
      this.database.prepare('DELETE FROM knowledge_fts WHERE item_id = ?').run(expiredId);
      this.database.prepare('DELETE FROM knowledge_index_jobs WHERE principal_id = ? AND item_id = ?').run(memory.principalId, expiredId);
    }
    const targetId = existing?.id ?? id;
    const generation = existing ? existing.generation + 1 : 1;
    // Never older than the memory, so a copy settles even after the clock steps back.
    const stamp = Math.max(options.now, memory.updatedAt ?? 0);
    if (existing) {
      this.database.prepare(`
        UPDATE knowledge_items
        SET kind = 'memory', scope = ?, project_id = NULL, workspace_id = ?, repository_key = ?, source_memory_id = ?, title = ?, content = ?,
          content_sha256 = ?, journal_type = NULL, occurred_at = NULL, generation = ?, updated_at = ?, expires_at = ?, deleted_at = NULL, provenance_json = ?
        WHERE id = ? AND principal_id = ?
      `).run(memory.scope, workspaceId, repositoryKey, memory.id, title, content, contentSha256, generation, stamp, memory.expiresAt, provenance, targetId, memory.principalId);
    } else {
      this.database.prepare(`
        INSERT INTO knowledge_items
        (id, principal_id, kind, scope, project_id, workspace_id, repository_key, source_memory_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
        VALUES (?, ?, 'memory', ?, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?, NULL, ?)
      `).run(targetId, memory.principalId, memory.scope, workspaceId, repositoryKey, memory.id, title, content, contentSha256, options.now, stamp, memory.expiresAt, provenance);
    }
    this.database.prepare('DELETE FROM knowledge_tags WHERE principal_id = ? AND item_id = ?').run(memory.principalId, targetId);
    for (const tag of tags) {
      this.database.prepare('INSERT INTO knowledge_tags (principal_id, item_id, tag) VALUES (?, ?, ?)').run(memory.principalId, targetId, tag);
    }
    this.database.prepare('DELETE FROM knowledge_fts WHERE item_id = ?').run(targetId);
    this.database.prepare('INSERT INTO knowledge_fts (item_id, title, tags, content) VALUES (?, ?, ?, ?)').run(targetId, title, tags.join(' '), content);
    this.database.prepare(`
      INSERT OR REPLACE INTO knowledge_index_jobs
      (principal_id, item_id, target_generation, content_sha256, state, attempts, error_message, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'PENDING', 0, NULL, ?, ?)
    `).run(memory.principalId, targetId, generation, contentSha256, options.now, options.now);
    return { outcome, redacted, index: { id: targetId, generation, title, content } };
  }

  /** mirrorMemoryInTransaction in its own transaction, followed by the copy's search indexing. */
  mirrorMemory(memory: MemoryMirrorSource, clean: (text: string) => string, options: { revive: boolean }): MemoryMirrorOutcome {
    this.database.exec('BEGIN IMMEDIATE');
    let outcome: MemoryMirrorOutcome;
    try {
      outcome = this.mirrorMemoryInTransaction(memory, clean, { dryRun: false, revive: options.revive, now: Date.now() });
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    if (outcome.outcome !== 'conflict' && outcome.index) this.indexMirrors(memory.principalId, [outcome.index]);
    return outcome;
  }

  /** Builds the search chunks of copies written by mirrorMemoryInTransaction, after its commit. */
  indexMirrors(principalId: string, mirrors: Array<{ id: string; generation: number; title: string; content: string }>): void {
    for (const mirror of mirrors) {
      try {
        this.searchEngine.indexItemChunks(principalId, mirror.id, mirror.generation, mirror.title, mirror.content);
      } catch {
        // Non-blocking index error, as for every other knowledge write.
      }
    }
  }

  /**
   * Retires the knowledge copy of a memory that was deleted or reaped, inside the caller's
   * transaction, so the copy never outlives its source. Returns how many copies it retired.
   */
  retireMemoryMirrorsInTransaction(principalId: string, memoryIds: readonly string[], now: number): number {
    let retired = 0;
    for (const memoryId of memoryIds) {
      const row = this.database.prepare('SELECT id FROM knowledge_items WHERE principal_id = ? AND source_memory_id = ? AND deleted_at IS NULL').get(principalId, memoryId) as { id: string } | undefined;
      if (!row) continue;
      this.retireItemInTransaction(principalId, row.id, now);
      retired += 1;
    }
    return retired;
  }

  /**
   * Retires every copy the schema v18 repair marked as an unredacted v10 copy (`updated_at = 0`)
   * that is still live, for a principal whose redactor cannot be built, so no unredacted copy stays
   * readable. Returns how many copies it retired.
   */
  retireUnrewrittenImportedCopies(principalId: string, now: number): number {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.database.prepare('SELECT id FROM knowledge_items WHERE principal_id = ? AND source_memory_id IS NOT NULL AND updated_at = 0 AND deleted_at IS NULL')
        .all(principalId) as unknown as { id: string }[];
      for (const row of rows) this.retireItemInTransaction(principalId, row.id, now);
      this.database.exec('COMMIT');
      return rows.length;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /** Soft-deletes one item of a principal and drops its search entry, index job and links. */
  private retireItemInTransaction(principalId: string, itemId: string, now: number): void {
    this.database.prepare('UPDATE knowledge_items SET deleted_at = ?, generation = generation + 1, updated_at = ? WHERE id = ? AND principal_id = ?').run(now, now, itemId, principalId);
    this.database.prepare('DELETE FROM knowledge_fts WHERE item_id = ?').run(itemId);
    this.database.prepare('DELETE FROM knowledge_index_jobs WHERE principal_id = ? AND item_id = ?').run(principalId, itemId);
    this.database.prepare('DELETE FROM knowledge_links WHERE principal_id = ? AND (source_id = ? OR target_id = ?)').run(principalId, itemId, itemId);
  }

  /**
   * Active memories of a principal with no up-to-date knowledge copy: none at all, or one that is
   * older than the memory or still filed where schema v10 put it. A copy the owner deleted counts
   * as settled.
   */
  pendingMemoryCopies(principalId: string, now: number): number {
    return (this.database.prepare(`
      SELECT count(*) AS count FROM memories m
      LEFT JOIN knowledge_items k ON k.principal_id = m.principal_id AND k.source_memory_id = m.id
      WHERE m.principal_id = ? AND m.deleted_at IS NULL AND m.expires_at > ?
        AND (k.id IS NULL OR (k.deleted_at IS NULL AND (k.updated_at < m.updated_at OR k.scope <> m.scope OR k.repository_key IS NOT m.repository_key)))
    `).get(principalId, now) as { count: number }).count;
  }

  /** Principals that own at least one active memory, for the memory copy at runner start. */
  principalsWithMemories(now: number): string[] {
    return (this.database.prepare('SELECT DISTINCT principal_id FROM memories WHERE deleted_at IS NULL AND expires_at > ? ORDER BY principal_id')
      .all(now) as unknown as { principal_id: string }[]).map((row) => row.principal_id);
  }

  /**
   * The repository key of a principal's item when it is repository-scoped (`repositoryKey` set),
   * `null` for every other scope, and undefined for an id the principal does not own.
   */
  itemRepositoryScope(principalId: string, id: string): { repositoryKey: string | null } | undefined {
    const row = this.database.prepare('SELECT scope, repository_key FROM knowledge_items WHERE id = ? AND principal_id = ?')
      .get(id, principalId) as { scope: string; repository_key: string | null } | undefined;
    if (!row) return undefined;
    return { repositoryKey: row.scope === 'repository' ? row.repository_key : null };
  }

  /** The endpoints of one link of a principal, for the repository check of knowledge_unlink. */
  linkEndpoints(principalId: string, linkId: string): { sourceId: string; targetId: string } | undefined {
    const row = this.database.prepare('SELECT source_id, target_id FROM knowledge_links WHERE id = ? AND principal_id = ?')
      .get(linkId, principalId) as { source_id: string; target_id: string } | undefined;
    return row ? { sourceId: row.source_id, targetId: row.target_id } : undefined;
  }

  /**
   * The owner-initiated copy of legacy memories into knowledge: one bounded batch in memory-id
   * order, resumed with `cursor`. Idempotent (each memory has one deterministic copy), it never
   * deletes or edits a memory, and every title and content passes the cleaner first. Conflicts are
   * reported by memory id and reason only, never by title or content.
   */
  migrateMemories(params: { principalId: string; dryRun: boolean; limit: number; cursor?: string; cleaner: MemoryMirrorCleaner }): KnowledgeMemoryMigrationResult {
    const now = Date.now();
    const limit = Math.min(Math.max(params.limit, 1), KNOWLEDGE_MEMORY_MIGRATION_LIMITS.maxBatch);
    const pendingBefore = this.pendingMemoryCopies(params.principalId, now);
    const rows = this.database.prepare(`
      SELECT id, principal_id, scope, repository_key, workspace_id, name, content, expires_at, updated_at, provenance_json FROM memories
      WHERE principal_id = ? AND deleted_at IS NULL AND expires_at > ? AND id > ?
      ORDER BY id LIMIT ?
    `).all(params.principalId, now, params.cursor ?? '', limit + 1) as unknown as Array<{
      id: string; principal_id: string; scope: MemoryMirrorSource['scope']; repository_key: string | null; workspace_id: string | null;
      name: string; content: string; expires_at: number; updated_at: number; provenance_json: string;
    }>;
    const batch = rows.slice(0, limit);
    const result: KnowledgeMemoryMigrationResult = {
      dryRun: params.dryRun, scanned: batch.length, copied: 0, updated: 0, unchanged: 0, skipped: 0, redacted: 0, conflicts: [], pendingBefore,
      ...(rows.length > limit && batch.length > 0 ? { nextCursor: batch[batch.length - 1]!.id } : {})
    };
    const toIndex: Array<{ id: string; generation: number; title: string; content: string }> = [];
    const run = (): void => {
      for (const row of batch) {
        const tags = (this.database.prepare('SELECT tag FROM memory_tags WHERE principal_id = ? AND memory_id = ?').all(params.principalId, row.id) as unknown as { tag: string }[]).map((tag) => tag.tag);
        const memory: MemoryMirrorSource = {
          id: row.id, principalId: row.principal_id, scope: row.scope, repositoryKey: row.repository_key, workspaceId: row.workspace_id,
          name: row.name, content: row.content, tags, expiresAt: row.expires_at, updatedAt: row.updated_at, provenance: JSON.parse(row.provenance_json) as Provenance
        };
        const outcome = this.mirrorMemoryInTransaction(memory, params.cleaner(memory), { dryRun: params.dryRun, revive: false, now });
        if (outcome.redacted && outcome.outcome !== 'unchanged' && outcome.outcome !== 'skipped') result.redacted += 1;
        if (outcome.outcome === 'conflict') {
          if (result.conflicts.length < KNOWLEDGE_MEMORY_MIGRATION_LIMITS.maxReportedConflicts) {
            result.conflicts.push({ memoryId: row.id, scope: row.scope, reason: outcome.reason });
          }
          continue;
        }
        result[outcome.outcome] += 1;
        if (outcome.outcome !== 'unchanged' && outcome.outcome !== 'skipped' && outcome.index) toIndex.push(outcome.index);
      }
    };
    if (params.dryRun) {
      run();
      return result;
    }
    this.database.exec('BEGIN IMMEDIATE');
    try {
      run();
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    this.indexMirrors(params.principalId, toIndex);
    return result;
  }

  createLink(params: CreateKnowledgeLinkParams): KnowledgeLink {
    if (params.sourceId === params.targetId) {
      throw new Error('cannot link a knowledge item to itself');
    }
    const now = Date.now();
    const relation = params.relation ?? 'relates-to';
    const origin = params.origin ?? 'manual';

    this.database.exec('BEGIN IMMEDIATE');
    try {
      // Validate both endpoints belong to principal and are not deleted
      const source = this.database.prepare(`
        SELECT id FROM knowledge_items
        WHERE id = ? AND principal_id = ? AND deleted_at IS NULL
      `).get(params.sourceId, params.principalId);

      const target = this.database.prepare(`
        SELECT id FROM knowledge_items
        WHERE id = ? AND principal_id = ? AND deleted_at IS NULL
      `).get(params.targetId, params.principalId);

      if (!source || !target) {
        throw new Error('source or target knowledge item not found or inaccessible');
      }

      const linkId = `knl_${randomBytes(12).toString('hex')}`;
      this.database.prepare(`
        INSERT INTO knowledge_links
        (id, principal_id, source_id, target_id, relation, origin, generation, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(principal_id, source_id, target_id, relation) DO UPDATE SET
          origin = excluded.origin,
          generation = knowledge_links.generation + 1
      `).run(linkId, params.principalId, params.sourceId, params.targetId, relation, origin, now);

      interface LinkRow {
        id: string;
        principal_id: string;
        source_id: string;
        target_id: string;
        relation: KnowledgeRelation;
        origin: 'manual' | 'wikilink';
        generation: number;
        created_at: number;
      }

      const row = this.database.prepare(`
        SELECT * FROM knowledge_links
        WHERE principal_id = ? AND source_id = ? AND target_id = ? AND relation = ?
      `).get(params.principalId, params.sourceId, params.targetId, relation) as unknown as LinkRow;

      this.database.exec('COMMIT');

      return {
        id: row.id,
        principalId: row.principal_id,
        sourceId: row.source_id,
        targetId: row.target_id,
        relation: row.relation,
        origin: row.origin,
        createdAt: row.created_at,
        generation: row.generation
      };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  deleteLink(params: DeleteKnowledgeLinkParams): boolean {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      if (params.linkId) {
        const res = this.database.prepare(`
          DELETE FROM knowledge_links
          WHERE id = ? AND principal_id = ?
        `).run(params.linkId, params.principalId);
        this.database.exec('COMMIT');
        return res.changes > 0;
      }
      if (params.sourceId && params.targetId) {
        let sql = 'DELETE FROM knowledge_links WHERE principal_id = ? AND source_id = ? AND target_id = ?';
        const args: string[] = [params.principalId, params.sourceId, params.targetId];
        if (params.relation) {
          sql += ' AND relation = ?';
          args.push(params.relation);
        }
        const res = this.database.prepare(sql).run(...args);
        this.database.exec('COMMIT');
        return res.changes > 0;
      }
      this.database.exec('ROLLBACK');
      return false;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  searchItems(params: SearchKnowledgeParams): { results: KnowledgeSearchResultItem[]; nextCursor?: string } {
    return this.searchEngine.search(params);
  }

  getGraph(params: KnowledgeGraphQueryParams): KnowledgeGraphResult {
    return this.graphService.getGraph(params);
  }
}
