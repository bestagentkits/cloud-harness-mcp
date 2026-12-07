import type { DatabaseSync } from 'node:sqlite';

/**
 * Coding action receipts, interactive coding runs (an `agent_spawn` bound to a capability preset) and
 * the coding columns of automation workflows. Receipts carry no foreign
 * key to workspaces, agents or workflows on purpose: they stay readable after the workspace closes and
 * after its agent rows are compacted. They are purged with their workflow's retention.
 */
const WORKFLOW_COLUMNS: readonly [string, string][] = [
  ['project_id', 'TEXT'],
  ['coding_phase', 'TEXT'],
  ['coding_started_at', 'INTEGER'],
  ['policy_revision_json', 'TEXT'],
  ['workspace_generation', 'INTEGER'],
  ['base_oid', 'TEXT'],
  ['branch', 'TEXT'],
  ['commit_sha', 'TEXT'],
  ['pr_number', 'INTEGER'],
  ['pr_url', 'TEXT'],
  ['agent_generation', 'INTEGER'],
  ['trace_id', 'TEXT'],
  /** Consecutive engine steps of the workflow that threw; the engine backs off and finally fails it. */
  ['step_failures', 'INTEGER NOT NULL DEFAULT 0'],
  /** Push attempts that ended before the staged transfer clone could be inspected; a few fail the push. */
  ['push_unverified_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  /** The approval the workflow waits for, or the last one it paused for. */
  ['approval_id', 'TEXT'],
  /** Counts the workflow's pauses; an approval is valid only for the pause it was requested in. */
  ['approval_generation', 'INTEGER NOT NULL DEFAULT 0'],
  /** When the current wait started; null while not waiting. */
  ['waiting_since', 'INTEGER'],
  /** Time spent waiting for decisions, which the policy's run-time budget does not count. */
  ['paused_ms', 'INTEGER NOT NULL DEFAULT 0']
];

export function initializeCodingActionSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_actions (
      action_id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workspace_id TEXT,
      agent_id TEXT,
      agent_generation INTEGER,
      idempotency_key TEXT NOT NULL,
      origin TEXT NOT NULL CHECK(origin IN ('agent', 'runner')),
      step TEXT NOT NULL,
      action_class TEXT NOT NULL,
      descriptor_json TEXT NOT NULL,
      descriptor_digest TEXT,
      decision TEXT NOT NULL CHECK(decision IN ('ALLOW', 'REQUIRE_APPROVAL', 'DENY')),
      reason_code TEXT NOT NULL,
      decision_json TEXT,
      project_id TEXT,
      global_revision_id TEXT,
      project_revision_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('INTENT', 'DISPATCHED', 'APPLIED', 'REJECTED', 'UNKNOWN', 'BLOCKED')),
      outcome_json TEXT NOT NULL DEFAULT '{}',
      trace_id TEXT,
      span_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(principal_id, workflow_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS coding_actions_workflow ON coding_actions(workflow_id, created_at, action_id);
    CREATE TABLE IF NOT EXISTS interactive_coding_runs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      workspace_generation INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      agent_generation INTEGER NOT NULL,
      project_id TEXT,
      repository TEXT NOT NULL,
      preset TEXT NOT NULL,
      rule_snapshot_json TEXT NOT NULL,
      resource_number INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK(state IN ('RUNNING', 'WAITING_FOR_HUMAN', 'COMPLETED', 'FAILED', 'CANCELLED')),
      coding_phase TEXT NOT NULL,
      coding_started_at INTEGER NOT NULL,
      policy_revision_json TEXT NOT NULL,
      usage_json TEXT,
      base_oid TEXT,
      branch TEXT,
      commit_sha TEXT,
      pr_number INTEGER,
      pr_url TEXT,
      merge_commit_sha TEXT,
      error_code TEXT,
      step_failures INTEGER NOT NULL DEFAULT 0,
      push_unverified_attempts INTEGER NOT NULL DEFAULT 0,
      approval_id TEXT,
      approval_generation INTEGER NOT NULL DEFAULT 0,
      waiting_since INTEGER,
      paused_ms INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      remediates_run_id TEXT,
      remediation_attempt INTEGER,
      UNIQUE(owner_id, agent_id, agent_generation)
    );
    CREATE INDEX IF NOT EXISTS interactive_coding_runs_workspace ON interactive_coding_runs(owner_id, workspace_id);
    CREATE INDEX IF NOT EXISTS interactive_coding_runs_state ON interactive_coding_runs(state, next_attempt_at);
    -- The runner's record of an agent/ branch a ship run created and opened a pull request from: the only
    -- branch a remediation run of that ship run may move, and the commit (head_sha) it must move from.
    -- attempts counts admitted remediation runs and is never reset; holder_run_id is the run that may
    -- move the branch now, if any; closed is set once the pull request merged.
    CREATE TABLE IF NOT EXISTS interactive_branch_leases (
      root_run_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      repository TEXT NOT NULL,
      project_id TEXT,
      branch TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      pr_url TEXT NOT NULL,
      ship_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      holder_run_id TEXT,
      closed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_id, repository, branch)
    );
  `);
  const runColumns = new Set((database.prepare('PRAGMA table_info(interactive_coding_runs)').all() as { name: string }[]).map((column) => column.name));
  for (const [name, type] of [['remediates_run_id', 'TEXT'], ['remediation_attempt', 'INTEGER']] as const) {
    if (!runColumns.has(name)) database.exec(`ALTER TABLE interactive_coding_runs ADD COLUMN ${name} ${type}`);
  }
  const table = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'automation_workflows'").get();
  if (!table) return;
  const present = new Set((database.prepare('PRAGMA table_info(automation_workflows)').all() as { name: string }[]).map((column) => column.name));
  for (const [name, type] of WORKFLOW_COLUMNS) {
    if (!present.has(name)) database.exec(`ALTER TABLE automation_workflows ADD COLUMN ${name} ${type}`);
  }
  // The broker resolves a workspace's coding workflow on every agent tool call.
  database.exec('CREATE INDEX IF NOT EXISTS automation_workflows_workspace ON automation_workflows(owner_id, workspace_id)');
}
