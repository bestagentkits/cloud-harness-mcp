import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AGENT_CHECKPOINT_CONTRACT_VERSION,
  AgentCheckpointIdSchema,
  AgentCheckpointManifestSchema,
  AgentCheckpointSummarySchema,
  HarnessError,
  type AgentCheckpointManifest,
  type AgentCheckpointSummary
} from '@cloud-harness/contracts';
import { buildAgentExecutionIdentity } from './agent-event-store.js';
import type { AgentStateRepository } from './agent-state-repository.js';
import { ArtifactStoreError, type ArtifactStore } from './artifact-store.js';
import type { ModelSpendLedger } from './model-spend-ledger.js';
import type { SecretSnapshotRedactor } from './output-redactor.js';
import type { WorkspaceRecord } from './state-store.js';

const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;

type CheckpointRow = {
  checkpoint_id: string;
  principal_id: string;
  workspace_id: string;
  workspace_generation: number;
  lineage_root_id: string;
  run_id: string;
  attempt_id: string;
  agent_id: string;
  agent_generation: number;
  artifact_id: string;
  artifact_sha256: string;
  base_head_oid: string;
  branch: string | null;
  has_changes: number;
  truncated: number;
  outcome_unknown: number;
  event_cursor: string;
  lineage_committed_micros: number | null;
  mission_id: string | null;
  created_at: number;
  expires_at: number;
};

/**
 * Additive, rollback-safe metadata index for Track A dirty-work checkpoints (#682).
 * No schema version bump and no foreign keys: an older release ignores the table and a code-only
 * rollback requires no data change. Payloads live in `ArtifactStore` (content-addressed SHA-256).
 */
export function initializeAgentCheckpointSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      workspace_generation INTEGER NOT NULL CHECK(workspace_generation > 0),
      lineage_root_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_generation INTEGER NOT NULL CHECK(agent_generation > 0),
      artifact_id TEXT NOT NULL,
      artifact_sha256 TEXT NOT NULL,
      base_head_oid TEXT NOT NULL,
      branch TEXT,
      has_changes INTEGER NOT NULL CHECK(has_changes IN (0, 1)),
      truncated INTEGER NOT NULL CHECK(truncated IN (0, 1)),
      outcome_unknown INTEGER NOT NULL CHECK(outcome_unknown IN (0, 1)),
      event_cursor TEXT NOT NULL,
      lineage_committed_micros INTEGER CHECK(lineage_committed_micros IS NULL OR lineage_committed_micros >= 0),
      mission_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_checkpoints_principal_lineage
      ON agent_checkpoints(principal_id, lineage_root_id, created_at DESC, checkpoint_id DESC);
    CREATE INDEX IF NOT EXISTS agent_checkpoints_principal_agent
      ON agent_checkpoints(principal_id, workspace_id, agent_id, created_at DESC, checkpoint_id DESC);
    CREATE INDEX IF NOT EXISTS agent_checkpoints_expires
      ON agent_checkpoints(expires_at);
  `);
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function assertValidTimestamp(value: number, label = 'checkpoint timestamp'): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMESTAMP_MS) {
    throw new HarnessError('INVALID_INPUT', `${label} is out of bounds`);
  }
}

/**
 * Redacts workspace secret snapshots and common credential shapes from unified diffs and status
 * summaries before hashing or writing to `ArtifactStore`:
 * - PEM private keys;
 * - Bearer tokens;
 * - Double- or single-quoted assignments (JSON, JS/TS, YAML, shell env) with optional key prefixes
 *   such as `GITHUB_TOKEN="..."`, `OPENAI_API_KEY = '...'`, `"github_token": "..."`, `password: '...'`;
 * - Unquoted `key=value` / `key: value` assignments with optional key prefixes (`GITHUB_TOKEN=...`).
 */
function redactCheckpointText(text: string, redactor?: SecretSnapshotRedactor): string {
  const afterSnapshot = redactor ? redactor.sanitizeString(text) : text;
  const key = '(?!REDACTED_SECRET\\b)[A-Za-z0-9_.-]{0,40}(?:api[_-]?key|token|secret|password)';
  return afterSnapshot
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[REDACTED]')
    .replace(new RegExp(`(["']?\\b${key}["']?\\s*[:=]\\s*")(?!\\[REDACTED)[^"\\r\\n\\\\]{8,}(")`, 'gi'), '$1[REDACTED]$2')
    .replace(new RegExp(`(["']?\\b${key}["']?\\s*[:=]\\s*')(?!\\[REDACTED)[^'\\r\\n\\\\]{8,}(')`, 'gi'), '$1[REDACTED]$2')
    .replace(new RegExp(`(\\b${key}\\s*[:=]\\s*)(?!\\[REDACTED)[^\\s,;'"}\\]]{8,}`, 'gi'), '$1[REDACTED]');
}

function mapArtifactError(error: unknown): never {
  if (error instanceof ArtifactStoreError) {
    const status = error.code === 'NOT_FOUND' ? 404
      : error.code === 'CONFLICT' ? 409
      : error.code === 'LIMIT_EXCEEDED' ? 429
      : 400;
    throw new HarnessError(error.code, error.message, status, false);
  }
  throw error;
}

function summaryFromRow(row: CheckpointRow): AgentCheckpointSummary {
  const identity = buildAgentExecutionIdentity({
    agentId: row.agent_id,
    generation: row.agent_generation,
    workspaceId: row.workspace_id,
    lineageRootId: row.lineage_root_id,
    missionId: row.mission_id
  });
  return AgentCheckpointSummarySchema.parse({
    checkpointId: row.checkpoint_id,
    artifactId: row.artifact_id,
    artifactSha256: row.artifact_sha256,
    identity,
    workspaceGeneration: row.workspace_generation,
    baseHeadOid: row.base_head_oid,
    branch: row.branch,
    hasChanges: row.has_changes === 1,
    truncated: row.truncated === 1,
    outcomeUnknown: row.outcome_unknown === 1,
    eventCursor: row.event_cursor,
    lineageCommittedMicros: row.lineage_committed_micros,
    sealedAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString()
  });
}

export type SealAgentCheckpointInput = {
  principalId: string;
  workspace: WorkspaceRecord;
  expectedWorkspaceGeneration: number;
  agentId: string;
  baseHeadOid: string;
  branch?: string | null;
  repositoryId?: string | null;
  repositoryAlias?: string | null;
  statusSummary: string;
  unifiedPatch: string;
  hasChanges: boolean;
  truncated?: boolean;
  missionId?: string | null;
  redactor?: SecretSnapshotRedactor;
  now?: number;
};

export type VerifyRestorePreconditionsInput = {
  checkpointId: string;
  targetWorkspace: WorkspaceRecord;
  expectedWorkspaceGeneration: number;
  targetHeadOid: string;
  targetWorkingTreeClean: boolean;
  now?: number;
};

/**
 * Track A durable dirty-work checkpoint store (#682).
 *
 * Seals redacted, SHA-256 content-addressed dirty-work manifests in the existing `ArtifactStore`
 * inside a single atomic transaction alongside the `agent_checkpoints` metadata index, bound to
 * #416's `AgentExecutionIdentity`, #416's event watermark cursor, and #727's cumulative lineage
 * spend. Retention reuses `AGENT_SESSION_RETENTION_MS` clamped to `ArtifactStore.maxRetentionMs`.
 */
export class AgentCheckpointStore {
  constructor(
    private readonly database: DatabaseSync,
    private readonly artifacts: ArtifactStore,
    private readonly repository: AgentStateRepository,
    private readonly spendLedger: ModelSpendLedger,
    private readonly options: {
      missionsEnabled: boolean;
      sessionRetentionMs: number;
    }
  ) {
    initializeAgentCheckpointSchema(database);
  }

  /**
   * Seals a verified, credential-free dirty-work checkpoint into `ArtifactStore` and indexes its
   * identity/provenance metadata in `agent_checkpoints` inside one atomic SQLite transaction.
   */
  seal(input: SealAgentCheckpointInput): AgentCheckpointSummary {
    if (!this.options.missionsEnabled) {
      throw new HarnessError('NOT_SUPPORTED', 'agent checkpoints need AGENT_MISSIONS_ENABLED, which is off on this instance', 400, false);
    }
    const now = input.now ?? Date.now();
    assertValidTimestamp(now);
    if (input.workspace.ownerId !== input.principalId) {
      throw new HarnessError('NOT_FOUND', 'workspace was not found', 404, false);
    }
    if (input.workspace.generation !== input.expectedWorkspaceGeneration) {
      throw new HarnessError('STALE_GENERATION', 'workspace generation changed before checkpoint seal', 409, false);
    }
    const agent = this.repository.findAgent(input.principalId, input.workspace.id, input.agentId);
    if (!agent) {
      throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
    }
    const ledgerEntry = this.spendLedger.find(agent.gatewayLeaseId);
    const lineageRootId = ledgerEntry?.lineageRootId ?? this.repository.spendLineageRoot(
      agent.ownerId,
      agent.workspaceId,
      agent.id,
      (leaseId) => this.spendLedger.find(leaseId)?.lineageRootId ?? null
    );
    const identity = buildAgentExecutionIdentity({
      agentId: agent.id,
      generation: agent.generation,
      workspaceId: agent.workspaceId,
      lineageRootId,
      missionId: input.missionId ?? null
    });
    const { mutations } = this.repository.effectCounts(agent.ownerId, agent.workspaceId, agent.id, agent.generation);
    const outcomeUnknown = agent.outcomeUnknown || mutations.DISPATCHED > 0 || mutations.UNKNOWN > 0;
    const watermark = this.repository.logWatermark(agent.ownerId, agent.workspaceId, agent.id, agent.generation);
    const eventCursor = String(watermark?.nextCursor ?? 0);
    const lineageCommittedMicros = ledgerEntry
      ? this.spendLedger.lineageTotals(input.principalId, lineageRootId).committedMicros
      : null;

    // Redact known workspace secrets and credential patterns BEFORE computing digests or writing disk.
    const statusSummary = redactCheckpointText(input.statusSummary, input.redactor);
    const unifiedPatch = redactCheckpointText(input.unifiedPatch, input.redactor);
    const patchSha256 = sha256Hex(unifiedPatch);
    const checkpointId = AgentCheckpointIdSchema.parse(`chk_${randomBytes(18).toString('base64url')}`);
    const retentionMs = Math.min(this.options.sessionRetentionMs, this.artifacts.maxRetentionMs);
    const expiresAt = now + retentionMs;
    assertValidTimestamp(expiresAt, 'checkpoint expiry');

    const manifest = AgentCheckpointManifestSchema.parse({
      contractVersion: AGENT_CHECKPOINT_CONTRACT_VERSION,
      checkpointId,
      identity,
      workspaceGeneration: input.workspace.generation,
      repositoryId: input.repositoryId ?? null,
      repositoryAlias: input.repositoryAlias ?? null,
      baseHeadOid: input.baseHeadOid,
      branch: input.branch ?? null,
      effects: {
        intent: mutations.INTENT,
        dispatched: mutations.DISPATCHED,
        applied: mutations.APPLIED,
        rejected: mutations.REJECTED,
        unknown: mutations.UNKNOWN
      },
      outcomeUnknown,
      eventCursor,
      lineageCommittedMicros,
      dirtyWork: {
        hasChanges: input.hasChanges,
        statusSummary,
        unifiedPatch,
        patchSha256,
        truncated: input.truncated ?? false
      },
      sealedAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAt).toISOString()
    });

    const content = Buffer.from(JSON.stringify(manifest), 'utf8');
    try {
      // Artifact creation and checkpoint metadata insert run inside ArtifactStore.create's single
      // BEGIN IMMEDIATE transaction, so any DB failure rolls back both and discards the staged file.
      this.artifacts.create(input.principalId, {
        logicalName: `checkpoint-${checkpointId}.json`,
        content,
        workspaceId: input.workspace.id,
        ...(input.repositoryId ? { repositoryId: input.repositoryId } : {}),
        ...(input.repositoryAlias ? { repositoryAlias: input.repositoryAlias } : {}),
        retentionMs,
        now
      }, (database, principalId, artifact) => {
        database.prepare(`INSERT INTO agent_checkpoints
          (checkpoint_id, principal_id, workspace_id, workspace_generation, lineage_root_id, run_id,
           attempt_id, agent_id, agent_generation, artifact_id, artifact_sha256, base_head_oid, branch,
           has_changes, truncated, outcome_unknown, event_cursor, lineage_committed_micros, mission_id,
           created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            checkpointId, principalId, input.workspace.id, input.workspace.generation,
            identity.lineageRootId, identity.runId, identity.attemptId, identity.agentId, identity.generation,
            artifact.artifactId, artifact.sha256, manifest.baseHeadOid, manifest.branch,
            manifest.dirtyWork.hasChanges ? 1 : 0, manifest.dirtyWork.truncated ? 1 : 0,
            manifest.outcomeUnknown ? 1 : 0, manifest.eventCursor, manifest.lineageCommittedMicros,
            identity.missionId, now, expiresAt
          );
      });
    } catch (error) {
      mapArtifactError(error);
    }

    const row = this.database.prepare('SELECT * FROM agent_checkpoints WHERE principal_id=? AND checkpoint_id=?')
      .get(input.principalId, checkpointId) as CheckpointRow;
    return summaryFromRow(row);
  }

  /** Latest active checkpoint summary for one agent whose backing artifact still exists, or null. */
  latestForAgent(principalId: string, workspaceId: string, agentId: string, now = Date.now()): AgentCheckpointSummary | null {
    if (!this.options.missionsEnabled) return null;
    assertValidTimestamp(now);
    const row = this.database.prepare(`SELECT agent_checkpoints.* FROM agent_checkpoints
      WHERE agent_checkpoints.principal_id=? AND agent_checkpoints.workspace_id=?
        AND agent_checkpoints.agent_id=? AND agent_checkpoints.expires_at > ?
        AND EXISTS (
          SELECT 1 FROM artifacts a
          WHERE a.id = agent_checkpoints.artifact_id
            AND a.principal_id = agent_checkpoints.principal_id
            AND a.expires_at > ?
        )
      ORDER BY agent_checkpoints.created_at DESC, agent_checkpoints.checkpoint_id DESC LIMIT 1`)
      .get(principalId, workspaceId, agentId, now, now) as CheckpointRow | undefined;
    return row ? summaryFromRow(row) : null;
  }

  /** Latest active checkpoint summary for one lineage whose backing artifact still exists, or null. */
  latestForLineage(principalId: string, lineageRootId: string, now = Date.now()): AgentCheckpointSummary | null {
    if (!this.options.missionsEnabled) return null;
    assertValidTimestamp(now);
    const row = this.database.prepare(`SELECT agent_checkpoints.* FROM agent_checkpoints
      WHERE agent_checkpoints.principal_id=? AND agent_checkpoints.lineage_root_id=?
        AND agent_checkpoints.expires_at > ?
        AND EXISTS (
          SELECT 1 FROM artifacts a
          WHERE a.id = agent_checkpoints.artifact_id
            AND a.principal_id = agent_checkpoints.principal_id
            AND a.expires_at > ?
        )
      ORDER BY agent_checkpoints.created_at DESC, agent_checkpoints.checkpoint_id DESC LIMIT 1`)
      .get(principalId, lineageRootId, now, now) as CheckpointRow | undefined;
    return row ? summaryFromRow(row) : null;
  }

  /**
   * Loads and cryptographically verifies one checkpoint for `principalId`:
   * - enforces flag gating, principal isolation, and retention expiry;
   * - verifies artifact on-disk SHA-256 via `ArtifactStore.readPayload` and compares it to `row.artifact_sha256`;
   * - parses the manifest strictly and cross-checks EVERY indexed metadata column against the manifest.
   */
  loadVerified(principalId: string, checkpointId: string, now = Date.now()): {
    summary: AgentCheckpointSummary;
    manifest: AgentCheckpointManifest;
  } {
    if (!this.options.missionsEnabled) {
      throw new HarnessError('NOT_SUPPORTED', 'agent checkpoints need AGENT_MISSIONS_ENABLED, which is off on this instance', 400, false);
    }
    assertValidTimestamp(now);
    const row = this.database.prepare('SELECT * FROM agent_checkpoints WHERE principal_id=? AND checkpoint_id=? AND expires_at > ?')
      .get(principalId, checkpointId, now) as CheckpointRow | undefined;
    if (!row) {
      throw new HarnessError('NOT_FOUND', 'agent checkpoint was not found', 404, false);
    }
    let payload: ReturnType<ArtifactStore['readPayload']>;
    try {
      payload = this.artifacts.readPayload(principalId, row.artifact_id, now);
    } catch (error) {
      mapArtifactError(error);
    }
    if (payload.metadata.sha256 !== row.artifact_sha256) {
      throw new HarnessError('CONFLICT', 'agent checkpoint artifact digest mismatch', 409, false);
    }
    let manifest: AgentCheckpointManifest;
    try {
      manifest = AgentCheckpointManifestSchema.parse(JSON.parse(payload.content.toString('utf8')));
    } catch {
      throw new HarnessError('CONFLICT', 'agent checkpoint manifest is malformed', 409, false);
    }
    const computedPatchSha = sha256Hex(manifest.dirtyWork.unifiedPatch);
    if (
      manifest.checkpointId !== row.checkpoint_id
      || manifest.identity.missionId !== row.mission_id
      || manifest.identity.agentId !== row.agent_id
      || manifest.identity.generation !== row.agent_generation
      || manifest.identity.lineageRootId !== row.lineage_root_id
      || manifest.identity.runId !== row.run_id
      || manifest.identity.attemptId !== row.attempt_id
      || manifest.identity.workspaceId !== row.workspace_id
      || manifest.workspaceGeneration !== row.workspace_generation
      || manifest.baseHeadOid !== row.base_head_oid
      || manifest.branch !== row.branch
      || manifest.dirtyWork.hasChanges !== (row.has_changes === 1)
      || manifest.dirtyWork.truncated !== (row.truncated === 1)
      || manifest.outcomeUnknown !== (row.outcome_unknown === 1)
      || manifest.eventCursor !== row.event_cursor
      || manifest.lineageCommittedMicros !== row.lineage_committed_micros
      || manifest.sealedAt !== new Date(row.created_at).toISOString()
      || manifest.expiresAt !== new Date(row.expires_at).toISOString()
      || manifest.dirtyWork.patchSha256 !== computedPatchSha
    ) {
      throw new HarnessError('CONFLICT', 'agent checkpoint integrity verification failed', 409, false);
    }
    return { summary: summaryFromRow(row), manifest };
  }

  /**
   * Verifies every fail-closed precondition before restoring a checkpoint into a target workspace:
   * principal ownership, SHA-256 + manifest integrity, active and unexpired target workspace,
   * workspace generation fence (`STALE_GENERATION`), resolved effects (`outcomeUnknown === false`),
   * complete patch (`truncated === false`), clean target tree (`CONFLICT`), and exact base commit
   * (`STALE_HEAD`).
   */
  verifyRestorePreconditions(principalId: string, input: VerifyRestorePreconditionsInput): {
    summary: AgentCheckpointSummary;
    manifest: AgentCheckpointManifest;
  } {
    const now = input.now ?? Date.now();
    assertValidTimestamp(now);
    const loaded = this.loadVerified(principalId, input.checkpointId, now);
    if (input.targetWorkspace.ownerId !== principalId) {
      throw new HarnessError('NOT_FOUND', 'workspace was not found', 404, false);
    }
    if (input.targetWorkspace.status !== 'ACTIVE') {
      throw new HarnessError('CONFLICT', 'target workspace must be ACTIVE to restore a checkpoint', 409, false);
    }
    if (input.targetWorkspace.expiresAt <= now || input.targetWorkspace.hardExpiresAt <= now) {
      throw new HarnessError('EXPIRED', 'target workspace has expired and cannot restore a checkpoint', 410, false);
    }
    if (input.targetWorkspace.generation !== input.expectedWorkspaceGeneration) {
      throw new HarnessError('STALE_GENERATION', 'target workspace generation changed before checkpoint restore', 409, false);
    }
    if (loaded.manifest.outcomeUnknown) {
      throw new HarnessError('CONFLICT', 'checkpoint has unresolved unknown effects and requires manual reconciliation before restore', 409, false);
    }
    if (loaded.manifest.dirtyWork.truncated) {
      throw new HarnessError('CONFLICT', 'checkpoint patch is truncated and cannot be restored automatically', 409, false);
    }
    if (!input.targetWorkingTreeClean) {
      throw new HarnessError('CONFLICT', 'target workspace has uncommitted changes; clean or stash before restoring a checkpoint', 409, false);
    }
    if (input.targetHeadOid !== loaded.manifest.baseHeadOid) {
      throw new HarnessError('STALE_HEAD', 'target workspace HEAD does not match checkpoint baseHeadOid', 409, false);
    }
    return loaded;
  }

  /** Deletes expired metadata rows (their underlying artifacts are reaped by `ArtifactStore.reapExpired`). */
  reapExpired(now = Date.now()): number {
    assertValidTimestamp(now);
    const result = this.database.prepare('DELETE FROM agent_checkpoints WHERE expires_at <= ?').run(now);
    return Number(result.changes);
  }
}
