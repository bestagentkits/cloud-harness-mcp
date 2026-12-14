import { z } from 'zod';
import { ProvenanceSchema } from './runner-api.js';

export const KnowledgeItemIdSchema = z.string().regex(/^kn_[A-Za-z0-9_-]{10,80}$/, 'invalid knowledge item identifier');
export const KnowledgeLinkIdSchema = z.string().regex(/^knl_[A-Za-z0-9_-]{10,80}$/, 'invalid knowledge link identifier');
export const ProjectIdSchema = z.string().regex(/^prj_[A-Za-z0-9_-]{20,80}$/, 'invalid project identifier');

/**
 * `memory` is a titled note that is unique per scope, `journal` a dated entry, `note` a reference note
 * (an accepted post-run suggestion is saved as one) and `runbook` a hand-written procedure. Titles of
 * `note`, `runbook` and `journal` items are not unique, so two notes with the same title never collide.
 */
export const KnowledgeKindSchema = z.enum(['memory', 'journal', 'note', 'runbook']);
export type KnowledgeKind = z.infer<typeof KnowledgeKindSchema>;
export const KNOWLEDGE_KINDS = KnowledgeKindSchema.options;

/**
 * `repository` items belong to one repository checkout: the runner keys them by the SHA-256 of the
 * lower-cased checkout URL, the same key the legacy `memories_*` repository scope uses, so a
 * multi-repository workspace never mixes one repository's notes into another's.
 */
export const KnowledgeScopeSchema = z.enum(['owner', 'project', 'workspace', 'repository']);
export type KnowledgeScope = z.infer<typeof KnowledgeScopeSchema>;

/** The runner-derived repository key: lower-case hex SHA-256. Never accepted from a caller. */
export const KnowledgeRepositoryKeySchema = z.string().regex(/^[a-f0-9]{64}$/, 'invalid repository key');
/** The legacy memory note a knowledge item was copied from by the memories-to-knowledge migration. */
export const KnowledgeSourceMemoryIdSchema = z.string().regex(/^mem_[A-Za-z0-9_-]{10,80}$/, 'invalid memory identifier');

export const JournalTypeSchema = z.enum(['engineering-log', 'decision-record', 'session-reflection']);
export type JournalType = z.infer<typeof JournalTypeSchema>;

export const KnowledgeRelationSchema = z.enum(['relates-to', 'references', 'supports', 'contradicts', 'supersedes']);
export type KnowledgeRelation = z.infer<typeof KnowledgeRelationSchema>;

export const KnowledgeLinkOriginSchema = z.enum(['manual', 'wikilink']);
export type KnowledgeLinkOrigin = z.infer<typeof KnowledgeLinkOriginSchema>;

export const KnowledgeTagSchema = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9._/-]+$/, 'invalid tag format');

export const KnowledgeItemSchema = z.object({
  id: KnowledgeItemIdSchema,
  principalId: z.string().min(1).max(100),
  kind: KnowledgeKindSchema,
  scope: KnowledgeScopeSchema,
  projectId: z.string().nullable().optional(),
  workspaceId: z.string().nullable().optional(),
  repositoryKey: KnowledgeRepositoryKeySchema.nullable().optional(),
  sourceMemoryId: KnowledgeSourceMemoryIdSchema.nullable().optional(),
  title: z.string().min(1).max(120),
  content: z.string().max(262_144),
  contentSha256: z.string().length(64),
  journalType: JournalTypeSchema.nullable().optional(),
  occurredAt: z.number().int().positive().nullable().optional(),
  generation: z.number().int().positive(),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().nullable().optional(),
  deletedAt: z.number().int().positive().nullable().optional(),
  tags: z.array(KnowledgeTagSchema).max(16).default([]),
  provenance: ProvenanceSchema.optional()
}).strict().superRefine((val, ctx) => {
  if (val.scope === 'owner' && (val.projectId || val.workspaceId)) {
    ctx.addIssue({ code: 'custom', message: 'owner-scoped item cannot have projectId or workspaceId' });
  }
  if (val.scope === 'project' && (!val.projectId || val.workspaceId)) {
    ctx.addIssue({ code: 'custom', message: 'project-scoped item must have projectId and no workspaceId' });
  }
  if (val.scope === 'workspace' && !val.workspaceId) {
    ctx.addIssue({ code: 'custom', message: 'workspace-scoped item must have workspaceId' });
  }
  if (val.scope === 'repository' && (!val.repositoryKey || val.projectId || val.workspaceId)) {
    ctx.addIssue({ code: 'custom', message: 'repository-scoped item must have repositoryKey and no projectId or workspaceId' });
  }
  if (val.scope !== 'repository' && val.repositoryKey) {
    ctx.addIssue({ code: 'custom', message: 'only a repository-scoped item has repositoryKey' });
  }
  if (val.kind === 'journal' && (!val.journalType || !val.occurredAt)) {
    ctx.addIssue({ code: 'custom', message: 'journal item must have journalType and occurredAt' });
  }
  if (val.kind !== 'journal' && val.journalType) {
    ctx.addIssue({ code: 'custom', message: `${val.kind} item cannot have journalType` });
  }
});
export type KnowledgeItem = z.infer<typeof KnowledgeItemSchema>;

export const KnowledgeLinkSchema = z.object({
  id: KnowledgeLinkIdSchema,
  principalId: z.string().min(1).max(100),
  sourceId: KnowledgeItemIdSchema,
  targetId: KnowledgeItemIdSchema,
  relation: KnowledgeRelationSchema,
  origin: KnowledgeLinkOriginSchema,
  createdAt: z.number().int().positive(),
  generation: z.number().int().positive()
}).strict();
export type KnowledgeLink = z.infer<typeof KnowledgeLinkSchema>;

export const KnowledgeSearchMatchModeSchema = z.enum(['hybrid', 'lexical', 'semantic', 'lexical_fallback']);
export type KnowledgeSearchMatchMode = z.infer<typeof KnowledgeSearchMatchModeSchema>;

export const KnowledgeSearchResultItemSchema = z.object({
  item: KnowledgeItemSchema,
  relevancePercent: z.number().min(0).max(100),
  matchMode: KnowledgeSearchMatchModeSchema,
  ftsRank: z.number().optional(),
  semanticRank: z.number().optional(),
  snippet: z.string().optional()
}).strict();
export type KnowledgeSearchResultItem = z.infer<typeof KnowledgeSearchResultItemSchema>;

export const KnowledgeGraphNodeSchema = z.object({
  id: KnowledgeItemIdSchema,
  kind: KnowledgeKindSchema,
  scope: KnowledgeScopeSchema,
  title: z.string(),
  journalType: JournalTypeSchema.nullable().optional(),
  tags: z.array(z.string()),
  updatedAt: z.number()
}).strict();
export type KnowledgeGraphNode = z.infer<typeof KnowledgeGraphNodeSchema>;

export const KnowledgeGraphEdgeSchema = z.object({
  id: KnowledgeLinkIdSchema,
  sourceId: KnowledgeItemIdSchema,
  targetId: KnowledgeItemIdSchema,
  relation: KnowledgeRelationSchema,
  origin: KnowledgeLinkOriginSchema
}).strict();
export type KnowledgeGraphEdge = z.infer<typeof KnowledgeGraphEdgeSchema>;

export const KnowledgeGraphResultSchema = z.object({
  nodes: z.array(KnowledgeGraphNodeSchema),
  edges: z.array(KnowledgeGraphEdgeSchema),
  truncated: z.boolean().default(false)
}).strict();
export type KnowledgeGraphResult = z.infer<typeof KnowledgeGraphResultSchema>;

export const KnowledgeConflictStateSchema = z.object({
  baseGeneration: z.number().int().nonnegative(),
  currentGeneration: z.number().int().positive(),
  currentContent: z.string(),
  yoursContent: z.string(),
  updatedAt: z.number()
}).strict();
export type KnowledgeConflictState = z.infer<typeof KnowledgeConflictStateSchema>;

/**
 * The owner-initiated copy of legacy `memories_*` notes into knowledge items. It is bounded per call
 * (`limit` notes after `cursor`), idempotent (a note maps to one deterministic item, so a rerun
 * reports it unchanged), never deletes or edits a source note, and redacts secret values before
 * anything is written. `dryRun` reports the same counts without writing.
 */
export const KNOWLEDGE_MEMORY_MIGRATION_LIMITS = { defaultBatch: 100, maxBatch: 500, maxReportedConflicts: 50 } as const;

export const KnowledgeMemoryMigrationInputSchema = z.object({
  dryRun: z.boolean().default(true),
  limit: z.number().int().min(1).max(KNOWLEDGE_MEMORY_MIGRATION_LIMITS.maxBatch).default(KNOWLEDGE_MEMORY_MIGRATION_LIMITS.defaultBatch),
  cursor: KnowledgeSourceMemoryIdSchema.optional()
}).strict();
export type KnowledgeMemoryMigrationInput = z.infer<typeof KnowledgeMemoryMigrationInputSchema>;

export const KnowledgeMemoryMigrationConflictSchema = z.object({
  memoryId: KnowledgeSourceMemoryIdSchema,
  scope: z.enum(['owner', 'repository', 'workspace']),
  reason: z.enum(['title_in_use', 'invalid_title', 'workspace_gone'])
}).strict();
export type KnowledgeMemoryMigrationConflict = z.infer<typeof KnowledgeMemoryMigrationConflictSchema>;

export const KnowledgeMemoryMigrationResultSchema = z.object({
  dryRun: z.boolean(),
  scanned: z.number().int().nonnegative(),
  copied: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  redacted: z.number().int().nonnegative(),
  conflicts: z.array(KnowledgeMemoryMigrationConflictSchema).max(KNOWLEDGE_MEMORY_MIGRATION_LIMITS.maxReportedConflicts),
  pendingBefore: z.number().int().nonnegative(),
  nextCursor: KnowledgeSourceMemoryIdSchema.optional()
}).strict();
export type KnowledgeMemoryMigrationResult = z.infer<typeof KnowledgeMemoryMigrationResultSchema>;
