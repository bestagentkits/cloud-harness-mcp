import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER,
  RunnerPrincipalSelectorSchema,
  type ExternalPrincipal,
  type RunnerPrincipalSelector
} from '@cloud-harness/contracts';
import { agentSessionId } from './agent-session-identity.js';

export type ExternalPrincipalSelector = ExternalPrincipal & { kind: 'external' };
export type PrincipalSelector = RunnerPrincipalSelector;

export type PrincipalRecord = {
  id: string;
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
  legacyOwnerId: string | null;
};

export type PrincipalRelinkMapping = {
  oldIssuer: string;
  oldSubject: string;
  newIssuer: string;
  newSubject: string;
};

export type PrincipalRelinkResult = PrincipalRelinkMapping & {
  principalId: string;
  status: 'applied' | 'already-applied';
};

type PrincipalRow = {
  id: string;
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
  legacy_owner_id: string | null;
};

type PrincipalRelinkRow = {
  old_issuer: string;
  old_subject: string;
  new_issuer: string;
  new_subject: string;
  principal_id: string;
};

const ownerBearerIssuer = 'https://owner-bearer.invalid';

const fromRow = (row: PrincipalRow): PrincipalRecord => ({
  id: row.id,
  issuer: row.issuer,
  subject: row.subject,
  email: row.email,
  name: row.name,
  legacyOwnerId: row.legacy_owner_id
});

function transaction<T>(database: DatabaseSync, action: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const value = action();
    database.exec('COMMIT');
    return value;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Workspace statuses that occupy a counted active-workspace slot for their owner.
 * `REAPING` is deliberately absent: it marks in-flight teardown, so a record on its
 * way to `CLOSED` must not consume a slot or inflate the quota reported to callers.
 * Declared here because this module owned the retired partial unique index that
 * previously enumerated them, and `state-store.ts` already imports from here, so
 * this stays the single source of truth without an import cycle.
 */
export const COUNTED_WORKSPACE_STATUSES = ['CREATING', 'ACTIVE', 'NETWORK_QUARANTINED'] as const;

/** Bound-parameter list for the counted statuses, shared with the state store. */
export const COUNTED_WORKSPACE_STATUS_PARAMS = COUNTED_WORKSPACE_STATUSES.map(() => '?').join(',');

/**
 * Statuses that sweeps and startup reconciliation enumerate: the counted slots plus
 * in-flight teardown, so a workspace stuck in `REAPING` is still reconciled.
 */
export const ENUMERATED_WORKSPACE_STATUSES = [...COUNTED_WORKSPACE_STATUSES, 'REAPING'] as const;

/** Bound-parameter list for the enumerated statuses. */
export const ENUMERATED_WORKSPACE_STATUS_PARAMS = ENUMERATED_WORKSPACE_STATUSES.map(() => '?').join(',');

/** Counts the counted workspaces held by one owner id. */
const COUNT_OWNER_WORKSPACES_SQL = `SELECT count(*) AS count FROM workspaces WHERE owner_id = ? AND status IN (${COUNTED_WORKSPACE_STATUS_PARAMS})`;

/** Counts one owner's counted workspaces. */
export function countOwnerCountedWorkspaces(database: DatabaseSync, ownerId: string): number {
  const row = database.prepare(COUNT_OWNER_WORKSPACES_SQL)
    .get(ownerId, ...COUNTED_WORKSPACE_STATUSES) as { count: number } | undefined;
  return row?.count ?? 0;
}

/** Raised when a write would take an owner past `maxActiveWorkspacesPerOwner`. */
export class ActiveWorkspaceLimitReachedError extends Error {
  constructor(readonly active: number, readonly limit: number) {
    super(`active workspace limit reached (${active} of ${limit})`);
    this.name = 'ActiveWorkspaceLimitReachedError';
  }
}

/**
 * Guards legacy ownership migration against the capacity invariant the retired
 * `one_active_workspace_per_owner` index enforced. That index failed the
 * `UPDATE workspaces SET owner_id` statement once the destination held two counted
 * workspaces, because one was then the maximum; under a configurable limit the
 * equivalent rule is that the destination must not end up above that limit. Only
 * the legacy owner's rows change owner, so a legacy owner holding no counted
 * workspace is a no-op merge and is never refused.
 */
export function assertActiveWorkspaceMergeAllowed(
  database: DatabaseSync,
  destinationOwnerId: string,
  legacyOwnerId: string,
  activeLimit: number = DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER
): void {
  if (destinationOwnerId === legacyOwnerId) return;
  const legacyCount = countOwnerCountedWorkspaces(database, legacyOwnerId);
  if (legacyCount === 0) return;
  const destinationCount = countOwnerCountedWorkspaces(database, destinationOwnerId);
  if (destinationCount + legacyCount > activeLimit) {
    throw new Error(
      `legacy ownership merge would leave one principal with ${destinationCount + legacyCount} counted workspaces, above the active workspace limit of ${activeLimit}`
    );
  }
}

export function migratePrincipalSchema(database: DatabaseSync): void {
  const rows = database.prepare('SELECT version FROM schema_meta').all() as { version: number }[];
  if (rows.length !== 1) throw new Error('invalid state schema metadata');
  if (rows[0]!.version === 1) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE principals (
          id TEXT PRIMARY KEY,
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          email TEXT,
          name TEXT,
          legacy_owner_id TEXT UNIQUE,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(issuer, subject)
        );
        UPDATE schema_meta SET version = 2;
      `);
    });
  }
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  if (version === 2) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE principal_relinks (
          old_issuer TEXT NOT NULL,
          old_subject TEXT NOT NULL,
          new_issuer TEXT NOT NULL,
          new_subject TEXT NOT NULL,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          applied_at INTEGER NOT NULL,
          PRIMARY KEY(old_issuer, old_subject),
          UNIQUE(new_issuer, new_subject)
        );
        UPDATE schema_meta SET version = 3;
      `);
    });
    version = 3;
  }
  if (version === 3) {
    transaction(database, () => {
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS workspaces_owner_id_id ON workspaces(owner_id, id);

        CREATE TABLE IF NOT EXISTS repo_caches (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          repository_url TEXT NOT NULL,
          repository_url_hash TEXT NOT NULL,
          cache_path TEXT NOT NULL,
          default_branch TEXT,
          last_fetched_at INTEGER NOT NULL,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL CHECK(status IN ('INITIALIZING', 'READY', 'UPDATING', 'FAILED', 'DISABLED')),
          generation INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(owner_id, repository_url_hash)
        );
        CREATE INDEX IF NOT EXISTS repo_caches_owner_lookup ON repo_caches(owner_id, repository_url_hash);

        CREATE TABLE IF NOT EXISTS durable_tasks (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          name TEXT,
          command TEXT NOT NULL,
          cwd TEXT NOT NULL DEFAULT '.',
          status TEXT NOT NULL CHECK(status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'BLOCKED')),
          idempotency_key TEXT,
          request_fingerprint TEXT,
          boot_id TEXT NOT NULL,
          exit_code INTEGER,
          error_code TEXT,
          error_message TEXT,
          timeout_ms INTEGER NOT NULL DEFAULT 300000,
          max_bytes INTEGER NOT NULL DEFAULT 67108864,
          log_path TEXT NOT NULL,
          output_bytes INTEGER NOT NULL DEFAULT 0,
          output_artifact_id TEXT,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          finished_at INTEGER,
          generation INTEGER NOT NULL DEFAULT 1,
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          UNIQUE(owner_id, workspace_id, idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS durable_tasks_workspace_created ON durable_tasks(owner_id, workspace_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS durable_tasks_boot_status ON durable_tasks(boot_id, status);

        CREATE TABLE IF NOT EXISTS task_dependencies (
          task_id TEXT NOT NULL REFERENCES durable_tasks(id) ON DELETE CASCADE,
          depends_on_task_id TEXT NOT NULL REFERENCES durable_tasks(id) ON DELETE CASCADE,
          PRIMARY KEY(task_id, depends_on_task_id)
        );

        CREATE TABLE IF NOT EXISTS git_operation_idempotency (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          operation TEXT NOT NULL CHECK(operation IN ('push', 'commit', 'finalize')),
          request_fingerprint TEXT NOT NULL,
          target_ref TEXT,
          expected_remote_oid TEXT,
          local_commit_sha TEXT,
          status TEXT NOT NULL CHECK(status IN ('PENDING', 'SUCCEEDED', 'UNKNOWN_REMOTE_STATE', 'CONFLICT', 'FAILED')),
          result_json TEXT,
          error_json TEXT,
          created_at INTEGER NOT NULL,
          finished_at INTEGER,
          PRIMARY KEY(owner_id, workspace_id, idempotency_key),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS git_op_idempotency_lookup ON git_operation_idempotency(owner_id, workspace_id, operation, created_at DESC);

        INSERT OR IGNORE INTO git_operation_idempotency (
          owner_id, workspace_id, idempotency_key, operation, request_fingerprint,
          status, result_json, created_at, finished_at
        )
        SELECT f.owner_id, f.workspace_id, f.idempotency_key, 'finalize', '',
          'SUCCEEDED', f.result_json, f.created_at, f.created_at
        FROM finalize_idempotency f
        WHERE EXISTS (SELECT 1 FROM workspaces w WHERE w.owner_id = f.owner_id AND w.id = f.workspace_id)
          AND EXISTS (SELECT 1 FROM principals p WHERE p.id = f.owner_id);
        UPDATE schema_meta SET version = 4;
      `);
    });
    version = 4;
  }
  if (version === 4) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          scope TEXT NOT NULL CHECK (scope IN ('owner','repository','workspace')),
          repository_key TEXT,
          workspace_id TEXT,
          name TEXT NOT NULL,
          content TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          generation INTEGER NOT NULL CHECK (generation > 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          deleted_at INTEGER,
          provenance_json TEXT NOT NULL,
          CHECK (
            (scope='owner' AND repository_key IS NULL AND workspace_id IS NULL) OR
            (scope='repository' AND repository_key IS NOT NULL AND workspace_id IS NULL) OR
            (scope='workspace' AND workspace_id IS NOT NULL)
          ),
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS memories_owner_active ON memories(principal_id, name) WHERE deleted_at IS NULL AND scope='owner';
        CREATE UNIQUE INDEX IF NOT EXISTS memories_repo_active ON memories(principal_id, repository_key, name) WHERE deleted_at IS NULL AND scope='repository';
        CREATE UNIQUE INDEX IF NOT EXISTS memories_ws_active ON memories(principal_id, workspace_id, name) WHERE deleted_at IS NULL AND scope='workspace';
        CREATE INDEX IF NOT EXISTS memories_expiry ON memories(expires_at, deleted_at);
        CREATE INDEX IF NOT EXISTS memories_principal_lookup ON memories(principal_id, scope, updated_at DESC);

        CREATE TABLE IF NOT EXISTS memory_tags (
          principal_id TEXT NOT NULL,
          memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          tag TEXT NOT NULL,
          PRIMARY KEY(principal_id, memory_id, tag)
        );
        CREATE INDEX IF NOT EXISTS memory_tags_lookup ON memory_tags(principal_id, tag, memory_id);

        CREATE TABLE IF NOT EXISTS hook_activations (
          principal_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          event TEXT NOT NULL,
          manifest_sha256 TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY(principal_id, workspace_id, event),
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );

        UPDATE schema_meta SET version = 5;
      `);
    });
    version = 5;
  }
  if (version === 5) {
    const cols = (database.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
    if (cols.includes('network_profile') && !cols.includes('network_mode')) {
      transaction(database, () => { database.exec('UPDATE schema_meta SET version = 6;'); });
      version = 6;
    }
  }
  if (version === 5) {
    database.exec('PRAGMA foreign_keys = OFF;');
    try {
      transaction(database, () => {
        const invalidRows = database.prepare("SELECT COUNT(*) as c FROM workspaces WHERE network_mode NOT IN ('none', 'bridge', 'network-none', 'dependency-access')").get() as { c: number } | undefined;
        if (invalidRows && invalidRows.c > 0) {
          throw new Error('invalid legacy network_mode in migration');
        }
        database.exec(`
          CREATE TABLE workspaces_v6 (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            repository_url TEXT NOT NULL,
            repository_ref TEXT,
            container_name TEXT,
            workspace_path TEXT NOT NULL,
            environment_id TEXT,
            status TEXT NOT NULL CHECK(status IN ('CREATING', 'ACTIVE', 'REAPING', 'CLOSED', 'FAILED', 'EXPIRED_RECOVERABLE', 'NETWORK_QUARANTINED')),
            network_profile TEXT NOT NULL CHECK(network_profile IN ('network-none', 'dependency-access')),
            created_at INTEGER NOT NULL,
            last_activity_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            hard_expires_at INTEGER,
            git_author_name TEXT,
            git_author_email TEXT,
            mutation_locked_until INTEGER,
            mutation_lock_count INTEGER NOT NULL DEFAULT 0,
            generation INTEGER NOT NULL DEFAULT 1,
            error TEXT,
            UNIQUE(owner_id, idempotency_key),
            UNIQUE(owner_id, id)
          );

          INSERT INTO workspaces_v6
            (id, owner_id, idempotency_key, repository_url, repository_ref, container_name, workspace_path, environment_id, status, network_profile, created_at, last_activity_at, expires_at, hard_expires_at, git_author_name, git_author_email, mutation_locked_until, mutation_lock_count, generation, error)
          SELECT
            id, owner_id, idempotency_key, repository_url, repository_ref, container_name, workspace_path, environment_id, status,
            CASE
              WHEN network_mode = 'bridge' THEN 'dependency-access'
              WHEN network_mode = 'none' THEN 'network-none'
              WHEN network_mode = 'dependency-access' THEN 'dependency-access'
              WHEN network_mode = 'network-none' THEN 'network-none'
            END,
            created_at, last_activity_at, expires_at, hard_expires_at, git_author_name, git_author_email, mutation_locked_until, COALESCE(mutation_lock_count, 0), generation, error
          FROM workspaces;

          DROP TABLE workspaces;
          ALTER TABLE workspaces_v6 RENAME TO workspaces;

          CREATE UNIQUE INDEX IF NOT EXISTS workspaces_owner_id_id
            ON workspaces(owner_id, id);

          UPDATE schema_meta SET version = 6;
        `);
        const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error(`foreign key integrity check failed after schema v6 migration: ${JSON.stringify(fkViolations)}`);
        }
      });
      version = 6;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }
  if (version === 6) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS runtime_epochs (
          instance_id TEXT PRIMARY KEY,
          epoch INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agents (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          workspace_generation INTEGER NOT NULL,
          parent_agent_id TEXT,
          parent_generation INTEGER,
          idempotency_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          prompt_hash TEXT NOT NULL,
          profile_id TEXT NOT NULL,
          proxy_operations_json TEXT NOT NULL,
          max_ttl_seconds INTEGER NOT NULL,
          max_output_bytes INTEGER NOT NULL,
          max_input_tokens INTEGER NOT NULL,
          max_output_tokens INTEGER NOT NULL,
          max_cost_micros INTEGER NOT NULL,
          container_name TEXT NOT NULL,
          network_name TEXT NOT NULL,
          gateway_lease_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK(status IN ('SPAWNING', 'RUNNING', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT', 'LIMIT_EXCEEDED', 'INTERRUPTED')),
          generation INTEGER NOT NULL,
          runner_epoch INTEGER NOT NULL DEFAULT 1,
          spawn_admission_open INTEGER NOT NULL DEFAULT 1,
          message_admission_open INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          terminal_at INTEGER,
          expires_at INTEGER NOT NULL,
          terminal_reason TEXT,
          cleanup_reason TEXT,
          outcome_unknown INTEGER NOT NULL DEFAULT 0,
          UNIQUE(owner_id, workspace_id, idempotency_key),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS agents_workspace_lookup ON agents(owner_id, workspace_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS agents_parent_lookup ON agents(owner_id, workspace_id, parent_agent_id);
        CREATE TABLE IF NOT EXISTS agent_workspace_admission (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          workspace_generation INTEGER NOT NULL,
          spawn_open INTEGER NOT NULL DEFAULT 1,
          message_open INTEGER NOT NULL DEFAULT 1,
          lifetime_records INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(owner_id, workspace_id),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_messages (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_generation INTEGER NOT NULL,
          runner_epoch INTEGER NOT NULL DEFAULT 1,
          idempotency_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          mode TEXT NOT NULL CHECK(mode IN ('steer', 'followUp')),
          state TEXT NOT NULL CHECK(state IN ('RESERVED', 'SENT', 'REJECTED', 'UNKNOWN')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          error TEXT,
          PRIMARY KEY(owner_id, workspace_id, agent_id, idempotency_key),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_effects (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_generation INTEGER NOT NULL,
          runner_epoch INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('INTENT', 'DISPATCHED', 'APPLIED', 'REJECTED', 'UNKNOWN')),
          reserved_input_tokens INTEGER NOT NULL DEFAULT 0,
          reserved_output_tokens INTEGER NOT NULL DEFAULT 0,
          reserved_cost_micros INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(agent_id, agent_generation, request_id, kind),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_usage (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_generation INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cost_micros INTEGER NOT NULL DEFAULT 0,
          output_bytes INTEGER NOT NULL DEFAULT 0,
          event_count INTEGER NOT NULL DEFAULT 0,
          tool_time_ms INTEGER NOT NULL DEFAULT 0,
          wall_time_ms INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(owner_id, workspace_id, agent_id, agent_generation),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_log_watermarks (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_generation INTEGER NOT NULL,
          retained_base_cursor INTEGER NOT NULL DEFAULT 0,
          next_cursor INTEGER NOT NULL DEFAULT 0,
          retained_bytes INTEGER NOT NULL DEFAULT 0,
          retained_events INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(owner_id, workspace_id, agent_id, agent_generation),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_log_chunks (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_generation INTEGER NOT NULL,
          cursor_start INTEGER NOT NULL,
          cursor_end INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          content TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          PRIMARY KEY(owner_id, workspace_id, agent_id, agent_generation, cursor_start),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_cleanup_retries (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          agent_generation INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL,
          last_error TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(owner_id, workspace_id, agent_id, agent_generation),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS agent_tombstones (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          generation INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY(owner_id, workspace_id, agent_id),
          UNIQUE(owner_id, workspace_id, idempotency_key),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS agent_tombstones_expiry ON agent_tombstones(expires_at);

        UPDATE schema_meta SET version = 7;
      `);
    });
    version = 7;
  }
  if (version === 7) {
    transaction(database, () => {
      const workspaceCols = (database.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
      if (!workspaceCols.includes('request_fingerprint')) {
        database.exec('ALTER TABLE workspaces ADD COLUMN request_fingerprint TEXT;');
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS toolkit_cache_entries (
          cache_key TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          source_identity TEXT NOT NULL,
          resolved_revision TEXT NOT NULL,
          adapter_version INTEGER NOT NULL,
          bundle_sha256 TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('INITIALIZING', 'READY', 'FAILED')),
          byte_count INTEGER NOT NULL,
          file_count INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL,
          error_summary TEXT
        );
        CREATE INDEX IF NOT EXISTS toolkit_cache_owner_lookup ON toolkit_cache_entries(owner_id, bundle_sha256);

        CREATE TABLE IF NOT EXISTS workspace_toolkits (
          workspace_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          toolkit_id TEXT NOT NULL,
          scope TEXT NOT NULL CHECK(scope IN ('owner', 'workspace')),
          requested_json TEXT NOT NULL,
          resolved_json TEXT NOT NULL,
          bundle_sha256 TEXT NOT NULL,
          PRIMARY KEY(workspace_id, ordinal),
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS ws_toolkits_owner_ws ON workspace_toolkits(owner_id, workspace_id);

        UPDATE schema_meta SET version = 8;
      `);
    });
    version = 8;
  }
  if (version === 8) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS model_provider_credentials (
          id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          label TEXT NOT NULL,
          provider TEXT NOT NULL,
          auth_mode TEXT NOT NULL,
          active_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'DISABLED', 'REVOKED')),
          generation INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS model_creds_principal_idx ON model_provider_credentials(principal_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS model_provider_credential_versions (
          principal_id TEXT NOT NULL,
          credential_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          key_version INTEGER NOT NULL,
          nonce TEXT NOT NULL,
          ciphertext TEXT NOT NULL,
          auth_tag TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(principal_id, credential_id, version),
          FOREIGN KEY(credential_id) REFERENCES model_provider_credentials(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS agent_model_profiles (
          id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          display_name TEXT NOT NULL,
          credential_id TEXT NOT NULL REFERENCES model_provider_credentials(id) ON DELETE RESTRICT,
          desired_revision_id TEXT,
          active_revision_id TEXT,
          generation INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'DISABLED', 'SYNC_PENDING', 'SYNC_FAILED')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS agent_profiles_principal_idx ON agent_model_profiles(principal_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS agent_model_profile_revisions (
          id TEXT PRIMARY KEY,
          profile_id TEXT NOT NULL,
          principal_id TEXT NOT NULL,
          credential_id TEXT NOT NULL REFERENCES model_provider_credentials(id) ON DELETE RESTRICT,
          model TEXT NOT NULL,
          api_mode TEXT NOT NULL,
          downstream_path TEXT NOT NULL,
          upstream_url TEXT NOT NULL,
          input_micros_per_million INTEGER NOT NULL,
          output_micros_per_million INTEGER NOT NULL,
          max_input_tokens INTEGER NOT NULL,
          max_output_tokens INTEGER NOT NULL,
          max_cost_micros INTEGER NOT NULL,
          max_proxy_operations_json TEXT NOT NULL,
          digest TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY(profile_id) REFERENCES agent_model_profiles(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS agent_revisions_profile_idx ON agent_model_profile_revisions(profile_id, created_at DESC);

        UPDATE schema_meta SET version = 9;
      `);
    });
    version = 9;
  }
  if (version === 9) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_items (
          id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          kind TEXT NOT NULL CHECK (kind IN ('memory','journal')),
          scope TEXT NOT NULL CHECK (scope IN ('owner','project','workspace')),
          project_id TEXT,
          workspace_id TEXT,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          journal_type TEXT CHECK (journal_type IN ('engineering-log','decision-record','session-reflection') OR journal_type IS NULL),
          occurred_at INTEGER,
          generation INTEGER NOT NULL CHECK (generation > 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER,
          deleted_at INTEGER,
          provenance_json TEXT NOT NULL,
          CHECK (
            (scope='owner' AND project_id IS NULL AND workspace_id IS NULL) OR
            (scope='project' AND project_id IS NOT NULL AND workspace_id IS NULL) OR
            (scope='workspace' AND workspace_id IS NOT NULL)
          ),
          CHECK (
            (kind='journal' AND journal_type IS NOT NULL AND occurred_at IS NOT NULL) OR
            (kind='memory' AND journal_type IS NULL)
          ),
          FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_owner_mem_active ON knowledge_items(principal_id, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='owner';
        CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_project_mem_active ON knowledge_items(principal_id, project_id, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='project';
        CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_workspace_mem_active ON knowledge_items(principal_id, workspace_id, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='workspace';
        CREATE INDEX IF NOT EXISTS knowledge_items_scope_lookup ON knowledge_items(principal_id, kind, scope, updated_at DESC);
        CREATE INDEX IF NOT EXISTS knowledge_items_project_lookup ON knowledge_items(principal_id, project_id, occurred_at DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS knowledge_items_workspace_lookup ON knowledge_items(principal_id, workspace_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS knowledge_items_timeline ON knowledge_items(principal_id, occurred_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS knowledge_items_expiry ON knowledge_items(expires_at, deleted_at);

        CREATE TABLE IF NOT EXISTS knowledge_tags (
          principal_id TEXT NOT NULL,
          item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
          tag TEXT NOT NULL,
          PRIMARY KEY(principal_id, item_id, tag)
        );
        CREATE INDEX IF NOT EXISTS knowledge_tags_lookup ON knowledge_tags(principal_id, tag, item_id);

        CREATE TABLE IF NOT EXISTS knowledge_links (
          id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          source_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
          target_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
          relation TEXT NOT NULL CHECK (relation IN ('relates-to','references','supports','contradicts','supersedes')),
          origin TEXT NOT NULL CHECK (origin IN ('manual','wikilink')),
          generation INTEGER NOT NULL CHECK (generation > 0),
          created_at INTEGER NOT NULL,
          UNIQUE(principal_id, source_id, target_id, relation)
        );
        CREATE INDEX IF NOT EXISTS knowledge_links_source_idx ON knowledge_links(principal_id, source_id);
        CREATE INDEX IF NOT EXISTS knowledge_links_target_idx ON knowledge_links(principal_id, target_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(item_id UNINDEXED, title, tags, content, tokenize='unicode61');

        CREATE TABLE IF NOT EXISTS knowledge_embeddings (
          principal_id TEXT NOT NULL,
          item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
          chunk_ordinal INTEGER NOT NULL,
          chunk_sha256 TEXT NOT NULL,
          vector_blob BLOB NOT NULL,
          dimensions INTEGER NOT NULL,
          model_fingerprint TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(principal_id, item_id, chunk_ordinal, model_fingerprint)
        );

        CREATE TABLE IF NOT EXISTS knowledge_index_jobs (
          principal_id TEXT NOT NULL,
          item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
          target_generation INTEGER NOT NULL,
          content_sha256 TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('PENDING','PROCESSING','FAILED','COMPLETED')),
          attempts INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(principal_id, item_id)
        );
      `);

      const hasMemories = (database.prepare("SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name='memories'").get() as { count: number }).count;
      if (hasMemories > 0) {
        interface LegacyMemoryRow {
          id: string;
          principal_id: string;
          scope: string;
          repository_key: string | null;
          workspace_id: string | null;
          name: string;
          content: string;
          content_sha256: string;
          generation: number;
          created_at: number;
          updated_at: number;
          expires_at: number;
          deleted_at: number | null;
          provenance_json: string;
        }
        // SAFETY: node:sqlite returns untyped records; the column list in LegacyMemoryRow mirrors the
        // legacy `memories` schema this migration reads, and every field is re-validated on insert below.
        const legacyRows = database.prepare('SELECT * FROM memories').all() as unknown as LegacyMemoryRow[];
        for (const row of legacyRows) {
          const knId = 'kn_' + (row.id.startsWith('mem_') ? row.id.slice(4) : row.id);
          let scope = row.scope;
          let projectId: string | null = null;
          const workspaceId: string | null = row.workspace_id;
          if (scope === 'repository') {
            scope = 'project';
            projectId = 'prj_imported_' + (row.repository_key ? row.repository_key.slice(0, 16) : 'legacy');
          }
          database.prepare(`
            INSERT OR IGNORE INTO knowledge_items
            (id, principal_id, kind, scope, project_id, workspace_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
            VALUES (?, ?, 'memory', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
          `).run(
            knId, row.principal_id, scope, projectId, workspaceId, row.name, row.content, row.content_sha256,
            row.generation, row.created_at, row.updated_at, row.expires_at, row.deleted_at, row.provenance_json
          );
          const tags = database.prepare('SELECT tag FROM memory_tags WHERE memory_id = ?').all(row.id) as { tag: string }[];
          const tagList: string[] = [];
          for (const t of tags) {
            database.prepare('INSERT OR IGNORE INTO knowledge_tags (principal_id, item_id, tag) VALUES (?, ?, ?)').run(row.principal_id, knId, t.tag);
            tagList.push(t.tag);
          }
          if (!row.deleted_at) {
            database.prepare('INSERT INTO knowledge_fts (item_id, title, tags, content) VALUES (?, ?, ?, ?)').run(knId, row.name, tagList.join(' '), row.content);
          }
        }
      }

      database.exec('UPDATE schema_meta SET version = 10;');
    });
    version = 10;
  }
  if (version === 10) {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS skill_sources (
          owner_id TEXT NOT NULL,
          id TEXT NOT NULL,
          slug TEXT NOT NULL,
          display_name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL CHECK (kind IN ('built-in','owner','workspace','repository','registry')),
          provider TEXT CHECK (provider IN ('skills-sh','skillx','git','custom')),
          source_ref TEXT,
          current_revision_id TEXT,
          state TEXT NOT NULL DEFAULT 'enabled' CHECK (state IN ('enabled','disabled','archived')),
          tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array' AND length(tags) <= 4096),
          generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, id),
          UNIQUE (owner_id, slug),
          FOREIGN KEY (owner_id) REFERENCES principals(id) ON DELETE RESTRICT,
          FOREIGN KEY (owner_id, id, current_revision_id)
            REFERENCES skill_revisions(owner_id, skill_source_id, id) DEFERRABLE INITIALLY DEFERRED
        );

        CREATE TABLE IF NOT EXISTS skill_revisions (
          owner_id TEXT NOT NULL,
          skill_source_id TEXT NOT NULL,
          id TEXT NOT NULL,
          parent_revision_id TEXT,
          origin TEXT NOT NULL CHECK (origin IN ('import','refresh','edit','restore','fork')),
          bundle_sha256 TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          has_executable_assets INTEGER NOT NULL DEFAULT 0 CHECK (has_executable_assets IN (0,1)),
          created_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, id),
          UNIQUE (owner_id, skill_source_id, id),
          FOREIGN KEY (owner_id, skill_source_id) REFERENCES skill_sources(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY (owner_id, parent_revision_id) REFERENCES skill_revisions(owner_id, id) ON DELETE RESTRICT
        );
        CREATE INDEX IF NOT EXISTS skill_revisions_source_idx ON skill_revisions(owner_id, skill_source_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS skill_sets (
          owner_id TEXT NOT NULL,
          id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, id),
          FOREIGN KEY (owner_id) REFERENCES principals(id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS skill_set_items (
          owner_id TEXT NOT NULL,
          skill_set_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          skill_source_id TEXT NOT NULL,
          revision_id TEXT NOT NULL,
          name TEXT NOT NULL,
          PRIMARY KEY (owner_id, skill_set_id, ordinal),
          UNIQUE (owner_id, skill_set_id, name),
          FOREIGN KEY (owner_id, skill_set_id) REFERENCES skill_sets(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY (owner_id, skill_source_id, revision_id) REFERENCES skill_revisions(owner_id, skill_source_id, id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS workspace_skill_set_snapshots (
          owner_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          skill_set_id TEXT NOT NULL,
          skill_set_generation INTEGER NOT NULL CHECK (skill_set_generation > 0),
          snapshot_sha256 TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, workspace_id, ordinal),
          FOREIGN KEY (owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY (owner_id, skill_set_id) REFERENCES skill_sets(owner_id, id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS workspace_skill_assignments (
          owner_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          name TEXT NOT NULL,
          skill_source_id TEXT NOT NULL,
          revision_id TEXT NOT NULL,
          tier TEXT NOT NULL CHECK (tier IN ('built-in','owner','workspace','repository')),
          pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
          PRIMARY KEY (owner_id, workspace_id, ordinal),
          UNIQUE (owner_id, workspace_id, name),
          FOREIGN KEY (owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
          FOREIGN KEY (owner_id, skill_source_id, revision_id) REFERENCES skill_revisions(owner_id, skill_source_id, id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS skill_catalog_entries (
          owner_id TEXT NOT NULL,
          id TEXT NOT NULL,
          provider TEXT NOT NULL CHECK (provider IN ('skills-sh','skillx')),
          slug TEXT NOT NULL,
          display_name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          metadata_json TEXT NOT NULL DEFAULT '{}',
          fetched_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, id),
          UNIQUE (owner_id, provider, slug),
          FOREIGN KEY (owner_id) REFERENCES principals(id) ON DELETE RESTRICT
        );

        CREATE TABLE IF NOT EXISTS skill_import_jobs (
          owner_id TEXT NOT NULL,
          id TEXT NOT NULL,
          source_kind TEXT NOT NULL CHECK (source_kind IN ('skills-sh','skillx','git')),
          source_ref TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
          progress_json TEXT NOT NULL DEFAULT '{}',
          result_json TEXT,
          error_code TEXT,
          skill_revision_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner_id, id),
          FOREIGN KEY (owner_id, skill_revision_id) REFERENCES skill_revisions(owner_id, id) ON DELETE RESTRICT
        );
        CREATE INDEX IF NOT EXISTS skill_import_jobs_state_idx ON skill_import_jobs(owner_id, state, updated_at DESC);

        CREATE TRIGGER IF NOT EXISTS skill_sources_state_transition
        BEFORE UPDATE OF state ON skill_sources
        FOR EACH ROW
        WHEN NOT (
          (OLD.state = 'enabled' AND NEW.state IN ('enabled','disabled','archived')) OR
          (OLD.state = 'disabled' AND NEW.state IN ('disabled','enabled','archived'))
        )
        BEGIN
          SELECT RAISE(ABORT, 'illegal skill state transition');
        END;

        CREATE TRIGGER IF NOT EXISTS skill_revisions_immutable
        BEFORE UPDATE ON skill_revisions
        FOR EACH ROW
        WHEN (
          OLD.owner_id IS NOT NEW.owner_id OR
          OLD.id IS NOT NEW.id OR
          OLD.skill_source_id IS NOT NEW.skill_source_id OR
          OLD.parent_revision_id IS NOT NEW.parent_revision_id OR
          OLD.origin IS NOT NEW.origin OR
          OLD.bundle_sha256 IS NOT NEW.bundle_sha256 OR
          OLD.content_sha256 IS NOT NEW.content_sha256 OR
          OLD.has_executable_assets IS NOT NEW.has_executable_assets
        )
        BEGIN
          SELECT RAISE(ABORT, 'skill revisions are immutable; create a new revision');
        END;

        CREATE TRIGGER IF NOT EXISTS skill_import_jobs_terminal_once
        BEFORE UPDATE ON skill_import_jobs
        FOR EACH ROW
        WHEN (
          OLD.state IN ('succeeded','failed','cancelled') AND
          (NEW.state IS NOT OLD.state OR NEW.result_json IS NOT OLD.result_json OR NEW.error_code IS NOT OLD.error_code)
        )
        BEGIN
          SELECT RAISE(ABORT, 'terminal skill import jobs are immutable');
        END;

        -- A dedicated integration credential rather than a model provider: a TypeSafe key is not a
        -- gateway provider, and extending that closed enum would route it through gateway snapshots.
        CREATE TABLE IF NOT EXISTS integration_credentials (
          id TEXT PRIMARY KEY,
          principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          integration TEXT NOT NULL CHECK(integration IN ('typesafe')),
          label TEXT NOT NULL,
          active_version INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL CHECK(status IN ('ACTIVE', 'DISABLED', 'REVOKED')),
          generation INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS integration_credentials_principal_idx
          ON integration_credentials(principal_id, integration);

        -- The envelope columns mirror model_provider_credential_versions. The value is written once per
        -- version and read only by the decrypting path, so no read operation can return it.
        CREATE TABLE IF NOT EXISTS integration_credential_versions (
          principal_id TEXT NOT NULL,
          credential_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          key_version INTEGER NOT NULL,
          nonce TEXT NOT NULL,
          ciphertext TEXT NOT NULL,
          auth_tag TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(principal_id, credential_id, version),
          FOREIGN KEY(credential_id) REFERENCES integration_credentials(id) ON DELETE CASCADE
        );
      `);

      database.exec('UPDATE schema_meta SET version = 11;');
    });
    version = 11;
  }
  if (version === 11) {
    transaction(database, () => {
      database.exec(`
        -- Additive and nullable: a database at v12 still serves a release that predates this column,
        -- so a code-only rollback needs no data change.
        ALTER TABLE skill_revisions ADD COLUMN version TEXT;

        -- SQLite cannot ALTER a trigger, so it is recreated with the new column added to the guard.
        -- Without this, a revision's declared version would be the one field on an otherwise
        -- append-only row that could be silently rewritten.
        DROP TRIGGER IF EXISTS skill_revisions_immutable;
        CREATE TRIGGER skill_revisions_immutable
        BEFORE UPDATE ON skill_revisions
        FOR EACH ROW
        WHEN (
          OLD.owner_id IS NOT NEW.owner_id OR
          OLD.id IS NOT NEW.id OR
          OLD.skill_source_id IS NOT NEW.skill_source_id OR
          OLD.parent_revision_id IS NOT NEW.parent_revision_id OR
          OLD.origin IS NOT NEW.origin OR
          OLD.bundle_sha256 IS NOT NEW.bundle_sha256 OR
          OLD.content_sha256 IS NOT NEW.content_sha256 OR
          OLD.has_executable_assets IS NOT NEW.has_executable_assets OR
          OLD.version IS NOT NEW.version
        )
        BEGIN
          SELECT RAISE(ABORT, 'skill revisions are immutable; create a new revision');
        END;
      `);
      database.exec('UPDATE schema_meta SET version = 12;');
    });
    version = 12;
  }
  if (version === 12) {
    transaction(database, () => {
      database.exec(`
        -- MCP Events. Subscriptions are principal-scoped and keyed by the callback tuple, so a client
        -- refresh is an idempotent upsert. Webhook secrets are sealed with the secret keyring and bound
        -- to the subscription id and secret generation; the plaintext is never stored.
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          arguments_json TEXT NOT NULL,
          url TEXT NOT NULL,
          api_key_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'REVOKED')),
          secret_generation INTEGER NOT NULL CHECK (secret_generation > 0),
          secret_json TEXT NOT NULL,
          previous_secret_json TEXT,
          previous_secret_until INTEGER,
          expires_at INTEGER NOT NULL,
          last_delivery_at INTEGER,
          last_error TEXT,
          failed_since INTEGER,
          revoked_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(owner_id, url, name, arguments_json)
        );
        CREATE INDEX IF NOT EXISTS event_subscriptions_fanout_idx ON event_subscriptions(owner_id, name, state, expires_at);

        -- A callback URL proves it can verify signatures once per principal; reuse is time-bounded.
        CREATE TABLE IF NOT EXISTS event_callback_verifications (
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
          url TEXT NOT NULL,
          verified_at INTEGER NOT NULL,
          PRIMARY KEY(owner_id, url)
        );

        -- Transactional outbox: written in the same transaction as the terminal state change it
        -- describes. source_key is unique, so one task or agent yields at most one logical event.
        CREATE TABLE IF NOT EXISTS event_outbox (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
          source_key TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          occurred_at INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS event_outbox_created_idx ON event_outbox(created_at);

        CREATE TABLE IF NOT EXISTS event_deliveries (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL REFERENCES event_outbox(id) ON DELETE CASCADE,
          subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (status IN ('PENDING', 'DELIVERED', 'ABANDONED')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
          next_attempt_at INTEGER NOT NULL,
          lease_until INTEGER,
          lease_token TEXT,
          last_error TEXT,
          first_attempt_at INTEGER,
          completed_at INTEGER,
          created_at INTEGER NOT NULL,
          UNIQUE(event_id, subscription_id)
        );
        CREATE INDEX IF NOT EXISTS event_deliveries_due_idx ON event_deliveries(status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS event_deliveries_subscription_idx ON event_deliveries(subscription_id, created_at DESC);
      `);
      database.exec('UPDATE schema_meta SET version = 13;');
    });
    version = 13;
  }
  if (version === 13) {
    transaction(database, () => {
      database.exec(`
        -- Last-good model catalog snapshots, so a provider outage serves a stale catalog instead of
        -- none. The OpenRouter row is public metadata shared by every principal. A provider row is a
        -- listing made with one principal's credential: it carries that principal and credential and
        -- is removed with the credential, so it can never be served to anyone else.
        CREATE TABLE IF NOT EXISTS model_catalog_snapshots (
          cache_key TEXT PRIMARY KEY,
          source TEXT NOT NULL CHECK (source IN ('provider', 'openrouter')),
          provider TEXT NOT NULL,
          principal_id TEXT REFERENCES principals(id) ON DELETE CASCADE,
          credential_id TEXT REFERENCES model_provider_credentials(id) ON DELETE CASCADE,
          credential_version INTEGER,
          entries_json TEXT NOT NULL,
          fetched_at INTEGER NOT NULL,
          CHECK (
            (source = 'openrouter' AND principal_id IS NULL AND credential_id IS NULL AND credential_version IS NULL) OR
            (source = 'provider' AND principal_id IS NOT NULL AND credential_id IS NOT NULL AND credential_version IS NOT NULL)
          )
        );
        CREATE INDEX IF NOT EXISTS model_catalog_snapshots_credential_idx ON model_catalog_snapshots(credential_id);
      `);
      database.exec('UPDATE schema_meta SET version = 14;');
    });
    version = 14;
  }
  if (version === 14) {
    transaction(database, () => {
      database.exec(`
        -- Persisted Pi sessions: the canonical message log of an agent, owned by the runner and
        -- seeded into a fresh agent container through its stdin start record. Agents never get a
        -- mount, the database path, or any secret. A row exists only for an agent spawned with
        -- session persistence on, so its presence records that decision.
        CREATE TABLE IF NOT EXISTS agent_sessions (
          agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
          workspace_id TEXT NOT NULL,
          workspace_generation INTEGER NOT NULL,
          root_agent_id TEXT NOT NULL,
          -- The predecessor this agent continues. The partial unique index below lets at most one
          -- successor exist, so concurrent continuations of one agent cannot both win.
          continued_from TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          head_sha256 TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('ACTIVE', 'SEALED', 'PURGED')),
          -- Cleared when the log is incomplete or over its bounds; the run itself is unaffected.
          continuable INTEGER NOT NULL DEFAULT 1 CHECK(continuable IN (0, 1)),
          retain_until INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS agent_sessions_single_successor
          ON agent_sessions(continued_from) WHERE continued_from IS NOT NULL;
        CREATE INDEX IF NOT EXISTS agent_sessions_workspace ON agent_sessions(owner_id, workspace_id);
        CREATE INDEX IF NOT EXISTS agent_sessions_retention ON agent_sessions(state, retain_until);
        CREATE TABLE IF NOT EXISTS agent_session_messages (
          agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
          agent_generation INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'toolResult')),
          message_json TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(agent_id, agent_generation, seq)
        );
      `);
      database.exec('UPDATE schema_meta SET version = 15;');
    });
    version = 15;
  }
  if (version === 15) {
    transaction(database, () => {
      database.exec(`
        -- Agent effect receipts live on the effect ledger itself. An effect is keyed by its agent
        -- lineage root, so a continuation that repeats a tool call finds its predecessor's effect.
        -- The stored result is the exact text the model received, bounded by the tool-result cap
        -- and owner-scoped through the agent row; it is cleared by retention and deleted with the
        -- workspace's agent state.
        ALTER TABLE agent_effects ADD COLUMN root_agent_id TEXT;
        ALTER TABLE agent_effects ADD COLUMN replay_class TEXT CHECK(replay_class IN ('read-safe', 'conditional-write', 'destructive'));
        ALTER TABLE agent_effects ADD COLUMN pre_image_sha256 TEXT;
        ALTER TABLE agent_effects ADD COLUMN intended_sha256 TEXT;
        ALTER TABLE agent_effects ADD COLUMN pre_entry TEXT CHECK(pre_entry IN ('file', 'directory', 'absent'));
        ALTER TABLE agent_effects ADD COLUMN result_sha256 TEXT;
        ALTER TABLE agent_effects ADD COLUMN result_json TEXT;
        -- The stored text's size in bytes, set exactly when result_json is, so the per-lineage
        -- receipt cap is summed from an index instead of from the text.
        ALTER TABLE agent_effects ADD COLUMN result_bytes INTEGER CHECK(result_bytes IS NULL OR result_bytes > 0);
        ALTER TABLE agent_effects ADD COLUMN result_reconciled INTEGER NOT NULL DEFAULT 0 CHECK(result_reconciled IN (0, 1));
        ALTER TABLE agent_effects ADD COLUMN executor_generation INTEGER;
        ALTER TABLE agent_effects ADD COLUMN workspace_generation INTEGER;
        ALTER TABLE agent_effects ADD COLUMN retain_until INTEGER;
        UPDATE agent_effects SET
          root_agent_id=COALESCE((SELECT root_agent_id FROM agent_sessions WHERE agent_sessions.agent_id=agent_effects.agent_id), agent_id),
          workspace_generation=(SELECT workspace_generation FROM agents WHERE agents.id=agent_effects.agent_id);
        CREATE UNIQUE INDEX IF NOT EXISTS agent_effects_lineage ON agent_effects(root_agent_id, request_id, kind);
        CREATE INDEX IF NOT EXISTS agent_effects_workspace ON agent_effects(owner_id, workspace_id);
        CREATE INDEX IF NOT EXISTS agent_effects_receipt_retention ON agent_effects(retain_until) WHERE result_json IS NOT NULL;
        CREATE INDEX IF NOT EXISTS agent_effects_receipt_bytes ON agent_effects(root_agent_id, result_bytes) WHERE result_bytes IS NOT NULL;
      `);
      database.exec('UPDATE schema_meta SET version = 16;');
    });
    version = 16;
  }
  if (version === 16) {
    transaction(database, () => {
      database.exec(`
        -- The agent engine an agent runs on. Every agent before this version ran the coding
        -- runtime; a continuation keeps its predecessor's engine.
        ALTER TABLE agents ADD COLUMN runtime TEXT NOT NULL DEFAULT 'pi-coding' CHECK(runtime IN ('pi-coding', 'pi-durable'));
        -- Set when a durable agent's session store still held unfinished tasks as the agent ended,
        -- so a continuation would resume them. Never set for the coding runtime.
        ALTER TABLE agent_sessions ADD COLUMN run_resumable INTEGER NOT NULL DEFAULT 0 CHECK(run_resumable IN (0, 1));
      `);
      database.exec('UPDATE schema_meta SET version = 17;');
    });
    version = 17;
  }
  if (version === 17) {
    // Rebuilding knowledge_items widens its kind and scope CHECKs. Child tables keep their
    // references by name, so foreign keys are off for the swap and checked before commit.
    database.exec('PRAGMA foreign_keys = OFF;');
    try {
      transaction(database, () => {
        database.exec(`
          ${knowledgeItemsTableSql('knowledge_items_v18', 18)}
          INSERT INTO knowledge_items_v18
            (id, principal_id, kind, scope, project_id, workspace_id, repository_key, source_memory_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
            SELECT id, principal_id, kind, scope, project_id, workspace_id, NULL, NULL, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json
            FROM knowledge_items;
          DROP TABLE knowledge_items;
          ALTER TABLE knowledge_items_v18 RENAME TO knowledge_items;
          ${KNOWLEDGE_ITEMS_V10_INDEXES_SQL}
          ${KNOWLEDGE_ITEMS_V18_INDEXES_SQL}
        `);
        // After the indexes, so each lookup of the repair is indexed rather than a scan.
        repairImportedMemoryMirrors(database);
        database.exec('UPDATE schema_meta SET version = 18;');
        const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error(`foreign key integrity check failed after schema v18 migration: ${JSON.stringify(fkViolations)}`);
        }
      });
      version = 18;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }
  if (version === 18) {
    // The managed official CLI engines become agent runtimes. SQLite cannot alter a CHECK, so the
    // agents table is rebuilt with the wider one; its rows, columns and indexes are unchanged.
    database.exec('PRAGMA foreign_keys = OFF;');
    try {
      transaction(database, () => {
        rebuildAgentsRuntimeCheck(database, AGENTS_RUNTIME_CHECK_V17, AGENTS_RUNTIME_CHECK_V19);
        database.exec('UPDATE schema_meta SET version = 19;');
        const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error(`foreign key integrity check failed after schema v19 migration: ${JSON.stringify(fkViolations)}`);
        }
      });
      version = 19;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }
  if (version === 19) {
    // Lifecycle-command receipts: the engine's ACKNOWLEDGED and APPLIED states, cancel receipts, and
    // the runner's request id the engine answers by. SQLite cannot alter a CHECK, so the table is
    // rebuilt; every row keeps its columns and gets no request id.
    database.exec('PRAGMA foreign_keys = OFF;');
    try {
      transaction(database, () => {
        rebuildAgentMessages(database, 20);
        database.exec('UPDATE schema_meta SET version = 20;');
        const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error(`foreign key integrity check failed after schema v20 migration: ${JSON.stringify(fkViolations)}`);
        }
      });
      version = 20;
    } finally {
      database.exec('PRAGMA foreign_keys = ON;');
    }
  }
  if (version === 20) {
    // Canonical agent sessions (ADR 0017). Each agent stores its session ID, set at spawn, because
    // closing a workspace deletes the session rows that name a continuation's root while the agent
    // rows stay; compaction copies it onto the tombstone. Existing tombstones get none. A downgrade
    // keeps both columns, so a re-upgrade finds them, keeps every stored ID and fills only the rest.
    transaction(database, () => {
      for (const table of ['agents', 'agent_tombstones']) {
        const present = database.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='session_id'`).get();
        if (!present) database.exec(`ALTER TABLE ${table} ADD COLUMN session_id TEXT;`);
      }
      backfillAgentSessionIds(database);
      database.exec('UPDATE schema_meta SET version = 21;');
    });
    version = 21;
  }
  if (version !== 21) throw new Error(`unsupported state schema version ${version}`);
}

/**
 * The session ID of every agent that has none at the v21 migration. An agent whose session row still names its
 * continuation root gets that root's session. An agent with no session row in an active workspace
 * was spawned without persistence and is its own root. In any other workspace the rows may already
 * have been deleted with the workspace, so the root is unknown and the agent gets no session rather
 * than a guessed one.
 */
function backfillAgentSessionIds(database: DatabaseSync): void {
  const rows = database.prepare(`SELECT agents.id AS id, agents.owner_id AS ownerId, sessions.root_agent_id AS rootAgentId,
      workspaces.status AS workspaceStatus
    FROM agents
    LEFT JOIN agent_sessions sessions ON sessions.agent_id=agents.id
    LEFT JOIN workspaces ON workspaces.owner_id=agents.owner_id AND workspaces.id=agents.workspace_id
    WHERE agents.session_id IS NULL`)
    .all() as Array<{ id: string; ownerId: string; rootAgentId: string | null; workspaceStatus: string | null }>;
  const update = database.prepare('UPDATE agents SET session_id=? WHERE id=?');
  for (const row of rows) {
    const root = row.rootAgentId ?? (row.workspaceStatus === 'ACTIVE' ? row.id : null);
    if (root !== null) update.run(agentSessionId(row.ownerId, root), row.id);
  }
}

/**
 * Steps the state schema from v21 back to v20 without losing a session ID. A v20 runner names
 * every column it writes and never reads `session_id`, so both nullable columns stay in place: the
 * IDs of continuations whose workspace closed, and of compacted agents, cannot be derived again,
 * and a re-upgrade keeps them. Agents and tombstones a v20 runner writes get none until the
 * re-upgrade backfills the agents whose root is still recorded.
 */
export function downgradeStateSchemaToV20(database: DatabaseSync): void {
  const version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  if (version !== 21) throw new Error(`state schema must be version 21 before downgrade, got ${version}`);
  database.exec('UPDATE schema_meta SET version = 20;');
}

/**
 * The agent_messages table as of a schema version. Version 20 adds the engine-reported receipt
 * states, the `cancel` command kind and the runner's request id for a sent command.
 */
function agentMessagesTableSql(name: string, schemaVersion: 19 | 20): string {
  const v20 = schemaVersion === 20;
  return `
    CREATE TABLE ${name} (
      owner_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
      workspace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_generation INTEGER NOT NULL,
      runner_epoch INTEGER NOT NULL DEFAULT 1,
      idempotency_key TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN (${v20 ? "'steer', 'followUp', 'cancel'" : "'steer', 'followUp'"})),
      state TEXT NOT NULL CHECK(state IN (${v20 ? "'RESERVED', 'SENT', 'ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'UNKNOWN'" : "'RESERVED', 'SENT', 'REJECTED', 'UNKNOWN'"})),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      error TEXT,${v20 ? '\n      request_id TEXT,' : ''}
      PRIMARY KEY(owner_id, workspace_id, agent_id, idempotency_key),
      FOREIGN KEY(owner_id, workspace_id) REFERENCES workspaces(owner_id, id) ON DELETE CASCADE,
      FOREIGN KEY(agent_id) REFERENCES agents(id) ON DELETE CASCADE
    );`;
}

const AGENT_MESSAGES_V19_COLUMNS = 'owner_id, workspace_id, agent_id, agent_generation, runner_epoch, idempotency_key, payload_hash, mode, state, created_at, updated_at, error';

/** Rebuilds agent_messages at a schema version, keeping every row's v19 columns and every index. Callers hold a transaction with foreign keys off. */
function rebuildAgentMessages(database: DatabaseSync, schemaVersion: 19 | 20): void {
  const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='agent_messages' AND sql IS NOT NULL ORDER BY name").all() as Array<{ sql: string }>;
  database.exec(agentMessagesTableSql('agent_messages_rebuild', schemaVersion));
  database.exec(`
    INSERT INTO agent_messages_rebuild (${AGENT_MESSAGES_V19_COLUMNS}) SELECT ${AGENT_MESSAGES_V19_COLUMNS} FROM agent_messages;
    DROP TABLE agent_messages;
    ALTER TABLE agent_messages_rebuild RENAME TO agent_messages;
  `);
  for (const index of indexes) database.exec(index.sql);
}

/**
 * Steps the state schema from v20 back to v19. A v19 runner knows no engine-reported receipt state
 * and no cancel receipt, so `ACKNOWLEDGED` and `APPLIED` become `SENT` (the state it last recorded
 * before the engine answered) and cancel receipts are dropped; `agent_cancel` never replays them.
 */
export function downgradeStateSchemaToV19(database: DatabaseSync): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  if (version === 21) {
    downgradeStateSchemaToV20(database);
    version = 20;
  }
  if (version !== 20) throw new Error(`state schema must be version 20 before downgrade, got ${version}`);
  database.exec('PRAGMA foreign_keys = OFF;');
  try {
    transaction(database, () => {
      database.exec(`
        DELETE FROM agent_messages WHERE mode='cancel';
        UPDATE agent_messages SET state='SENT' WHERE state IN ('ACKNOWLEDGED', 'APPLIED');
      `);
      rebuildAgentMessages(database, 19);
      database.exec('UPDATE schema_meta SET version = 19;');
      const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`foreign key integrity check failed after schema v19 downgrade: ${JSON.stringify(fkViolations)}`);
      }
    });
  } finally {
    database.exec('PRAGMA foreign_keys = ON;');
  }
}

/** The agents.runtime constraint from schema v17, and the wider one v19 adds the managed CLI engines to. */
const AGENTS_RUNTIME_CHECK_V17 = "CHECK(runtime IN ('pi-coding', 'pi-durable'))";
const AGENTS_RUNTIME_CHECK_V19 = "CHECK(runtime IN ('pi-coding', 'pi-durable', 'codex', 'claude-code'))";

/**
 * Rebuilds the agents table with one runtime CHECK swapped for another, keeping the stored
 * definition otherwise byte for byte, every row, and every index. Callers run it inside a
 * transaction with foreign keys off, so the tables that reference agents keep their rows, and
 * check foreign keys before commit.
 */
function rebuildAgentsRuntimeCheck(database: DatabaseSync, from: string, to: string): void {
  const table = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'").get() as { sql: string } | undefined;
  if (!table || table.sql.split(from).length !== 2) {
    throw new Error('the agents table does not carry the expected runtime constraint; refusing to rebuild it');
  }
  const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='agents' AND sql IS NOT NULL ORDER BY name").all() as Array<{ sql: string }>;
  const rebuilt = table.sql.replace(from, to).replace(/^CREATE TABLE\s+(?:"agents"|agents)(?=\s*\()/u, 'CREATE TABLE agents_rebuild');
  if (!rebuilt.startsWith('CREATE TABLE agents_rebuild')) throw new Error('the agents table definition has an unexpected form; refusing to rebuild it');
  database.exec(rebuilt);
  database.exec(`
    INSERT INTO agents_rebuild SELECT * FROM agents;
    DROP TABLE agents;
    ALTER TABLE agents_rebuild RENAME TO agents;
  `);
  for (const index of indexes) database.exec(index.sql);
}

/**
 * Agents on a managed CLI engine have no v18 representation. With consent they are kept as
 * finished records of the default engine, which loses which engine ran them; no such agent is
 * running while the runner is stopped for a downgrade, and none was ever continuable.
 */
export function downgradeStateSchemaToV18(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  if (version === 21 || version === 20) {
    if (!allowDataLoss) assertNoManagedCliAgents(database);
    downgradeStateSchemaToV19(database);
    version = 19;
  }
  if (version !== 19) throw new Error(`state schema must be version 19 before downgrade, got ${version}`);
  if (!allowDataLoss) assertNoManagedCliAgents(database);
  database.exec('PRAGMA foreign_keys = OFF;');
  try {
    transaction(database, () => {
      database.exec("UPDATE agents SET runtime='pi-coding' WHERE runtime IN ('codex', 'claude-code');");
      rebuildAgentsRuntimeCheck(database, AGENTS_RUNTIME_CHECK_V19, AGENTS_RUNTIME_CHECK_V17);
      database.exec('UPDATE schema_meta SET version = 18;');
      const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`foreign key integrity check failed after schema v18 downgrade: ${JSON.stringify(fkViolations)}`);
      }
    });
  } finally {
    database.exec('PRAGMA foreign_keys = ON;');
  }
}

function assertNoManagedCliAgents(database: DatabaseSync): void {
  const count = (database.prepare("SELECT count(*) as count FROM agents WHERE runtime IN ('codex', 'claude-code')").get() as { count: number }).count;
  if (count > 0) {
    throw new Error('cannot downgrade state schema to v18: agents of a managed CLI runtime exist (allowDataLoss required)');
  }
}

/**
 * The knowledge_items table as of a schema version. Version 18 adds the `note` and `runbook`
 * kinds, the `repository` scope keyed by the same normalized repository key as repository
 * memories, and `source_memory_id`, which marks a row as the copy of one legacy memory.
 */
function knowledgeItemsTableSql(name: string, schemaVersion: 10 | 18): string {
  const v18 = schemaVersion === 18;
  return `
    CREATE TABLE ${name} (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
      kind TEXT NOT NULL CHECK (kind IN (${v18 ? "'memory','journal','note','runbook'" : "'memory','journal'"})),
      scope TEXT NOT NULL CHECK (scope IN (${v18 ? "'owner','project','workspace','repository'" : "'owner','project','workspace'"})),
      project_id TEXT,
      workspace_id TEXT,${v18 ? `
      repository_key TEXT CHECK (repository_key IS NULL OR (length(repository_key) = 64 AND repository_key NOT GLOB '*[^0-9a-f]*')),
      source_memory_id TEXT,` : ''}
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      journal_type TEXT CHECK (journal_type IN ('engineering-log','decision-record','session-reflection') OR journal_type IS NULL),
      occurred_at INTEGER,
      generation INTEGER NOT NULL CHECK (generation > 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER,
      deleted_at INTEGER,
      provenance_json TEXT NOT NULL,
      CHECK (${v18 ? `
        (scope='owner' AND project_id IS NULL AND workspace_id IS NULL AND repository_key IS NULL) OR
        (scope='project' AND project_id IS NOT NULL AND workspace_id IS NULL AND repository_key IS NULL) OR
        (scope='workspace' AND workspace_id IS NOT NULL AND repository_key IS NULL) OR
        (scope='repository' AND repository_key IS NOT NULL AND project_id IS NULL AND workspace_id IS NULL)` : `
        (scope='owner' AND project_id IS NULL AND workspace_id IS NULL) OR
        (scope='project' AND project_id IS NOT NULL AND workspace_id IS NULL) OR
        (scope='workspace' AND workspace_id IS NOT NULL)`}
      ),
      CHECK (
        (kind='journal' AND journal_type IS NOT NULL AND occurred_at IS NOT NULL) OR
        (${v18 ? "kind IN ('memory','note','runbook')" : "kind='memory'"} AND journal_type IS NULL)
      ),
      FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );`;
}

const KNOWLEDGE_ITEMS_V10_INDEXES_SQL = `
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_owner_mem_active ON knowledge_items(principal_id, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='owner';
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_project_mem_active ON knowledge_items(principal_id, project_id, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='project';
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_workspace_mem_active ON knowledge_items(principal_id, workspace_id, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='workspace';
  CREATE INDEX IF NOT EXISTS knowledge_items_scope_lookup ON knowledge_items(principal_id, kind, scope, updated_at DESC);
  CREATE INDEX IF NOT EXISTS knowledge_items_project_lookup ON knowledge_items(principal_id, project_id, occurred_at DESC, updated_at DESC);
  CREATE INDEX IF NOT EXISTS knowledge_items_workspace_lookup ON knowledge_items(principal_id, workspace_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS knowledge_items_timeline ON knowledge_items(principal_id, occurred_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS knowledge_items_expiry ON knowledge_items(expires_at, deleted_at);
`;

/**
 * Titles stay unique only for `memory`, now also per repository. `note`, `runbook` and `journal`
 * titles may repeat, so two accepted suggestions with one title never collide. A legacy memory
 * has at most one knowledge copy.
 */
const KNOWLEDGE_ITEMS_V18_INDEXES_SQL = `
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_repository_mem_active ON knowledge_items(principal_id, repository_key, title) WHERE deleted_at IS NULL AND kind='memory' AND scope='repository';
  CREATE UNIQUE INDEX IF NOT EXISTS knowledge_items_source_memory ON knowledge_items(principal_id, source_memory_id) WHERE source_memory_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS knowledge_items_repository_lookup ON knowledge_items(principal_id, repository_key, updated_at DESC) WHERE repository_key IS NOT NULL;
`;

/**
 * Schema v10 copied each legacy memory into knowledge_items under a derived `kn_` id, filed
 * repository memories under a synthetic project, and never redacted, updated or retired those
 * copies. The repair links each copy to its memory, retires the copy of a memory that is deleted
 * or expired, and marks every remaining copy out of date (`updated_at = 0`, older than any memory
 * write). It moves nothing into the repository scope that agent admission reads: the memory copy
 * (run at runner start and from the Dashboard) counts each marked copy as pending and rewrites it
 * from its live memory through the secret redactor, which this schema step cannot reach. Without
 * the mark an owner or workspace copy would look current, since v10 kept the memory's scope and
 * `updated_at`. A marked copy that cannot be rewritten is retired, failing closed. A copy the owner
 * deleted stays deleted and is not rewritten.
 */
function repairImportedMemoryMirrors(database: DatabaseSync): void {
  const hasMemories = (database.prepare("SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name='memories'").get() as { count: number }).count;
  if (hasMemories === 0) return;
  const now = Date.now();
  // SAFETY: node:sqlite returns untyped rows; the selected columns are named here.
  const rows = database.prepare(`
    SELECT m.id AS memory_id, m.principal_id AS principal_id, m.deleted_at AS memory_deleted_at, m.expires_at AS memory_expires_at,
      k.id AS item_id, k.deleted_at AS item_deleted_at
    FROM memories m JOIN knowledge_items k ON k.id = 'kn_' || substr(m.id, 5) AND k.principal_id = m.principal_id AND k.kind = 'memory'
    WHERE m.id LIKE 'mem\\_%' ESCAPE '\\'
    ORDER BY m.id
  `).all() as unknown as { memory_id: string; principal_id: string; memory_deleted_at: number | null; memory_expires_at: number; item_id: string; item_deleted_at: number | null }[];
  const link = database.prepare('UPDATE knowledge_items SET source_memory_id = ? WHERE id = ?');
  const retire = database.prepare('UPDATE knowledge_items SET deleted_at = ?, generation = generation + 1, updated_at = ? WHERE id = ?');
  const markOutOfDate = database.prepare('UPDATE knowledge_items SET updated_at = 0 WHERE id = ?');
  const dropSearch = database.prepare('DELETE FROM knowledge_fts WHERE item_id = ?');
  const dropJobs = database.prepare('DELETE FROM knowledge_index_jobs WHERE principal_id = ? AND item_id = ?');
  const dropLinks = database.prepare('DELETE FROM knowledge_links WHERE principal_id = ? AND (source_id = ? OR target_id = ?)');
  for (const row of rows) {
    link.run(row.memory_id, row.item_id);
    if (row.item_deleted_at !== null) continue;
    const memoryGone = row.memory_deleted_at !== null || row.memory_expires_at <= now;
    if (!memoryGone) {
      markOutOfDate.run(row.item_id);
      continue;
    }
    retire.run(now, now, row.item_id);
    dropSearch.run(row.item_id);
    dropJobs.run(row.principal_id, row.item_id);
    dropLinks.run(row.principal_id, row.item_id, row.item_id);
  }
}

/**
 * Note, runbook and repository-scoped knowledge have no v17 representation, so dropping them
 * needs explicit consent while any exist. Copies of legacy memories keep their rows; repository
 * copies return to the synthetic project schema v10 filed them under.
 */
export function downgradeStateSchemaToV17(database: DatabaseSync, allowDataLoss = false): void {
  const version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  if (version !== 21 && version !== 20 && version !== 19 && version !== 18) throw new Error(`state schema must be version 18 before downgrade, got ${version}`);
  const unrepresentable = "kind IN ('note','runbook') OR (scope='repository' AND source_memory_id IS NULL)";
  // Every refusal check runs before stepping down from the head, so a refused downgrade leaves it untouched.
  if ((version === 21 || version === 20 || version === 19) && !allowDataLoss) assertNoManagedCliAgents(database);
  if (!allowDataLoss) {
    const count = (database.prepare(`SELECT count(*) as count FROM knowledge_items WHERE ${unrepresentable}`).get() as { count: number }).count;
    if (count > 0) {
      throw new Error('cannot downgrade state schema to v17: note, runbook or repository knowledge exists (allowDataLoss required)');
    }
  }
  if (version === 21 || version === 20 || version === 19) downgradeStateSchemaToV18(database, allowDataLoss);
  database.exec('PRAGMA foreign_keys = OFF;');
  try {
    transaction(database, () => {
      database.exec(`
        DELETE FROM knowledge_fts WHERE item_id IN (SELECT id FROM knowledge_items WHERE ${unrepresentable});
        DELETE FROM knowledge_tags WHERE item_id IN (SELECT id FROM knowledge_items WHERE ${unrepresentable});
        DELETE FROM knowledge_links WHERE source_id IN (SELECT id FROM knowledge_items WHERE ${unrepresentable}) OR target_id IN (SELECT id FROM knowledge_items WHERE ${unrepresentable});
        DELETE FROM knowledge_embeddings WHERE item_id IN (SELECT id FROM knowledge_items WHERE ${unrepresentable});
        DELETE FROM knowledge_index_jobs WHERE item_id IN (SELECT id FROM knowledge_items WHERE ${unrepresentable});
        DELETE FROM knowledge_items WHERE ${unrepresentable};
        DROP INDEX IF EXISTS knowledge_items_repository_mem_active;
        DROP INDEX IF EXISTS knowledge_items_source_memory;
        DROP INDEX IF EXISTS knowledge_items_repository_lookup;
        ${knowledgeItemsTableSql('knowledge_items_v17', 10)}
        INSERT INTO knowledge_items_v17
          (id, principal_id, kind, scope, project_id, workspace_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json)
          SELECT id, principal_id, kind,
            CASE WHEN scope='repository' THEN 'project' ELSE scope END,
            CASE WHEN scope='repository' THEN 'prj_imported_' || substr(repository_key, 1, 16) ELSE project_id END,
            workspace_id, title, content, content_sha256, journal_type, occurred_at, generation, created_at, updated_at, expires_at, deleted_at, provenance_json
          FROM knowledge_items ORDER BY id;
        DELETE FROM knowledge_fts WHERE item_id NOT IN (SELECT id FROM knowledge_items_v17);
        DELETE FROM knowledge_tags WHERE item_id NOT IN (SELECT id FROM knowledge_items_v17);
        DELETE FROM knowledge_links WHERE source_id NOT IN (SELECT id FROM knowledge_items_v17) OR target_id NOT IN (SELECT id FROM knowledge_items_v17);
        DELETE FROM knowledge_embeddings WHERE item_id NOT IN (SELECT id FROM knowledge_items_v17);
        DELETE FROM knowledge_index_jobs WHERE item_id NOT IN (SELECT id FROM knowledge_items_v17);
        DROP TABLE knowledge_items;
        ALTER TABLE knowledge_items_v17 RENAME TO knowledge_items;
        ${KNOWLEDGE_ITEMS_V10_INDEXES_SQL}
        UPDATE schema_meta SET version = 17;
      `);
      const fkViolations = database.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`foreign key integrity check failed after schema v17 downgrade: ${JSON.stringify(fkViolations)}`);
      }
    });
  } finally {
    database.exec('PRAGMA foreign_keys = ON;');
  }
}

function assertNoDurableAgents(database: DatabaseSync): void {
  const durable = (database.prepare("SELECT count(*) as count FROM agents WHERE runtime='pi-durable'").get() as { count: number }).count;
  if (durable > 0) {
    throw new Error('cannot downgrade state schema to v16: durable-runtime agents exist (allowDataLoss required)');
  }
}

/**
 * Durable agents keep their session in a runner-side store keyed by lineage; dropping the runtime
 * column would let a continuation of one run on the coding runtime, so it needs explicit consent
 * while any durable agent exists.
 */
export function downgradeStateSchemaToV16(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // Every refusal check runs before stepping down from the head, so a refused downgrade leaves it untouched.
  if (version === 21 || version === 20 || version === 19 || version === 18) {
    if (!allowDataLoss) assertNoDurableAgents(database);
    downgradeStateSchemaToV17(database, allowDataLoss);
    version = 17;
  }
  if (version !== 17) throw new Error(`state schema must be version 17 before downgrade, got ${version}`);
  if (!allowDataLoss) assertNoDurableAgents(database);
  transaction(database, () => {
    database.exec(`
      ALTER TABLE agent_sessions DROP COLUMN run_resumable;
      ALTER TABLE agents DROP COLUMN runtime;
      UPDATE schema_meta SET version = 16;
    `);
  });
}

/**
 * Effect receipts let a repeated agent tool call return its original result. Dropping them turns
 * every such repeat into an unknown outcome, so it needs explicit consent while any stored result
 * text exists. Effects that kept only hashes (every agent spawned without session persistence)
 * carry no result to lose and do not block it.
 */
export function downgradeStateSchemaToV15(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The receipt check runs before stepping down from the head, so a refused downgrade leaves it untouched.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17) {
    if (!allowDataLoss) assertNoReceipts(database);
    downgradeStateSchemaToV16(database, allowDataLoss);
    version = 16;
  }
  if (version !== 16) throw new Error(`state schema must be version 16 before downgrade, got ${version}`);
  if (!allowDataLoss) assertNoReceipts(database);
  transaction(database, () => {
    database.exec(`
      DROP INDEX IF EXISTS agent_effects_receipt_bytes;
      DROP INDEX IF EXISTS agent_effects_receipt_retention;
      DROP INDEX IF EXISTS agent_effects_workspace;
      DROP INDEX IF EXISTS agent_effects_lineage;
      ALTER TABLE agent_effects DROP COLUMN retain_until;
      ALTER TABLE agent_effects DROP COLUMN workspace_generation;
      ALTER TABLE agent_effects DROP COLUMN executor_generation;
      ALTER TABLE agent_effects DROP COLUMN result_reconciled;
      ALTER TABLE agent_effects DROP COLUMN result_bytes;
      ALTER TABLE agent_effects DROP COLUMN result_json;
      ALTER TABLE agent_effects DROP COLUMN result_sha256;
      ALTER TABLE agent_effects DROP COLUMN pre_entry;
      ALTER TABLE agent_effects DROP COLUMN intended_sha256;
      ALTER TABLE agent_effects DROP COLUMN pre_image_sha256;
      ALTER TABLE agent_effects DROP COLUMN replay_class;
      ALTER TABLE agent_effects DROP COLUMN root_agent_id;
      UPDATE schema_meta SET version = 15;
    `);
  });
}

function assertNoReceipts(database: DatabaseSync): void {
  const receipts = (database.prepare('SELECT count(*) as count FROM agent_effects WHERE result_json IS NOT NULL').get() as { count: number }).count;
  if (receipts > 0) {
    throw new Error('cannot downgrade state schema to v15: agent effect receipts exist (allowDataLoss required)');
  }
}

function assertNoPersistedSessions(database: DatabaseSync): void {
  const sessions = (database.prepare('SELECT count(*) as count FROM agent_sessions').get() as { count: number }).count;
  if (sessions > 0) {
    throw new Error('cannot downgrade state schema to v14: persisted agent sessions exist (allowDataLoss required)');
  }
}

/**
 * Persisted agent sessions are conversation history, not durable effects. Dropping them removes
 * the ability to continue those agents, so it needs explicit consent while any session exists.
 */
export function downgradeStateSchemaToV14(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first. The
  // session check runs before that step, so a refused downgrade leaves the head schema untouched.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16) {
    if (!allowDataLoss) assertNoPersistedSessions(database);
    downgradeStateSchemaToV15(database, allowDataLoss);
    version = 15;
  }
  if (version !== 15) throw new Error(`state schema must be version 15 before downgrade, got ${version}`);
  if (!allowDataLoss) assertNoPersistedSessions(database);
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS agent_session_messages;
      DROP INDEX IF EXISTS agent_sessions_retention;
      DROP INDEX IF EXISTS agent_sessions_workspace;
      DROP INDEX IF EXISTS agent_sessions_single_successor;
      DROP TABLE IF EXISTS agent_sessions;
      UPDATE schema_meta SET version = 14;
    `);
  });
}

/** Catalog snapshots are a cache the runner rebuilds from providers, so dropping them loses nothing durable. */
export function downgradeStateSchemaToV13(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15) {
    downgradeStateSchemaToV14(database, allowDataLoss);
    version = 14;
  }
  if (version !== 14) throw new Error(`state schema must be version 14 before downgrade, got ${version}`);
  transaction(database, () => {
    database.exec(`
      DROP INDEX IF EXISTS model_catalog_snapshots_credential_idx;
      DROP TABLE IF EXISTS model_catalog_snapshots;
      UPDATE schema_meta SET version = 13;
    `);
  });
}

export function downgradeStateSchemaToV12(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14) {
    downgradeStateSchemaToV13(database, allowDataLoss);
    version = 13;
  }
  if (version !== 13) throw new Error(`state schema must be version 13 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const subscriptions = (database.prepare('SELECT count(*) as count FROM event_subscriptions').get() as { count: number }).count;
    const events = (database.prepare('SELECT count(*) as count FROM event_outbox').get() as { count: number }).count;
    if (subscriptions > 0 || events > 0) {
      throw new Error('cannot downgrade state schema to v12: event subscriptions or undelivered events exist (allowDataLoss required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS event_deliveries;
      DROP TABLE IF EXISTS event_outbox;
      DROP TABLE IF EXISTS event_callback_verifications;
      DROP TABLE IF EXISTS event_subscriptions;
      UPDATE schema_meta SET version = 12;
    `);
  });
}

export function downgradeStateSchemaToV11(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version !== 12) throw new Error(`state schema must be version 12 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const versioned = (database.prepare('SELECT count(*) as count FROM skill_revisions WHERE version IS NOT NULL').get() as { count: number }).count;
    if (versioned > 0) {
      throw new Error('cannot downgrade state schema to v11: skill revisions carry a declared version (allowDataLoss required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TRIGGER IF EXISTS skill_revisions_immutable;
      CREATE TRIGGER skill_revisions_immutable
      BEFORE UPDATE ON skill_revisions
      FOR EACH ROW
      WHEN (
        OLD.owner_id IS NOT NEW.owner_id OR
        OLD.id IS NOT NEW.id OR
        OLD.skill_source_id IS NOT NEW.skill_source_id OR
        OLD.parent_revision_id IS NOT NEW.parent_revision_id OR
        OLD.origin IS NOT NEW.origin OR
        OLD.bundle_sha256 IS NOT NEW.bundle_sha256 OR
        OLD.content_sha256 IS NOT NEW.content_sha256 OR
        OLD.has_executable_assets IS NOT NEW.has_executable_assets
      )
      BEGIN
        SELECT RAISE(ABORT, 'skill revisions are immutable; create a new revision');
      END;
      ALTER TABLE skill_revisions DROP COLUMN version;
      UPDATE schema_meta SET version = 11;
    `);
  });
}

export function downgradeStateSchemaToV10(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version !== 11) throw new Error(`state schema must be version 11 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const sourceCount = (database.prepare('SELECT count(*) as count FROM skill_sources').get() as { count: number }).count;
    const revisionCount = (database.prepare('SELECT count(*) as count FROM skill_revisions').get() as { count: number }).count;
    const setCount = (database.prepare('SELECT count(*) as count FROM skill_sets').get() as { count: number }).count;
    const jobCount = (database.prepare('SELECT count(*) as count FROM skill_import_jobs').get() as { count: number }).count;
    if (sourceCount > 0 || revisionCount > 0 || setCount > 0 || jobCount > 0) {
      throw new Error('cannot downgrade state schema to v10: skill tables contain records (export or discard required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TRIGGER IF EXISTS skill_import_jobs_terminal_once;
      DROP TRIGGER IF EXISTS skill_revisions_immutable;
      DROP TRIGGER IF EXISTS skill_sources_state_transition;
      DROP TABLE IF EXISTS skill_import_jobs;
      DROP TABLE IF EXISTS skill_catalog_entries;
      DROP TABLE IF EXISTS workspace_skill_assignments;
      DROP TABLE IF EXISTS workspace_skill_set_snapshots;
      DROP TABLE IF EXISTS skill_set_items;
      DROP TABLE IF EXISTS skill_sets;
      DROP TABLE IF EXISTS skill_revisions;
      DROP TABLE IF EXISTS skill_sources;
      DROP INDEX IF EXISTS skill_import_jobs_state_idx;
      DROP INDEX IF EXISTS skill_revisions_source_idx;
      UPDATE schema_meta SET version = 10;
    `);
  });
}

export function downgradeStateSchemaToV9(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version === 11) {
    downgradeStateSchemaToV10(database, allowDataLoss);
    version = 10;
  }
  if (version !== 10) throw new Error(`state schema must be version 10 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const knCount = (database.prepare('SELECT count(*) as count FROM knowledge_items').get() as { count: number }).count;
    if (knCount > 0) {
      throw new Error('cannot downgrade state schema to v9: knowledge tables contain active records (export or discard required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS knowledge_index_jobs;
      DROP TABLE IF EXISTS knowledge_embeddings;
      DROP TABLE IF EXISTS knowledge_fts;
      DROP TABLE IF EXISTS knowledge_links;
      DROP TABLE IF EXISTS knowledge_tags;
      DROP TABLE IF EXISTS knowledge_items;
      DROP INDEX IF EXISTS knowledge_items_owner_mem_active;
      DROP INDEX IF EXISTS knowledge_items_project_mem_active;
      DROP INDEX IF EXISTS knowledge_items_workspace_mem_active;
      DROP INDEX IF EXISTS knowledge_items_scope_lookup;
      DROP INDEX IF EXISTS knowledge_items_project_lookup;
      DROP INDEX IF EXISTS knowledge_items_workspace_lookup;
      DROP INDEX IF EXISTS knowledge_items_timeline;
      DROP INDEX IF EXISTS knowledge_items_expiry;
      DROP INDEX IF EXISTS knowledge_tags_lookup;
      DROP INDEX IF EXISTS knowledge_links_source_idx;
      DROP INDEX IF EXISTS knowledge_links_target_idx;
      UPDATE schema_meta SET version = 9;
    `);
  });
}

export function downgradeStateSchemaToV8(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version === 11 || version === 10) {
    downgradeStateSchemaToV9(database, allowDataLoss);
    version = 9;
  }
  if (version !== 9) throw new Error(`state schema must be version 9 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const credCount = (database.prepare('SELECT count(*) as count FROM model_provider_credentials').get() as { count: number }).count;
    const profCount = (database.prepare('SELECT count(*) as count FROM agent_model_profiles').get() as { count: number }).count;
    if (credCount > 0 || profCount > 0) {
      throw new Error('cannot downgrade state schema to v8: model tables contain active records (export or discard required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS model_verification_results;
      DROP TABLE IF EXISTS agent_model_profile_revisions;
      DROP TABLE IF EXISTS agent_model_profiles;
      DROP TABLE IF EXISTS model_provider_credential_versions;
      DROP TABLE IF EXISTS model_provider_credentials;
      DROP INDEX IF EXISTS agent_revisions_profile_idx;
      DROP INDEX IF EXISTS agent_profiles_principal_idx;
      DROP INDEX IF EXISTS model_creds_principal_idx;
      UPDATE schema_meta SET version = 8;
    `);
  });
}

export function downgradeStateSchemaToV7(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version === 11 || version === 10) {
    downgradeStateSchemaToV9(database, allowDataLoss);
    version = 9;
  }
  if (version === 9) {
    downgradeStateSchemaToV8(database, allowDataLoss);
    version = 8;
  }
  if (version !== 8) throw new Error(`state schema must be version 8 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const cacheCount = (database.prepare('SELECT count(*) as count FROM toolkit_cache_entries').get() as { count: number }).count;
    const wsCount = (database.prepare('SELECT count(*) as count FROM workspace_toolkits').get() as { count: number }).count;
    if (cacheCount > 0 || wsCount > 0) {
      throw new Error('cannot downgrade state schema to v7: toolkit tables contain active records (export or discard required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS workspace_toolkits;
      DROP TABLE IF EXISTS toolkit_cache_entries;
      DROP INDEX IF EXISTS ws_toolkits_owner_ws;
      DROP INDEX IF EXISTS toolkit_cache_owner_lookup;
      UPDATE schema_meta SET version = 7;
    `);
  });
}
export function downgradeStateSchemaToV6(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version === 11 || version === 10) {
    downgradeStateSchemaToV9(database, allowDataLoss);
    version = 9;
  }
  if (version === 9) {
    downgradeStateSchemaToV8(database, allowDataLoss);
    version = 8;
  }
  if (version === 8) {
    downgradeStateSchemaToV7(database, allowDataLoss);
    version = 7;
  }
  if (version !== 7) throw new Error(`state schema must be version 7 before downgrade, got ${version}`);
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS agent_tombstones;
      DROP TABLE IF EXISTS agent_cleanup_retries;
      DROP TABLE IF EXISTS agent_log_chunks;
      DROP TABLE IF EXISTS agent_log_watermarks;
      DROP TABLE IF EXISTS agent_usage;
      DROP TABLE IF EXISTS agent_effects;
      DROP TABLE IF EXISTS agent_messages;
      DROP TABLE IF EXISTS agent_workspace_admission;
      DROP TABLE IF EXISTS agents;
      DROP TABLE IF EXISTS runtime_epochs;
      UPDATE schema_meta SET version = 6;
    `);
  });
}

export function downgradeStateSchemaToV5(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version === 11 || version === 10) {
    downgradeStateSchemaToV9(database, allowDataLoss);
    version = 9;
  }
  if (version === 9) {
    downgradeStateSchemaToV8(database, allowDataLoss);
    version = 8;
  }
  if (version === 8) {
    downgradeStateSchemaToV7(database, allowDataLoss);
    version = 7;
  }
  if (version === 7) {
    downgradeStateSchemaToV6(database, allowDataLoss);
    version = 6;
  }
  if (version !== 6) throw new Error(`state schema must be version 6 before downgrade, got ${version}`);
  database.exec('PRAGMA foreign_keys = OFF;');
  try {
    transaction(database, () => {
      database.exec(`
        CREATE TABLE workspaces_v5 (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          repository_url TEXT NOT NULL,
          repository_ref TEXT,
          container_name TEXT,
          workspace_path TEXT NOT NULL,
          environment_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('CREATING', 'ACTIVE', 'REAPING', 'CLOSED', 'FAILED', 'EXPIRED_RECOVERABLE', 'NETWORK_QUARANTINED')),
          network_mode TEXT NOT NULL CHECK(network_mode IN ('none', 'bridge')),
          created_at INTEGER NOT NULL,
          last_activity_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          hard_expires_at INTEGER,
          git_author_name TEXT,
          git_author_email TEXT,
          mutation_locked_until INTEGER,
          mutation_lock_count INTEGER NOT NULL DEFAULT 0,
          generation INTEGER NOT NULL DEFAULT 1,
          error TEXT,
          UNIQUE(owner_id, idempotency_key),
          UNIQUE(owner_id, id)
        );

        INSERT INTO workspaces_v5
          (id, owner_id, idempotency_key, repository_url, repository_ref, container_name, workspace_path, environment_id, status, network_mode, created_at, last_activity_at, expires_at, hard_expires_at, git_author_name, git_author_email, mutation_locked_until, mutation_lock_count, generation, error)
        SELECT
          id, owner_id, idempotency_key, repository_url, repository_ref, container_name, workspace_path, environment_id, status,
          CASE
            WHEN network_profile = 'dependency-access' THEN 'bridge'
            ELSE 'none'
          END,
          created_at, last_activity_at, expires_at, hard_expires_at, git_author_name, git_author_email, mutation_locked_until, mutation_lock_count, generation, error
        FROM workspaces;

        DROP TABLE workspaces;
        ALTER TABLE workspaces_v5 RENAME TO workspaces;

        CREATE UNIQUE INDEX IF NOT EXISTS one_active_workspace_per_owner
          ON workspaces(owner_id)
          WHERE status IN ('CREATING','ACTIVE','REAPING','NETWORK_QUARANTINED');
        CREATE UNIQUE INDEX IF NOT EXISTS workspaces_owner_id_id
          ON workspaces(owner_id, id);

        UPDATE schema_meta SET version = 5;
      `);
    });
  } finally {
    database.exec('PRAGMA foreign_keys = ON;');
  }
}

export function downgradeStateSchemaToV4(database: DatabaseSync, allowDataLoss = false): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, allowDataLoss);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, allowDataLoss);
    version = 11;
  }
  if (version === 11 || version === 10) {
    downgradeStateSchemaToV9(database, allowDataLoss);
    version = 9;
  }
  if (version === 9) {
    downgradeStateSchemaToV8(database, allowDataLoss);
    version = 8;
  }
  if (version === 8) {
    downgradeStateSchemaToV7(database, allowDataLoss);
    version = 7;
  }
  if (version === 7) {
    downgradeStateSchemaToV6(database, allowDataLoss);
    version = 6;
  }
  if (version === 6) {
    downgradeStateSchemaToV5(database, allowDataLoss);
    version = 5;
  }
  if (version !== 5) throw new Error(`state schema must be version 5 before downgrade, got ${version}`);
  if (!allowDataLoss) {
    const memCount = (database.prepare('SELECT count(*) as count FROM memories').get() as { count: number }).count;
    const hookCount = (database.prepare('SELECT count(*) as count FROM hook_activations').get() as { count: number }).count;
    if (memCount > 0 || hookCount > 0) {
      throw new Error('cannot downgrade state schema to v4: feature tables contain active records (export or discard required)');
    }
  }
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS hook_activations;
      DROP TABLE IF EXISTS memory_tags;
      DROP TABLE IF EXISTS memories;
      DROP INDEX IF EXISTS memories_owner_active;
      DROP INDEX IF EXISTS memories_repo_active;
      DROP INDEX IF EXISTS memories_ws_active;
      DROP INDEX IF EXISTS memories_expiry;
      DROP INDEX IF EXISTS memories_principal_lookup;
      UPDATE schema_meta SET version = 4;
    `);
  });
}

export function downgradeStateSchemaToV3(database: DatabaseSync): void {
  let version = (database.prepare('SELECT version FROM schema_meta').get() as { version: number }).version;
  // The head schema moves on, so a downgrade from it steps through the newer helpers first.
  if (version === 21 || version === 20 || version === 19 || version === 18 || version === 17 || version === 16 || version === 15 || version === 14 || version === 13) {
    downgradeStateSchemaToV12(database, true);
    version = 12;
  }
  if (version === 12) {
    downgradeStateSchemaToV11(database, true);
    version = 11;
  }
  if (version === 11 || version === 10) {
    downgradeStateSchemaToV9(database, true);
    version = 9;
  }
  if (version === 9) {
    downgradeStateSchemaToV8(database, true);
    version = 8;
  }
  if (version === 8) {
    downgradeStateSchemaToV7(database, true);
    version = 7;
  }
  if (version === 7) {
    downgradeStateSchemaToV6(database);
    version = 6;
  }
  if (version === 6) {
    downgradeStateSchemaToV5(database);
    version = 5;
  }
  if (version === 5) {
    downgradeStateSchemaToV4(database, true);
    version = 4;
  }
  if (version !== 4) throw new Error(`state schema must be version 4 before downgrade, got ${version}`);
  transaction(database, () => {
    database.exec(`
      DROP TABLE IF EXISTS git_operation_idempotency;
      DROP TABLE IF EXISTS task_dependencies;
      DROP TABLE IF EXISTS durable_tasks;
      DROP TABLE IF EXISTS repo_caches;
      DROP INDEX IF EXISTS workspaces_owner_id_id;
      UPDATE schema_meta SET version = 3;
    `);
  });
}
export function applyPrincipalRelinks(
  database: DatabaseSync,
  mappings: PrincipalRelinkMapping[],
  onApplied?: (database: DatabaseSync, result: PrincipalRelinkResult) => void
): PrincipalRelinkResult[] {
  return transaction(database, () => mappings.map((mapping) => {
    const result = applyPrincipalRelinkInTransaction(database, mapping);
    if (result.status === 'applied') onApplied?.(database, result);
    return result;
  }));
}

function applyPrincipalRelinkInTransaction(
  database: DatabaseSync,
  mapping: PrincipalRelinkMapping
): PrincipalRelinkResult {
  const prior = database.prepare('SELECT * FROM principal_relinks WHERE old_issuer = ? AND old_subject = ?')
    .get(mapping.oldIssuer, mapping.oldSubject) as PrincipalRelinkRow | undefined;
  if (prior) {
    if (prior.new_issuer !== mapping.newIssuer || prior.new_subject !== mapping.newSubject) {
      throw new Error('principal relink source was already mapped to a different target');
    }
    if (!database.prepare('SELECT 1 FROM principals WHERE id = ?').get(prior.principal_id)) {
      throw new Error('principal relink ledger references a missing principal');
    }
    return { ...mapping, principalId: prior.principal_id, status: 'already-applied' };
  }

  const source = principalByExternalIdentity(database, { issuer: mapping.oldIssuer, subject: mapping.oldSubject });
  if (!source) throw new Error('principal relink source identity does not exist');
  if (principalByExternalIdentity(database, { issuer: mapping.newIssuer, subject: mapping.newSubject })) {
    throw new Error('principal relink target identity already exists');
  }

  const now = Date.now();
  database.prepare('UPDATE principals SET issuer = ?, subject = ?, updated_at = ? WHERE id = ?')
    .run(mapping.newIssuer, mapping.newSubject, now, source.id);
  database.prepare(`INSERT INTO principal_relinks
    (old_issuer, old_subject, new_issuer, new_subject, principal_id, applied_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    mapping.oldIssuer, mapping.oldSubject, mapping.newIssuer, mapping.newSubject, source.id, now
  );
  return { ...mapping, principalId: source.id, status: 'applied' };
}

export function principalByExternalIdentity(
  database: DatabaseSync,
  selector: Pick<ExternalPrincipalSelector, 'issuer' | 'subject'>
): PrincipalRecord | undefined {
  const row = database.prepare('SELECT * FROM principals WHERE issuer = ? AND subject = ?')
    .get(selector.issuer, selector.subject) as PrincipalRow | undefined;
  return row ? fromRow(row) : undefined;
}

export function principalByLegacyOwnerId(database: DatabaseSync, legacyOwnerId: string): PrincipalRecord | undefined {
  const row = database.prepare('SELECT * FROM principals WHERE legacy_owner_id = ?')
    .get(legacyOwnerId) as PrincipalRow | undefined;
  return row ? fromRow(row) : undefined;
}

export function resolveOwnerPrincipal(
  database: DatabaseSync,
  ownerId: string,
  activeLimit: number = DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER
): string {
  if (!ownerId || ownerId.length > 100) throw new Error('invalid owner identity');
  return transaction(database, () => {
    if (database.prepare('SELECT 1 FROM principals WHERE id = ?').get(ownerId)) return ownerId;
    const existing = principalByLegacyOwnerId(database, ownerId);
    if (existing) return existing.id;

    const principalId = `prn_${randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    database.prepare(`INSERT INTO principals
      (id, issuer, subject, email, name, legacy_owner_id, created_at, updated_at)
      VALUES (?, ?, ?, NULL, NULL, ?, ?, ?)`).run(
      principalId, ownerBearerIssuer, ownerId, ownerId, now, now
    );
    assertActiveWorkspaceMergeAllowed(database, principalId, ownerId, activeLimit);
    database.prepare('UPDATE workspaces SET owner_id = ? WHERE owner_id = ?').run(principalId, ownerId);
    return principalId;
  });
}

export function resolveExternalPrincipal(
  database: DatabaseSync,
  selector: ExternalPrincipalSelector,
  options: { legacyOwnerId?: string } = {},
  activeLimit: number = DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER
): string {
  const parsed = RunnerPrincipalSelectorSchema.parse(selector) as ExternalPrincipalSelector;
  const legacyOwnerId = options.legacyOwnerId;
  if (legacyOwnerId !== undefined && (!legacyOwnerId || legacyOwnerId.length > 100)) throw new Error('invalid legacy owner mapping');

  return transaction(database, () => resolveExternalPrincipalInTransaction(database, parsed, legacyOwnerId, activeLimit));
}

function resolveExternalPrincipalInTransaction(
  database: DatabaseSync,
  selector: ExternalPrincipalSelector,
  legacyOwnerId?: string,
  activeLimit: number = DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER
): string {
  const existing = principalByExternalIdentity(database, selector);
  if (legacyOwnerId !== undefined && existing?.legacyOwnerId && existing.legacyOwnerId !== legacyOwnerId) {
    throw new Error('external identity is already mapped to a different legacy owner');
  }
  const now = Date.now();
  if (existing) {
    database.prepare(`UPDATE principals
      SET email = COALESCE(?, email), name = COALESCE(?, name), updated_at = ?
      WHERE id = ?`).run(selector.email ?? null, selector.name ?? null, now, existing.id);
    if (legacyOwnerId && !existing.legacyOwnerId) {
      database.prepare('UPDATE principals SET legacy_owner_id = ?, updated_at = ? WHERE id = ?')
        .run(legacyOwnerId, now, existing.id);
      assertActiveWorkspaceMergeAllowed(database, existing.id, legacyOwnerId, activeLimit);
      database.prepare('UPDATE workspaces SET owner_id = ? WHERE owner_id = ?').run(existing.id, legacyOwnerId);
    }
    return existing.id;
  }

  if (legacyOwnerId) {
    const legacy = principalByLegacyOwnerId(database, legacyOwnerId);
    if (legacy) {
      if (legacy.issuer !== ownerBearerIssuer || legacy.subject !== legacyOwnerId) {
        throw new Error('legacy owner is already mapped to a different external identity');
      }
      database.prepare(`UPDATE principals
        SET issuer = ?, subject = ?, email = ?, name = ?, updated_at = ?
        WHERE id = ?`).run(
        selector.issuer, selector.subject, selector.email ?? null, selector.name ?? null, now, legacy.id
      );
      return legacy.id;
    }
  }

  const principalId = `prn_${randomBytes(24).toString('base64url')}`;
  database.prepare(`INSERT INTO principals
    (id, issuer, subject, email, name, legacy_owner_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    principalId, selector.issuer, selector.subject, selector.email ?? null, selector.name ?? null,
    legacyOwnerId ?? null, now, now
  );
  if (legacyOwnerId) {
    assertActiveWorkspaceMergeAllowed(database, principalId, legacyOwnerId, activeLimit);
    database.prepare('UPDATE workspaces SET owner_id = ? WHERE owner_id = ?').run(principalId, legacyOwnerId);
    try {
      database.prepare('UPDATE finalize_idempotency SET owner_id = ? WHERE owner_id = ?').run(principalId, legacyOwnerId);
      database.prepare(`
        INSERT OR IGNORE INTO git_operation_idempotency (
          owner_id, workspace_id, idempotency_key, operation, request_fingerprint,
          status, result_json, created_at, finished_at
        )
        SELECT f.owner_id, f.workspace_id, f.idempotency_key, 'finalize', '',
          'SUCCEEDED', f.result_json, f.created_at, f.created_at
        FROM finalize_idempotency f
        WHERE f.owner_id = ?
          AND EXISTS (SELECT 1 FROM workspaces w WHERE w.owner_id = f.owner_id AND w.id = f.workspace_id)
          AND EXISTS (SELECT 1 FROM principals p WHERE p.id = f.owner_id);
      `).run(principalId);
    } catch { /* ignore if tables do not exist yet */ }
  }
  return principalId;
}

export function applyLegacyPrincipalMapping(
  database: DatabaseSync,
  mapping: { legacyOwnerId: string; issuer: string; subject: string },
  activeLimit: number = DEFAULT_MAX_ACTIVE_WORKSPACES_PER_OWNER
): string {
  const selector = RunnerPrincipalSelectorSchema.parse({
    kind: 'external', issuer: mapping.issuer, subject: mapping.subject
  }) as ExternalPrincipalSelector;
  if (!mapping.legacyOwnerId || mapping.legacyOwnerId.length > 100) throw new Error('invalid legacy owner mapping');
  return transaction(database, () => {
    const principalId = resolveExternalPrincipalInTransaction(database, selector, mapping.legacyOwnerId, activeLimit);
    const unmapped = database.prepare(`SELECT 1
      FROM workspaces
      LEFT JOIN principals ON principals.id = workspaces.owner_id
      WHERE principals.id IS NULL
      LIMIT 1`).get();
    if (unmapped) throw new Error('unmapped legacy workspace owners remain');
    return principalId;
  });
}
