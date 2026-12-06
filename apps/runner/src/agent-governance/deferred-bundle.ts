import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AGENT_POLICY_LIMITS,
  type AgentActionDescriptor,
  type AgentApprovalDiff,
  type AgentProxyOperation,
  type ApprovalAgentActionDetail,
  type GateDecision,
  type RunnerResponse
} from '@cloud-harness/contracts';
import { observeEntry } from '../agent-effect-reconciler.js';
import type { CodingActionBroker, CodingBinding } from './action-broker.js';
import { editActionClass } from './action-broker.js';
import type { AgentApprovalRecord } from './approval-store.js';
import { lineCount } from './edit-diff-summary.js';

/**
 * Review bundles: the edits a preset agent's policy holds for approval, staged in runner state instead of
 * the checkout, so the agent can finish the rest of its task and the owner decides them once, together,
 * when the agent is done. Staged bytes live only in this table, which sits in the runner's state database:
 * nothing the executor or an agent container mounts can read it, and a later build or test step in the
 * checkout never runs an unapproved manifest or workflow change. The agent is told its edit was deferred
 * and does not see it on disk; later reads return the checkout as it is.
 *
 * Only an explicit allowlist of file edits is deferrable, and only after the live gate returned
 * REQUIRE_APPROVAL: a DENY, a command, a Git or GitHub operation, a delete or a move is never staged.
 * Entries are keyed by the runner-held interactive run id, never by a caller argument.
 */

/** The tool calls that may be staged; anything else follows the ordinary refusal path. */
export const DEFERRABLE_OPERATIONS: ReadonlySet<AgentProxyOperation> = new Set(['files_write', 'files_write_batch', 'files_apply_patch']);

export const BUNDLE_LIMITS = {
  /** Distinct paths in one bundle; the gate's per-action path bound, so one descriptor names them all. */
  maxEntries: AGENT_POLICY_LIMITS.maxPathsPerAction,
  /** Staged content plus the remembered base content of every entry. */
  maxTotalBytes: 8 * 1_048_576
} as const;

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const NOT_FOUND = /^ENOENT\b/u;
const READ_ALL_BYTES = 1_048_576;

export function initializeDeferredBundleSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_deferred_entries (
      run_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      path TEXT NOT NULL,
      base_sha256 TEXT,
      base_content TEXT,
      content TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      action_id TEXT NOT NULL,
      decision_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(run_id, path)
    );
    CREATE INDEX IF NOT EXISTS agent_deferred_entries_workspace ON agent_deferred_entries(owner_id, workspace_id);
  `);
}

export type DeferredEntry = {
  runId: string;
  ownerId: string;
  seq: number;
  path: string;
  /** SHA-256 of the file when the path was first staged; null when it did not exist. */
  baseSha256: string | null;
  /** The file's text when first staged, kept for the line counts; null when absent, binary or too large. */
  baseContent: string | null;
  content: string;
  contentSha256: string;
  actionId: string;
  decision: GateDecision;
};

type EntryRow = {
  run_id: string; owner_id: string; seq: number; path: string; base_sha256: string | null; base_content: string | null; content: string;
  content_sha256: string; action_id: string; decision_json: string;
};

function entryOf(row: EntryRow): DeferredEntry {
  return {
    runId: row.run_id, ownerId: row.owner_id, seq: row.seq, path: row.path, baseSha256: row.base_sha256, baseContent: row.base_content, content: row.content,
    contentSha256: row.content_sha256, actionId: row.action_id, decision: JSON.parse(row.decision_json) as GateDecision
  };
}

export function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The digest an owner decides a bundle under: SHA-256 over the run and every entry's path, base hash and
 * content hash, ordered by path. The tools stage regular-file writes only and never set a mode, so there is
 * no mode to bind. Any added, removed or changed byte, or a moved base, is a different digest.
 */
export function bundleDigest(runId: string, entries: readonly Pick<DeferredEntry, 'path' | 'baseSha256' | 'contentSha256'>[]): string {
  const ordered = [...entries].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => [entry.path, entry.baseSha256, entry.contentSha256]);
  return createHash('sha256').update(JSON.stringify({ version: 1, runId, entries: ordered })).digest('hex');
}

/** Lines added and removed between two texts, counted as multisets of lines; never content. */
export function lineChanges(before: string | null, after: string): { additions: number; deletions: number | null } {
  if (before === null) return { additions: lineCount(after), deletions: null };
  const remaining = new Map<string, number>();
  for (const line of before.split('\n')) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let additions = 0;
  for (const line of after.split('\n')) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) remaining.set(line, count - 1);
    else additions += 1;
  }
  let deletions = 0;
  for (const count of remaining.values()) deletions += count;
  // An empty text splits into one empty line; it adds or removes nothing.
  if (before.length === 0) deletions = 0;
  if (after.length === 0) additions = 0;
  return { additions, deletions };
}

/** The bundle-relative form of a path, or null for one that leaves the checkout or names its root. */
export function bundlePath(path: string): string | null {
  if (path.length === 0 || path.includes('\0') || path.startsWith('/')) return null;
  const normalized = posix.normalize(path).replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

/** Reads a workspace path through a fenced executor path; never writes. */
export type BundleReader = (input: { path: string; readAll?: boolean; limit?: number }) => Promise<RunnerResponse>;

type FileState = { kind: 'file'; sha256: string; text: string | null } | { kind: 'absent' } | { kind: 'unknown' };

async function readState(read: BundleReader, path: string): Promise<FileState> {
  let result: RunnerResponse;
  try {
    result = await read({ path, readAll: true });
  } catch {
    return { kind: 'unknown' };
  }
  if (!result.ok) {
    return NOT_FOUND.test(result.error?.message ?? result.message) ? { kind: 'absent' } : { kind: 'unknown' };
  }
  const data = typeof result.data === 'object' && result.data !== null ? result.data as Record<string, unknown> : {};
  if (typeof data.sha256 !== 'string' || !SHA256_HEX.test(data.sha256)) return { kind: 'unknown' };
  const text = data.eof === true && data.binary !== true && typeof data.content === 'string' && Buffer.byteLength(data.content) <= READ_ALL_BYTES
    ? data.content : null;
  return { kind: 'file', sha256: data.sha256, text };
}

export type StageRequest = {
  binding: CodingBinding;
  operation: AgentProxyOperation;
  toolInput: Record<string, unknown>;
  /** The REJECTED receipt of the held call. */
  actionId: string;
  decision: GateDecision;
  read: BundleReader;
};

export type StageResult =
  | { kind: 'staged'; entries: { path: string; contentSha256: string }[]; entryCount: number }
  /** The call conflicts with the file as the agent would see it after its earlier staged edits. */
  | { kind: 'conflict'; message: string }
  /** The call cannot be staged (bounds, unreadable base, unsupported input); the ordinary refusal applies. */
  | { kind: 'unavailable' };

type PlannedWrite = { path: string; content: string; expectedSha256: string | undefined } | { path: string; patch: { oldText: string; newText: string }; expectedSha256: string | undefined };

function plannedWrites(operation: AgentProxyOperation, input: Record<string, unknown>): PlannedWrite[] | null {
  const expected = (value: unknown) => (typeof value === 'string' ? value : undefined);
  if (operation === 'files_write') {
    if (typeof input.path !== 'string' || typeof input.content !== 'string') return null;
    return [{ path: input.path, content: input.content, expectedSha256: expected(input.expectedSha256) }];
  }
  if (operation === 'files_apply_patch') {
    if (typeof input.path !== 'string' || typeof input.oldText !== 'string' || typeof input.newText !== 'string') return null;
    return [{ path: input.path, patch: { oldText: input.oldText, newText: input.newText }, expectedSha256: expected(input.expectedSha256) }];
  }
  if (operation === 'files_write_batch') {
    if (!Array.isArray(input.files) || input.files.length === 0) return null;
    const writes: PlannedWrite[] = [];
    for (const file of input.files as unknown[]) {
      const entry = file as { path?: unknown; content?: unknown; expectedSha256?: unknown } | null;
      if (typeof entry?.path !== 'string' || typeof entry.content !== 'string') return null;
      writes.push({ path: entry.path, content: entry.content, expectedSha256: expected(entry.expectedSha256) });
    }
    return writes;
  }
  return null;
}

/** The table of staged entries; every query is scoped by the runner-held run id. */
export class DeferredBundleStore {
  constructor(private readonly database: DatabaseSync, private readonly now: () => number = Date.now) {
    initializeDeferredBundleSchema(database);
  }

  list(runId: string): DeferredEntry[] {
    return (this.database.prepare('SELECT * FROM agent_deferred_entries WHERE run_id = ? ORDER BY seq').all(runId) as EntryRow[]).map(entryOf);
  }

  has(runId: string): boolean {
    return this.database.prepare('SELECT 1 AS present FROM agent_deferred_entries WHERE run_id = ? LIMIT 1').get(runId) !== undefined;
  }

  discard(runId: string): number {
    return Number(this.database.prepare('DELETE FROM agent_deferred_entries WHERE run_id = ?').run(runId).changes);
  }

  /**
   * Stages one held edit call. Each path is applied on top of what the run already staged for it (or the
   * file on disk), with the tool's own fences: `expectedSha256` must name that content, and a patch needs
   * exactly one occurrence of its old text. The whole call stages or none of it does.
   */
  async stage(request: StageRequest): Promise<StageResult> {
    const writes = plannedWrites(request.operation, request.toolInput);
    if (!writes) return { kind: 'unavailable' };
    const runId = request.binding.workflowId;
    const staged = new Map(this.list(runId).map((entry) => [entry.path, entry]));
    const next = new Map<string, { baseSha256: string | null; baseContent: string | null; content: string }>();
    for (const write of writes) {
      const path = bundlePath(write.path);
      if (path === null) return { kind: 'unavailable' };
      const earlier = next.get(path) ?? staged.get(path);
      let base: { sha256: string | null; content: string | null };
      let current: { sha256: string | null; text: string | null };
      if (earlier) {
        base = { sha256: earlier.baseSha256, content: earlier.baseContent };
        current = { sha256: sha256Text(earlier.content), text: earlier.content };
      } else {
        const state = await readState(request.read, path);
        if (state.kind === 'unknown') return { kind: 'unavailable' };
        base = state.kind === 'file' ? { sha256: state.sha256, content: state.text } : { sha256: null, content: null };
        current = state.kind === 'file' ? { sha256: state.sha256, text: state.text } : { sha256: null, text: null };
      }
      if (write.expectedSha256 !== undefined && write.expectedSha256 !== current.sha256) {
        return { kind: 'conflict', message: current.sha256 === null ? 'target does not exist for expectedSha256' : 'file changed since it was read' };
      }
      let content: string;
      if ('content' in write) {
        content = write.content;
      } else {
        if (current.sha256 === null) return { kind: 'conflict', message: 'the file to patch does not exist' };
        if (current.text === null) return { kind: 'unavailable' };
        const first = current.text.indexOf(write.patch.oldText);
        if (first < 0) return { kind: 'conflict', message: 'oldText was not found' };
        if (current.text.indexOf(write.patch.oldText, first + Math.max(1, write.patch.oldText.length)) >= 0) {
          return { kind: 'conflict', message: 'oldText is not unique' };
        }
        content = current.text.slice(0, first) + write.patch.newText + current.text.slice(first + write.patch.oldText.length);
      }
      next.set(path, { baseSha256: base.sha256, baseContent: base.content, content });
    }
    const merged = new Map<string, { baseContent: string | null; content: string }>(
      [...staged.entries()].map(([path, entry]) => [path, { baseContent: entry.baseContent, content: entry.content }])
    );
    for (const [path, entry] of next) merged.set(path, entry);
    let bytes = 0;
    for (const entry of merged.values()) bytes += Buffer.byteLength(entry.content) + (entry.baseContent === null ? 0 : Buffer.byteLength(entry.baseContent));
    if (merged.size > BUNDLE_LIMITS.maxEntries || bytes > BUNDLE_LIMITS.maxTotalBytes) return { kind: 'unavailable' };
    const now = this.now();
    const decision = JSON.stringify(request.decision);
    this.database.exec('SAVEPOINT deferred_bundle_stage');
    try {
      let seq = (this.database.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM agent_deferred_entries WHERE run_id = ?').get(runId) as { seq: number }).seq;
      for (const [path, entry] of next) {
        if (staged.has(path)) {
          this.database.prepare(`UPDATE agent_deferred_entries SET content = ?, content_sha256 = ?, action_id = ?, decision_json = ?, updated_at = ?
            WHERE run_id = ? AND path = ?`).run(entry.content, sha256Text(entry.content), request.actionId, decision, now, runId, path);
        } else {
          seq += 1;
          this.database.prepare(`INSERT INTO agent_deferred_entries (run_id, owner_id, workspace_id, seq, path, base_sha256, base_content, content,
            content_sha256, action_id, decision_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            runId, request.binding.principalId, request.binding.workspaceId ?? '', seq, path, entry.baseSha256, entry.baseContent, entry.content,
            sha256Text(entry.content), request.actionId, decision, now, now
          );
        }
      }
      this.database.exec('RELEASE deferred_bundle_stage');
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec('ROLLBACK TO deferred_bundle_stage');
        this.database.exec('RELEASE deferred_bundle_stage');
      }
      throw error;
    }
    return {
      kind: 'staged',
      entries: [...next.entries()].map(([path, entry]) => ({ path, contentSha256: sha256Text(entry.content) })),
      entryCount: merged.size
    };
  }

  /**
   * Entries of runs that no longer run or wait (failed, cancelled, completed, deleted): they can never be
   * applied, so their bytes are dropped.
   */
  purgeEnded(): number {
    return Number(this.database.prepare(`DELETE FROM agent_deferred_entries WHERE run_id NOT IN
      (SELECT id FROM interactive_coding_runs WHERE state IN ('RUNNING', 'WAITING_FOR_HUMAN'))`).run().changes);
  }
}

/** Whether a workspace holds a bundle that is staged or waits on the owner, which keeps the workspace alive. */
export function hasOpenBundle(database: DatabaseSync, ownerId: string, workspaceId: string): boolean {
  const present = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'agent_deferred_entries'").get();
  if (!present) return false;
  return database.prepare(`SELECT 1 AS present FROM agent_deferred_entries e JOIN interactive_coding_runs r ON r.id = e.run_id
    WHERE e.owner_id = ? AND e.workspace_id = ? AND r.state IN ('RUNNING', 'WAITING_FOR_HUMAN') LIMIT 1`).get(ownerId, workspaceId) !== undefined;
}

/** The step key of a run's bundle approval; it never matches an agent call's `agent:` key, so no tool call can lift it. */
export function bundleStepKey(runId: string): string {
  return `bundle:${runId}`;
}

export function isBundleApproval(record: Pick<AgentApprovalRecord, 'stepKey'>): boolean {
  return record.stepKey.startsWith('bundle:');
}

export function bundleDiff(entries: readonly DeferredEntry[]): AgentApprovalDiff {
  let additions = 0;
  let deletions: number | null = 0;
  for (const entry of entries) {
    const change = lineChanges(entry.baseSha256 === null ? '' : entry.baseContent, entry.content);
    additions += change.additions;
    deletions = deletions === null || change.deletions === null ? null : deletions + change.deletions;
  }
  return { artifactId: null, files: entries.length, additions, deletions };
}

/** The owner-only per-entry detail of a bundle; paths are cut to the detail bounds and nothing carries content. */
export function bundleDetail(entries: readonly DeferredEntry[]): NonNullable<ApprovalAgentActionDetail['bundle']> {
  return {
    entryCount: entries.length,
    entries: entries.slice(0, BUNDLE_LIMITS.maxEntries).map((entry) => {
      const change = lineChanges(entry.baseSha256 === null ? '' : entry.baseContent, entry.content);
      return { path: entry.path, created: entry.baseSha256 === null, additions: change.additions, deletions: change.deletions };
    })
  };
}

/** The bundle as one descriptor: every staged path, a package install when any is a dependency manifest. */
export function bundleDescriptor(repository: string, entries: readonly DeferredEntry[]): AgentActionDescriptor {
  const paths = entries.map((entry) => entry.path);
  return { version: 1, actionClass: editActionClass(paths), repository, paths } as AgentActionDescriptor;
}

/** The run a bundle belongs to, as the driver reads it. */
export type BundleRun = {
  id: string; owner_id: string; workspace_id: string; workspace_generation: number; agent_id: string; agent_generation: number;
  repository: string; approval_id: string | null;
};

/** What applying an approved bundle came to. */
export type BundleApplyResult = { ok: true } | { ok: false; code: 'APPROVAL_STALE' | 'BUNDLE_APPLY_FAILED' };

/** The approval service as review bundles use it. */
export type BundleApprovalPort = {
  enabled(): boolean;
  get(approvalId: string): AgentApprovalRecord | undefined;
  /** Records the bundle's PENDING approval and holds the run in one savepoint; null when either did not happen. */
  request(input: BundleApprovalRequest, hold: (approvalId: string) => boolean): AgentApprovalRecord | null;
  /** APPROVED to CONSUMED before its deadline; true when this call spent it. */
  consume(approvalId: string): boolean;
  /** Ends an approved bundle whose content or gate drifted: APPROVED to EXPIRED, audited as stale. */
  stale(approvalId: string, reason: string): void;
  /** Ends a pending bundle whose run ended. */
  cancel(approvalId: string): void;
};

export type BundleApprovalRequest = {
  principalId: string;
  agentId: string;
  agentGeneration: number;
  workspaceId: string;
  workspaceGeneration: number;
  actionId: string;
  stepKey: string;
  descriptor: AgentActionDescriptor;
  gate: GateDecision;
  diff: AgentApprovalDiff;
  digest: string;
};

export type DeferredBundleServiceOptions = {
  database: DatabaseSync;
  broker: Pick<CodingActionBroker, 'begin' | 'binding' | 'dispatched' | 'settle' | 'holdInteractiveRun'>;
  approvals: BundleApprovalPort;
  /** AGENT_APPROVAL_DEFER_ENABLED, read on every staging decision. */
  enabled: () => boolean;
  /** Owner-scoped runner operations: `files_read` to check drift and `files_write_batch` to apply. */
  execute(ownerId: string, operation: 'files_read' | 'files_write_batch', input: Record<string, unknown>): Promise<RunnerResponse>;
  /** The workspace's current generation, to tell a stale expiry from a plain one. */
  workspaceGeneration?: ((workspaceId: string) => number | null) | undefined;
  now?: () => number;
};

/**
 * Stages, requests, applies and discards review bundles. The broker stages; the interactive driver asks for
 * the bundle when the agent finishes and applies or discards it once the owner decided.
 */
export class DeferredBundleService {
  readonly store: DeferredBundleStore;
  private readonly options: DeferredBundleServiceOptions;
  private readonly now: () => number;

  constructor(options: DeferredBundleServiceOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.store = new DeferredBundleStore(options.database, this.now);
  }

  /** Whether a held edit may be staged now: bundles and approvals are both on. */
  get stagingEnabled(): boolean {
    return this.options.enabled() && this.options.approvals.enabled();
  }

  /** Stages a held edit of an interactive run; anything outside the allowlist is never staged. */
  async stage(request: StageRequest): Promise<StageResult> {
    if (!this.stagingEnabled || request.binding.kind !== 'interactive' || !DEFERRABLE_OPERATIONS.has(request.operation)
      || request.decision.decision !== 'REQUIRE_APPROVAL') return { kind: 'unavailable' };
    return await this.store.stage(request);
  }

  hasEntries(runId: string): boolean {
    return this.store.has(runId);
  }

  /** The run's own bundle approval, if the run names one. */
  approvalOf(run: Pick<BundleRun, 'id' | 'approval_id'>): AgentApprovalRecord | undefined {
    if (run.approval_id === null) return undefined;
    const record = this.options.approvals.get(run.approval_id);
    return record && record.stepKey === bundleStepKey(run.id) ? record : undefined;
  }

  /**
   * Asks the owner for the run's staged entries as one bundle and holds the run as WAITING_FOR_HUMAN.
   * `disabled`: approvals are off, so the entries are discarded and the run cannot finish as asked.
   */
  request(run: BundleRun): 'waiting' | 'disabled' | 'lost' {
    const entries = this.store.list(run.id);
    if (!this.options.approvals.enabled()) {
      this.store.discard(run.id);
      return 'disabled';
    }
    const first = entries[0];
    if (!first) return 'lost';
    const record = this.options.approvals.request({
      principalId: run.owner_id, agentId: run.agent_id, agentGeneration: run.agent_generation, workspaceId: run.workspace_id,
      workspaceGeneration: run.workspace_generation, actionId: first.actionId, stepKey: bundleStepKey(run.id),
      descriptor: bundleDescriptor(run.repository, entries), gate: first.decision, diff: bundleDiff(entries), digest: bundleDigest(run.id, entries)
    }, (approvalId) => this.options.broker.holdInteractiveRun(run.owner_id, run.workspace_id, run.agent_id, run.agent_generation, approvalId));
    return record ? 'waiting' : 'lost';
  }

  /** The run code for a bundle that ended without being applied. */
  endedCode(record: AgentApprovalRecord): string {
    if (record.state === 'DENIED') return 'APPROVAL_DENIED';
    if (!this.options.approvals.enabled()) return 'APPROVALS_DISABLED';
    const generation = this.options.workspaceGeneration;
    if (generation && record.workspaceId !== null && generation(record.workspaceId) !== record.workspaceGeneration) return 'APPROVAL_STALE';
    return 'APPROVAL_EXPIRED';
  }

  discard(runId: string): void {
    this.store.discard(runId);
  }

  /** The owner's per-entry view of a bundle approval while its entries are kept (pending or approved, not yet applied). */
  detail(record: AgentApprovalRecord): ApprovalAgentActionDetail['bundle'] {
    if (!isBundleApproval(record)) return undefined;
    const entries = this.store.list(record.stepKey.slice('bundle:'.length)).filter((entry) => entry.ownerId === record.principalId);
    return entries.length === 0 ? undefined : bundleDetail(entries);
  }

  /**
   * Applies an approved bundle: exactly the approved bytes, once. The stored entries must still hash to the
   * approved digest, the live gate is re-run for every entry (a DENY, or a hold the approval does not lift,
   * is drift), and every file must still be the base it was staged on (or already hold the staged bytes,
   * after a restart). Only then is the approval spent and the entries written in one atomic batch fenced by
   * each base hash. Any drift spends nothing more, writes nothing and ends as APPROVAL_STALE.
   */
  async apply(run: BundleRun, record: AgentApprovalRecord, signal?: AbortSignal): Promise<BundleApplyResult> {
    const entries = this.store.list(run.id);
    if (entries.length === 0) return record.state === 'CONSUMED' ? { ok: true } : this.stale(run, record, 'ENTRIES_MISSING');
    const digest = bundleDigest(run.id, entries);
    if (entries.some((entry) => sha256Text(entry.content) !== entry.contentSha256) || digest !== record.descriptorDigest || digest !== record.contentDigest) {
      return this.stale(run, record, 'CONTENT_CHANGED');
    }
    const binding = this.options.broker.binding(run.owner_id, run.id);
    if (!binding) return this.stale(run, record, 'RUN_UNBOUND');
    const admissions = [];
    for (const entry of entries) {
      const admission = await this.options.broker.begin({
        binding, origin: 'runner', step: 'files_write', idempotencyKey: `bundle:${record.approvalId}:${entry.seq}`,
        descriptor: { version: 1, actionClass: editActionClass([entry.path]), repository: binding.repository, paths: [entry.path] },
        approvedFor: () => record.approvalId, signal
      });
      if (admission.refusal !== null || !admission.allowed) return this.stale(run, record, 'GATE_CHANGED');
      admissions.push(admission);
    }
    const pending: DeferredEntry[] = [];
    for (const entry of entries) {
      const observed = await observeEntry(async (_operation, input) => await this.read(run, input), entry.path);
      if (observed.kind === 'file' && observed.sha256 === entry.contentSha256) continue;
      const atBase = entry.baseSha256 === null ? observed.kind === 'absent' : observed.kind === 'file' && observed.sha256 === entry.baseSha256;
      if (!atBase) return this.stale(run, record, 'BASE_MOVED');
      pending.push(entry);
    }
    if (record.state === 'APPROVED' && !this.options.approvals.consume(record.approvalId)) return this.stale(run, record, 'NOT_LIVE');
    if (record.state !== 'APPROVED' && record.state !== 'CONSUMED') return this.stale(run, record, 'NOT_APPROVED');
    const startedAt = this.now();
    for (const admission of admissions) this.options.broker.dispatched(admission.record);
    if (pending.length > 0) {
      let result: RunnerResponse;
      try {
        result = await this.options.execute(run.owner_id, 'files_write_batch', {
          workspaceId: run.workspace_id, atomic: true, createParents: true,
          files: pending.map((entry) => ({ path: entry.path, content: entry.content, ...(entry.baseSha256 === null ? {} : { expectedSha256: entry.baseSha256 }) }))
        });
      } catch (error) {
        // The outcome is unknown; the next pass observes the files again and writes only what is missing.
        for (const admission of admissions) this.options.broker.settle(binding, admission.record, 'UNKNOWN', { errorCode: 'UNKNOWN' }, startedAt);
        throw error;
      }
      if (!result.ok) {
        for (const admission of admissions) {
          this.options.broker.settle(binding, admission.record, 'REJECTED', { errorCode: result.error?.code ?? 'TOOL_ERROR' }, startedAt);
        }
        this.store.discard(run.id);
        return { ok: false, code: result.error?.code === 'CONFLICT' ? 'APPROVAL_STALE' : 'BUNDLE_APPLY_FAILED' };
      }
    }
    for (const admission of admissions) this.options.broker.settle(binding, admission.record, 'APPLIED', {}, startedAt);
    this.store.discard(run.id);
    return { ok: true };
  }

  private async read(run: BundleRun, input: Record<string, unknown>): Promise<RunnerResponse> {
    return await this.options.execute(run.owner_id, 'files_read', { ...input, workspaceId: run.workspace_id });
  }

  private stale(run: BundleRun, record: AgentApprovalRecord, reason: string): BundleApplyResult {
    this.options.approvals.stale(record.approvalId, reason);
    this.store.discard(run.id);
    return { ok: false, code: 'APPROVAL_STALE' };
  }

  /**
   * Drops the entries of runs that ended and expires a still pending bundle whose run ended (the agent
   * failed, coding was turned off, the run was cancelled), so the owner is never asked to approve bytes
   * nothing will apply.
   */
  reconcile(): void {
    const orphaned = this.options.database.prepare(`SELECT a.approval_id FROM agent_action_approvals a
      WHERE a.state = 'PENDING' AND a.subject_kind = 'agent' AND a.step_key LIKE 'bundle:%'
      AND NOT EXISTS (SELECT 1 FROM interactive_coding_runs r WHERE r.approval_id = a.approval_id AND r.state = 'WAITING_FOR_HUMAN')
      LIMIT 50`).all() as { approval_id: string }[];
    for (const { approval_id } of orphaned) this.options.approvals.cancel(approval_id);
    this.store.purgeEnded();
  }

  /** Waiting runs whose bundle the owner decided, or that expired: the driver applies or ends them. */
  decidedRuns(limit: number): BundleRun[] {
    return this.options.database.prepare(`SELECT r.id, r.owner_id, r.workspace_id, r.workspace_generation, r.agent_id, r.agent_generation,
      r.repository, r.approval_id FROM interactive_coding_runs r JOIN agent_action_approvals a ON a.approval_id = r.approval_id
      WHERE r.state = 'WAITING_FOR_HUMAN' AND a.step_key = 'bundle:' || r.id AND a.state != 'PENDING'
      ORDER BY r.updated_at, r.id LIMIT ?`).all(limit) as BundleRun[];
  }
}
