import type { DatabaseSync } from 'node:sqlite';

const TABLE_COLUMNS = `
      approval_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      workflow_id TEXT,
      action_id TEXT NOT NULL,
      step TEXT NOT NULL,
      step_key TEXT NOT NULL,
      descriptor_digest TEXT NOT NULL,
      descriptor_json TEXT NOT NULL,
      decision_json TEXT NOT NULL,
      policy_revision_json TEXT NOT NULL,
      advisor_decision_id TEXT,
      generation INTEGER NOT NULL CHECK(generation > 0),
      diff_json TEXT NOT NULL DEFAULT '{}',
      content_digest TEXT,
      state TEXT NOT NULL CHECK(state IN ('PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'CONSUMED')),
      expires_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by TEXT CHECK(decided_by IS NULL OR decided_by IN ('owner', 'system')),
      consumed_at INTEGER,
      created_at INTEGER NOT NULL`;

const SUBJECT_COLUMNS = `
      subject_kind TEXT NOT NULL DEFAULT 'workflow' CHECK(subject_kind IN ('workflow', 'agent')),
      agent_root_id TEXT,
      agent_id TEXT,
      agent_generation INTEGER,
      workspace_id TEXT,
      workspace_generation INTEGER,
      CHECK((subject_kind = 'workflow' AND workflow_id IS NOT NULL)
        OR (subject_kind = 'agent' AND workflow_id IS NULL AND agent_root_id IS NOT NULL AND agent_id IS NOT NULL
          AND agent_generation IS NOT NULL AND workspace_id IS NOT NULL))`;

/**
 * An approval's subject is either a workflow's held runner step or an interactive agent's held tool call.
 * Agent rows carry no workflow: they name the agent, its lineage root and the workspace generation the
 * action was held in. SQLite cannot relax NOT NULL in place, so the table is rebuilt once, keeping every
 * row and column; existing rows become workflow rows.
 */
function rebuildWithAgentSubject(database: DatabaseSync): void {
  const copied = ['approval_id', 'principal_id', 'workflow_id', 'action_id', 'step', 'step_key', 'descriptor_digest', 'descriptor_json',
    'decision_json', 'policy_revision_json', 'advisor_decision_id', 'generation', 'diff_json', 'content_digest', 'state', 'expires_at',
    'decided_at', 'decided_by', 'consumed_at', 'created_at'].join(', ');
  database.exec('SAVEPOINT agent_approval_subject');
  try {
    database.exec(`
      CREATE TABLE agent_action_approvals_next (${TABLE_COLUMNS},${SUBJECT_COLUMNS});
      INSERT INTO agent_action_approvals_next (${copied}) SELECT ${copied} FROM agent_action_approvals;
      DROP TABLE agent_action_approvals;
      ALTER TABLE agent_action_approvals_next RENAME TO agent_action_approvals;
      CREATE INDEX IF NOT EXISTS agent_action_approvals_principal ON agent_action_approvals(principal_id, state, expires_at);
      CREATE INDEX IF NOT EXISTS agent_action_approvals_workflow ON agent_action_approvals(workflow_id, step_key);
    `);
    database.exec('RELEASE agent_approval_subject');
  } catch (error) {
    database.exec('ROLLBACK TO agent_approval_subject');
    database.exec('RELEASE agent_approval_subject');
    throw error;
  }
}

/**
 * Owner approvals of coding workflow steps and of interactive agents' tool calls. One row per pause: the step's idempotency key and receipt,
 * the exact descriptor and its digest, the gate decision and pinned policy revisions, the workflow's
 * pause counter, and the SHA-256 of the change the owner was shown (`content_digest`), which the
 * resumed step must still match. Like receipts, rows carry no foreign key and are purged with their workflow's (or agent's) retention.
 */
export function initializeAgentApprovalSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_action_approvals (
${TABLE_COLUMNS},${SUBJECT_COLUMNS}
    );
    CREATE INDEX IF NOT EXISTS agent_action_approvals_principal ON agent_action_approvals(principal_id, state, expires_at);
    CREATE INDEX IF NOT EXISTS agent_action_approvals_workflow ON agent_action_approvals(workflow_id, step_key);
  `);
  const columns = (database.prepare('PRAGMA table_info(agent_action_approvals)').all() as { name: string }[]).map((column) => column.name);
  if (!columns.includes('content_digest')) database.exec('ALTER TABLE agent_action_approvals ADD COLUMN content_digest TEXT');
  if (!columns.includes('subject_kind')) rebuildWithAgentSubject(database);
  // The sweeper's deadline scan reads PENDING rows by deadline across every principal.
  database.exec('CREATE INDEX IF NOT EXISTS agent_action_approvals_deadline ON agent_action_approvals(state, expires_at)');
  database.exec('CREATE INDEX IF NOT EXISTS agent_action_approvals_agent ON agent_action_approvals(agent_root_id, state) WHERE agent_root_id IS NOT NULL');
}
