import type { BffEnvelope } from '@/lib/bff-query';
import type { CreateKnowledgeValues } from './knowledge-form-schema';
import type { KnowledgeKind, KnowledgeScope } from './knowledge-search';

export { CREATE_SCOPES, type CreateScope, KNOWLEDGE_KINDS, KNOWLEDGE_SCOPES, type KnowledgeKind, type KnowledgeScope, type KnowledgeSearch, listQuery, searchBody } from './knowledge-search';

/**
 * Knowledge projections (`knowledgeItemKeys`, `knowledgeLinkKeys` and the graph mapping in
 * `apps/api/src/dashboard-response.ts`) and the bounds of the runner's input schemas
 * (`knowledge_dashboard_*` in `packages/contracts/src/internal-runner-api.ts`), mirrored so
 * the forms refuse what the server would.
 */
export const JOURNAL_TYPES = ['engineering-log', 'decision-record', 'session-reflection'] as const;
export type JournalType = (typeof JOURNAL_TYPES)[number];

export const KIND_LABELS: Record<KnowledgeKind, string> = { memory: 'Memory', journal: 'Journal', note: 'Note', runbook: 'Runbook' };
export const SCOPE_LABELS: Record<KnowledgeScope, string> = { owner: 'Owner', project: 'Project', workspace: 'Workspace', repository: 'Repository' };
export const JOURNAL_TYPE_LABELS: Record<JournalType, string> = { 'engineering-log': 'Engineering log', 'decision-record': 'Decision record', 'session-reflection': 'Session reflection' };

export type KnowledgeLink = { id: string; sourceId?: string; targetId?: string; relation?: string; origin?: string; generation?: number; createdAt?: number };

export type KnowledgeItem = {
  id: string;
  kind?: string;
  scope?: string;
  projectId?: string | null;
  workspaceId?: string | null;
  /** A repository item's key: the SHA-256 of its lower-cased repository URL, never the URL. */
  repositoryKey?: string | null;
  /** Set on the copy of a legacy memory note (memories_* or the memory migration). */
  sourceMemoryId?: string | null;
  title?: string;
  content?: string;
  journalType?: string | null;
  occurredAt?: number | null;
  generation?: number;
  createdAt?: number;
  updatedAt?: number;
  tags?: string[];
  outboundLinks?: KnowledgeLink[];
  backlinks?: KnowledgeLink[];
};

export type KnowledgeSearchResult = { item: KnowledgeItem; relevancePercent?: number; matchMode?: string };
export type KnowledgeRow = { item: KnowledgeItem; match?: { relevancePercent?: number; matchMode?: string } };

export type KnowledgeGraphNode = { id: string; kind?: string; scope?: string; title?: string; journalType?: string; tags?: string[]; updatedAt?: number };
export type KnowledgeGraph = { nodes: KnowledgeGraphNode[]; edges: KnowledgeLink[]; truncated: boolean };

export const TITLE_MAX = 120;
export const CONTENT_MAX = 262_144;
export const TAGS_MAX = 16;
export const SEARCH_MAX = 512;
function isItem(value: unknown): value is KnowledgeItem {
  return Boolean(value) && typeof (value as { id?: unknown }).id === 'string';
}

/** List rows from either answer: `{ items }` from `GET /knowledge`, `{ results }` from `POST /knowledge/search`. */
export function knowledgeRows(body: unknown): KnowledgeRow[] {
  const data = (body as BffEnvelope<Record<string, unknown>> | undefined)?.data;
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.results)) {
    return (data.results as KnowledgeSearchResult[]).filter((result) => isItem(result?.item)).map((result) => ({
      item: result.item,
      match: { ...(typeof result.relevancePercent === 'number' ? { relevancePercent: result.relevancePercent } : {}), ...(typeof result.matchMode === 'string' ? { matchMode: result.matchMode } : {}) }
    }));
  }
  return Array.isArray(data.items) ? (data.items as unknown[]).filter(isItem).map((item) => ({ item })) : [];
}

export function knowledgeGraph(body: unknown): KnowledgeGraph {
  const data = (body as BffEnvelope<Partial<KnowledgeGraph>> | undefined)?.data;
  const nodes = Array.isArray(data?.nodes) ? data.nodes.filter((node): node is KnowledgeGraphNode => isItem(node)) : [];
  const edges = Array.isArray(data?.edges) ? data.edges.filter((edge): edge is KnowledgeLink => Boolean(edge) && typeof edge.sourceId === 'string' && typeof edge.targetId === 'string') : [];
  return { nodes, edges, truncated: data?.truncated === true };
}

export function knowledgeItem(body: unknown): KnowledgeItem | undefined {
  const data = (body as BffEnvelope<unknown> | undefined)?.data;
  return isItem(data) ? data : undefined;
}

export function itemTitle(item: { id: string; title?: string | undefined }): string {
  return typeof item.title === 'string' && item.title.trim() ? item.title : item.id;
}

/** Comma-separated tags: trimmed, empty entries dropped, duplicates removed. */
export function parseTags(raw: string): string[] {
  return [...new Set(raw.split(',').map((tag) => tag.trim()).filter(Boolean))];
}

export const CREATE_DEFAULTS: CreateKnowledgeValues = { kind: 'memory', scope: 'owner', projectId: '', workspaceId: '', journalType: 'engineering-log', title: '', tags: '', content: '' };

/** The `POST /knowledge` body: only schema fields, scope ids only for their scope, `expectedGeneration: 0`. */
export function createBody(values: CreateKnowledgeValues) {
  return {
    kind: values.kind,
    scope: values.scope,
    ...(values.scope === 'project' ? { projectId: values.projectId } : {}),
    ...(values.scope === 'workspace' ? { workspaceId: values.workspaceId.trim() } : {}),
    title: values.title.trim(),
    content: values.content,
    ...(values.kind === 'journal' ? { journalType: values.journalType } : {}),
    tags: parseTags(values.tags),
    expectedGeneration: 0 as const
  };
}

/** The `POST /knowledge/memory-migration` answer (`KnowledgeMemoryMigrationResultSchema`). */
export type MemoryMigrationConflict = { memoryId: string; scope: string; reason: string };
export type MemoryMigrationResult = {
  dryRun: boolean;
  scanned: number;
  copied: number;
  updated: number;
  unchanged: number;
  skipped: number;
  redacted: number;
  pendingBefore: number;
  conflicts: MemoryMigrationConflict[];
  nextCursor?: string;
};
export type MemoryMigrationInput = { dryRun: boolean; limit?: number; cursor?: string };
export const MEMORY_MIGRATION_PATH = '/knowledge/memory-migration';
export const MEMORY_MIGRATION_BATCH = 100;

export const MIGRATION_REASON_LABELS: Record<string, string> = {
  title_in_use: 'Another active memory in the same scope already has this title. Rename one, then run again.',
  invalid_title: 'The title is empty once secrets are removed. Rename the note, then run again.',
  workspace_gone: 'Its workspace no longer exists, so a workspace copy has nowhere to live.'
};

const COUNT_KEYS = ['scanned', 'copied', 'updated', 'unchanged', 'skipped', 'redacted', 'pendingBefore'] as const;

/** The migration answer, or undefined when the body is not one (every count present and whole). */
export function memoryMigrationResult(body: unknown): MemoryMigrationResult | undefined {
  const data = (body as BffEnvelope<Record<string, unknown>> | undefined)?.data;
  if (!data || typeof data !== 'object' || typeof data.dryRun !== 'boolean') return undefined;
  if (!COUNT_KEYS.every((key) => Number.isInteger(data[key]) && (data[key] as number) >= 0)) return undefined;
  const conflicts = Array.isArray(data.conflicts)
    ? (data.conflicts as unknown[]).filter((entry): entry is MemoryMigrationConflict =>
      Boolean(entry) && typeof (entry as MemoryMigrationConflict).memoryId === 'string' && typeof (entry as MemoryMigrationConflict).reason === 'string')
    : [];
  return {
    dryRun: data.dryRun, conflicts,
    ...Object.fromEntries(COUNT_KEYS.map((key) => [key, data[key] as number])) as Pick<MemoryMigrationResult, (typeof COUNT_KEYS)[number]>,
    ...(typeof data.nextCursor === 'string' ? { nextCursor: data.nextCursor } : {})
  };
}

/** One plain sentence for a migration answer. */
export function memoryMigrationSummary(result: MemoryMigrationResult): string {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const written = result.copied + result.updated;
  if (result.dryRun) {
    if (result.pendingBefore === 0 && written === 0) return 'Every memory note already has a knowledge copy.';
    return `This batch would copy ${plural(result.copied, 'note')} and refresh ${result.updated}. ${plural(result.pendingBefore, 'note')} still need a copy.`;
  }
  return `Copied ${plural(result.copied, 'note')} and refreshed ${result.updated}; ${result.unchanged} were already up to date.`;
}
