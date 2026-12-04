import { z } from 'zod';
import { AgentExecutionIdentitySchema } from './agent-events-api.js';

/**
 * Track A durable dirty-work checkpoint contract (#682), built directly on #416's canonical
 * `AgentExecutionIdentitySchema` and stored as SHA-256 content-addressed payloads in the existing
 * `ArtifactStore`.
 *
 * Security invariants (ADR 0007):
 * - Checkpoints never contain credentials or secret values (redacted before sealing).
 * - Retention reuses `AGENT_SESSION_RETENTION_MS` (clamped to `ArtifactStore.maxRetentionMs`);
 *   no separate retention env key is introduced.
 * - Restore fails closed on unknown effects (`outcomeUnknown`), truncated patches, stale
 *   workspace generation (`STALE_GENERATION`), dirty target trees (`CONFLICT`), or mismatched
 *   base commit (`STALE_HEAD`).
 */
export const AGENT_CHECKPOINT_CONTRACT_VERSION = 1 as const;

const instant = z.iso.datetime({ offset: true });
const decimalCursor = z.string().regex(/^(?:0|[1-9]\d*)$/);

export const AgentCheckpointIdSchema = z.string().regex(/^chk_[A-Za-z0-9_-]{20,80}$/u);
export const AgentCheckpointArtifactIdSchema = z.string().regex(/^art_[A-Za-z0-9_-]{20,80}$/u);
export const AgentCheckpointGitOidSchema = z.string().regex(/^[a-f0-9]{40}$/u);
export const AgentCheckpointSha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const AgentCheckpointEffectsSchema = z.object({
  intent: z.number().int().nonnegative(),
  dispatched: z.number().int().nonnegative(),
  applied: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative()
}).strict();

export const AgentCheckpointDirtyWorkSchema = z.object({
  hasChanges: z.boolean(),
  statusSummary: z.string().max(16_384),
  unifiedPatch: z.string().max(524_288),
  patchSha256: AgentCheckpointSha256Schema,
  truncated: z.boolean()
}).strict();

export const AgentCheckpointManifestSchema = z.object({
  contractVersion: z.literal(AGENT_CHECKPOINT_CONTRACT_VERSION),
  checkpointId: AgentCheckpointIdSchema,
  identity: AgentExecutionIdentitySchema,
  workspaceGeneration: z.number().int().positive(),
  repositoryId: z.string().min(1).max(200).nullable(),
  repositoryAlias: z.string().min(1).max(200).nullable(),
  baseHeadOid: AgentCheckpointGitOidSchema,
  branch: z.string().min(1).max(256).nullable(),
  effects: AgentCheckpointEffectsSchema,
  outcomeUnknown: z.boolean(),
  eventCursor: decimalCursor,
  lineageCommittedMicros: z.number().int().nonnegative().nullable(),
  dirtyWork: AgentCheckpointDirtyWorkSchema,
  sealedAt: instant,
  expiresAt: instant
}).strict();

export const AgentCheckpointSummarySchema = z.object({
  checkpointId: AgentCheckpointIdSchema,
  artifactId: AgentCheckpointArtifactIdSchema,
  artifactSha256: AgentCheckpointSha256Schema,
  identity: AgentExecutionIdentitySchema,
  workspaceGeneration: z.number().int().positive(),
  baseHeadOid: AgentCheckpointGitOidSchema,
  branch: z.string().min(1).max(256).nullable(),
  hasChanges: z.boolean(),
  truncated: z.boolean(),
  outcomeUnknown: z.boolean(),
  eventCursor: decimalCursor,
  lineageCommittedMicros: z.number().int().nonnegative().nullable(),
  sealedAt: instant,
  expiresAt: instant
}).strict();

export type AgentCheckpointId = z.infer<typeof AgentCheckpointIdSchema>;
export type AgentCheckpointDirtyWork = z.infer<typeof AgentCheckpointDirtyWorkSchema>;
export type AgentCheckpointManifest = z.infer<typeof AgentCheckpointManifestSchema>;
export type AgentCheckpointSummary = z.infer<typeof AgentCheckpointSummarySchema>;
