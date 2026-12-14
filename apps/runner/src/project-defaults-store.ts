import type { DatabaseSync } from 'node:sqlite';
import {
  PROJECT_DEFAULTS_LIMITS,
  ProjectDefaultsSchema,
  type ProjectDefaults,
  type ProjectKnowledgeSuggestion
} from '@cloud-harness/contracts';
import { opaqueId } from './metadata-records.js';

export type ProjectDefaultsRecord = {
  projectId: string;
  generation: number;
  defaults: ProjectDefaults | null;
  environmentConfirmedAt: number | null;
  updatedAt: number | null;
};

type DefaultsRow = { project_id: string; generation: number; document_json: string | null; environment_confirmed_at: number | null; updated_at: number };
type SuggestionRow = {
  id: string; project_id: string; workspace_id: string; agent_id: string; agent_generation: number; trigger: string;
  title: string; content: string; status: string; knowledge_item_id: string | null; created_at: number; decided_at: number | null;
};

export type NewProjectKnowledgeSuggestion = {
  projectId: string;
  workspaceId: string;
  agentId: string;
  generation: number;
  trigger: ProjectKnowledgeSuggestion['trigger'];
  title: string;
  content: string;
};

/**
 * The document as stored: an empty recipe list is left out, so a row saved by an owner who never
 * listed a recipe still parses under a release without the field (rollback). Reads default it to [].
 */
function storedDocument(defaults: ProjectDefaults): Partial<ProjectDefaults> {
  if (defaults.recipes.length > 0) return defaults;
  const document: Partial<ProjectDefaults> = { ...defaults };
  delete document.recipes;
  return document;
}

const iso = (value: number): string => new Date(value).toISOString();

const suggestionView = (row: SuggestionRow): ProjectKnowledgeSuggestion => ({
  suggestionId: row.id,
  projectId: row.project_id,
  workspaceId: row.workspace_id as ProjectKnowledgeSuggestion['workspaceId'],
  agentId: row.agent_id as ProjectKnowledgeSuggestion['agentId'],
  generation: row.agent_generation,
  trigger: row.trigger as ProjectKnowledgeSuggestion['trigger'],
  title: row.title,
  content: row.content,
  status: row.status as ProjectKnowledgeSuggestion['status'],
  knowledgeItemId: row.knowledge_item_id,
  createdAt: iso(row.created_at),
  decidedAt: row.decided_at === null ? null : iso(row.decided_at)
});

/**
 * Owner-set launch defaults of a Project, the workspaces opened from a Project, and the
 * owner-reviewable knowledge suggestions agent runs produce. The tables are created idempotently
 * beside the versioned metadata schema and carry no foreign keys into tables whose migrations
 * rebuild them; every read is scoped by principal and joined to the active project, and
 * `deleteProject` removes a project's rows in its own transaction.
 */
export class ProjectDefaultsStore {
  constructor(private readonly database: DatabaseSync) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS project_defaults (
        principal_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation > 0),
        document_json TEXT,
        environment_confirmed_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (principal_id, project_id)
      );
      CREATE TABLE IF NOT EXISTS project_workspaces (
        workspace_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS project_workspaces_project ON project_workspaces(principal_id, project_id);
      CREATE TABLE IF NOT EXISTS project_knowledge_suggestions (
        id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_generation INTEGER NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('failure', 'recovered')),
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'dismissed')),
        knowledge_item_id TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        UNIQUE (principal_id, agent_id, agent_generation)
      );
      CREATE INDEX IF NOT EXISTS project_knowledge_suggestions_project
        ON project_knowledge_suggestions(principal_id, project_id, status, created_at);
    `);
  }

  private activeProject(principalId: string, projectId: string): boolean {
    return Boolean(this.database.prepare("SELECT 1 FROM projects WHERE principal_id = ? AND id = ? AND state = 'ACTIVE'").get(principalId, projectId));
  }

  /** The defaults of an active project of this principal; undefined when the project is not theirs or gone. */
  get(principalId: string, projectId: string): ProjectDefaultsRecord | undefined {
    if (!this.activeProject(principalId, projectId)) return undefined;
    const row = this.database.prepare('SELECT * FROM project_defaults WHERE principal_id = ? AND project_id = ?')
      .get(principalId, projectId) as DefaultsRow | undefined;
    if (!row) return { projectId, generation: 0, defaults: null, environmentConfirmedAt: null, updatedAt: null };
    // A stored document that no longer parses (a later contract narrowed it) is refused rather than
    // partially applied, so a launch never runs on defaults the owner did not set.
    const defaults = row.document_json === null ? null : ProjectDefaultsSchema.parse(JSON.parse(row.document_json));
    return { projectId, generation: row.generation, defaults, environmentConfirmedAt: row.environment_confirmed_at, updatedAt: row.updated_at };
  }

  /** Writes defaults under compare-and-set; the caller owns validation, the transaction and the audit. */
  put(principalId: string, projectId: string, expectedGeneration: number, defaults: ProjectDefaults | null, environmentConfirmedAt: number | null, now: number): ProjectDefaultsRecord | undefined {
    const document = defaults === null ? null : JSON.stringify(storedDocument(defaults));
    if (expectedGeneration === 0) {
      const inserted = this.database.prepare(`INSERT INTO project_defaults
        (principal_id, project_id, generation, document_json, environment_confirmed_at, updated_at)
        VALUES (?, ?, 1, ?, ?, ?) ON CONFLICT DO NOTHING`).run(principalId, projectId, document, environmentConfirmedAt, now);
      if (inserted.changes !== 1) return undefined;
    } else {
      const updated = this.database.prepare(`UPDATE project_defaults
        SET generation = generation + 1, document_json = ?, environment_confirmed_at = ?, updated_at = ?
        WHERE principal_id = ? AND project_id = ? AND generation = ?`)
        .run(document, environmentConfirmedAt, now, principalId, projectId, expectedGeneration);
      if (updated.changes !== 1) return undefined;
    }
    return this.get(principalId, projectId);
  }

  bindWorkspace(principalId: string, projectId: string, workspaceId: string, now = Date.now()): void {
    this.database.prepare(`INSERT INTO project_workspaces (workspace_id, principal_id, project_id, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id) DO NOTHING`).run(workspaceId, principalId, projectId, now);
  }

  /** Whether a workspace was opened from a project, whatever state that project is in now. */
  hasWorkspaceBinding(principalId: string, workspaceId: string): boolean {
    return Boolean(this.database.prepare('SELECT 1 FROM project_workspaces WHERE principal_id = ? AND workspace_id = ?').get(principalId, workspaceId));
  }

  /** The active project a workspace was opened from; null when unbound or the project is gone. */
  projectOfWorkspace(principalId: string, workspaceId: string): string | null {
    const row = this.database.prepare(`SELECT pw.project_id FROM project_workspaces pw
      JOIN projects p ON p.principal_id = pw.principal_id AND p.id = pw.project_id
      WHERE pw.principal_id = ? AND pw.workspace_id = ? AND p.state = 'ACTIVE'`).get(principalId, workspaceId) as { project_id: string } | undefined;
    return row?.project_id ?? null;
  }

  /**
   * Records a suggestion once per agent generation. Returns undefined when one exists already or
   * the project holds the maximum number of pending suggestions, so a crash-looping agent cannot
   * flood the owner's review queue.
   */
  addSuggestion(principalId: string, input: NewProjectKnowledgeSuggestion, now = Date.now()): ProjectKnowledgeSuggestion | undefined {
    if (!this.activeProject(principalId, input.projectId)) return undefined;
    const pending = this.database.prepare(`SELECT COUNT(*) AS count FROM project_knowledge_suggestions
      WHERE principal_id = ? AND project_id = ? AND status = 'pending'`).get(principalId, input.projectId) as { count: number };
    if (pending.count >= PROJECT_DEFAULTS_LIMITS.pendingSuggestionsPerProject) return undefined;
    const id = opaqueId('kns');
    const result = this.database.prepare(`INSERT INTO project_knowledge_suggestions
      (id, principal_id, project_id, workspace_id, agent_id, agent_generation, trigger, title, content, status, knowledge_item_id, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL) ON CONFLICT DO NOTHING`)
      .run(id, principalId, input.projectId, input.workspaceId, input.agentId, input.generation, input.trigger, input.title, input.content, now);
    return result.changes === 1 ? this.suggestion(principalId, id) : undefined;
  }

  suggestion(principalId: string, suggestionId: string): ProjectKnowledgeSuggestion | undefined {
    const row = this.database.prepare(`SELECT s.* FROM project_knowledge_suggestions s
      JOIN projects p ON p.principal_id = s.principal_id AND p.id = s.project_id
      WHERE s.principal_id = ? AND s.id = ? AND p.state = 'ACTIVE'`).get(principalId, suggestionId) as SuggestionRow | undefined;
    return row ? suggestionView(row) : undefined;
  }

  suggestionForAgent(principalId: string, agentId: string, generation: number): ProjectKnowledgeSuggestion | undefined {
    const row = this.database.prepare(`SELECT s.* FROM project_knowledge_suggestions s
      JOIN projects p ON p.principal_id = s.principal_id AND p.id = s.project_id
      WHERE s.principal_id = ? AND s.agent_id = ? AND s.agent_generation = ? AND p.state = 'ACTIVE'`)
      .get(principalId, agentId, generation) as SuggestionRow | undefined;
    return row ? suggestionView(row) : undefined;
  }

  listSuggestions(principalId: string, projectId: string, status?: ProjectKnowledgeSuggestion['status'], limit = 100): ProjectKnowledgeSuggestion[] | undefined {
    if (!this.activeProject(principalId, projectId)) return undefined;
    const rows = (status
      ? this.database.prepare(`SELECT * FROM project_knowledge_suggestions WHERE principal_id = ? AND project_id = ? AND status = ?
          ORDER BY created_at DESC, id LIMIT ?`).all(principalId, projectId, status, limit)
      : this.database.prepare(`SELECT * FROM project_knowledge_suggestions WHERE principal_id = ? AND project_id = ?
          ORDER BY created_at DESC, id LIMIT ?`).all(principalId, projectId, limit)) as SuggestionRow[];
    return rows.map(suggestionView);
  }

  /** Moves a pending suggestion to its final state; undefined when it is not pending any more. */
  decideSuggestion(principalId: string, suggestionId: string, status: 'accepted' | 'dismissed', knowledgeItemId: string | null, now = Date.now()): ProjectKnowledgeSuggestion | undefined {
    const result = this.database.prepare(`UPDATE project_knowledge_suggestions SET status = ?, knowledge_item_id = ?, decided_at = ?
      WHERE principal_id = ? AND id = ? AND status = 'pending'`).run(status, knowledgeItemId, now, principalId, suggestionId);
    return result.changes === 1 ? this.suggestion(principalId, suggestionId) : undefined;
  }

  /**
   * Removes a project's defaults and suggestions inside the project deletion transaction. Workspace
   * bindings stay, so a workspace opened from a deleted project resolves to an unknown project
   * (fail closed) instead of falling back to the Global policy.
   */
  removeProject(principalId: string, projectId: string): void {
    for (const table of ['project_defaults', 'project_knowledge_suggestions']) {
      this.database.prepare(`DELETE FROM ${table} WHERE principal_id = ? AND project_id = ?`).run(principalId, projectId);
    }
  }
}
