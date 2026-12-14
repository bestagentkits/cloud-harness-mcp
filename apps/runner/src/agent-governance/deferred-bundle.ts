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
import { bundleDiffPreviews } from './bundle-diff-preview.js';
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
      gate_fingerprint TEXT,
      gate_reason TEXT,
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
  /** The live gate's input fingerprint for this entry's own descriptor when the owner was asked; null before. */
  gateFingerprint: string | null;
  /** The live gate's reason code for this entry when the owner was asked; null before. */
  gateReason: string | null;
};

type EntryRow = {
  run_id: string; owner_id: string; seq: number; path: string; base_sha256: string | null; base_content: string | null; content: string;
  content_sha256: string; action_id: string; decision_json: string; gate_fingerprint: string | null; gate_reason: string | null;
};

function entryOf(row: EntryRow): DeferredEntry {
  return {
    runId: row.run_id, ownerId: row.owner_id, seq: row.seq, path: row.path, baseSha256: row.base_sha256, baseContent: row.base_content, content: row.content,
    contentSha256: row.content_sha256, actionId: row.action_id, decision: JSON.parse(row.decision_json) as GateDecision,
    gateFingerprint: row.gate_fingerprint, gateReason: row.gate_reason
  };
}

export function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * The digest an owner decides a bundle under: SHA-256 over the run and every entry's path, base hash,
 * content hash, and the gate's input fingerprint and reason code for that entry when the owner was asked,
 * ordered by path. The tools stage regular-file writes only and never set a mode, so there is no mode to
 * bind. Any added, removed or changed byte, a moved base, or a gate that decides an entry differently is a
 * different digest.
 */
export function bundleDigest(
  runId: string, entries: readonly Pick<DeferredEntry, 'path' | 'baseSha256' | 'contentSha256' | 'gateFingerprint' | 'gateReason'>[]
): string {
  const ordered = [...entries].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => [entry.path, entry.baseSha256, entry.contentSha256, entry.gateFingerprint, entry.gateReason]);
  return createHash('sha256').update(JSON.stringify({ version: 2, runId, entries: ordered })).digest('hex');
}

const GATE_SEVERITY: Record<GateDecision['decision'], number> = { ALLOW: 0, REQUIRE_APPROVAL: 1, DENY: 2 };

/** The strictest of a bundle's entry decisions (the first one on a tie), which the approval records as its gate. */
export function strictestDecision(decisions: readonly GateDecision[]): GateDecision | undefined {
  let strictest: GateDecision | undefined;
  for (const decision of decisions) {
    if (!strictest || GATE_SEVERITY[decision.decision] > GATE_SEVERITY[strictest.decision]) strictest = decision;
  }
  return strictest;
}

/** The descriptor each entry is gated under, at request time and again at apply. */
export function entryDescriptor(repository: string, path: string): AgentActionDescriptor {
  return { version: 1, actionClass: editActionClass([path]), repository, paths: [path] } as AgentActionDescriptor;
}

type BoundedEntry = { baseContent: string | null; content: string };

/** Whether a set of entries is inside the bundle bounds: entry count, and staged plus base bytes. */
export function withinBundleLimits(entries: Iterable<BoundedEntry>): boolean {
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    count += 1;
    bytes += Buffer.byteLength(entry.content) + (entry.baseContent === null ? 0 : Buffer.byteLength(entry.baseContent));
    if (count > BUNDLE_LIMITS.maxEntries || bytes > BUNDLE_LIMITS.maxTotalBytes) return false;
  }
  return true;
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

type PlannedWrite = { path: string; content: string; expectedSha256: string | undefined; createOnly?: true }
  | { path: string; patch: { oldText: string; newText: string }; expectedSha256: string | undefined };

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
      const entry = file as { path?: unknown; content?: unknown; expectedSha256?: unknown; createOnly?: unknown } | null;
      if (typeof entry?.path !== 'string' || typeof entry.content !== 'string') return null;
      writes.push({ path: entry.path, content: entry.content, expectedSha256: expected(entry.expectedSha256), ...(entry.createOnly === true ? { createOnly: true as const } : {}) });
    }
    return writes;
  }
  return null;
}

/**
 * True when the executor confirmed every created entry as written create-only. The worker echoes
 * `createOnly: true` on each such result entry; a worker older than the flag ignores it and omits the echo.
 */
function createOnlyConfirmed(pending: readonly DeferredEntry[], result: RunnerResponse): boolean {
  const files = (result.data as { files?: unknown } | undefined)?.files;
  const confirmed = new Set(Array.isArray(files)
    ? files.flatMap((file) => {
      const entry = file as { path?: unknown; createOnly?: unknown } | null;
      return entry?.createOnly === true && typeof entry.path === 'string' ? [entry.path] : [];
    })
    : []);
  return pending.every((entry) => entry.baseSha256 !== null || confirmed.has(entry.path));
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
   * file on disk), with the tool's own fences: `expectedSha256` must name that content, a `createOnly`
   * entry needs no content at all (neither a file on disk nor an earlier staged entry), and a patch needs
   * exactly one occurrence of its old text. The whole call stages or none of it does. The bounds are checked
   * before the checkout is read and again where the rows are written; each row is written only if the entry
   * it was computed from is still the staged one, so two concurrent calls on a path never lose an edit.
   */
  async stage(request: StageRequest): Promise<StageResult> {
    const writes = plannedWrites(request.operation, request.toolInput);
    if (!writes) return { kind: 'unavailable' };
    const runId = request.binding.workflowId;
    const staged = new Map(this.list(runId).map((entry) => [entry.path, entry]));
    // A lower bound of the result (a base not yet read and a patch's output count as empty), so a call that
    // cannot fit is refused before anything is read from the checkout.
    const preliminary = new Map<string, BoundedEntry>(
      [...staged.entries()].map(([path, entry]) => [path, { baseContent: entry.baseContent, content: entry.content }])
    );
    for (const write of writes) {
      const path = bundlePath(write.path);
      if (path === null) return { kind: 'unavailable' };
      preliminary.set(path, { baseContent: preliminary.get(path)?.baseContent ?? null, content: 'content' in write ? write.content : '' });
    }
    if (!withinBundleLimits(preliminary.values())) return { kind: 'unavailable' };
    const next = new Map<string, { baseSha256: string | null; baseContent: string | null; content: string }>();
    for (const write of writes) {
      const path = bundlePath(write.path)!;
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
      if ('createOnly' in write && current.sha256 !== null) {
        return { kind: 'conflict', message: `file ${path} already exists and createOnly refuses to replace it` };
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
    const now = this.now();
    const decision = JSON.stringify(request.decision);
    let entryCount = 0;
    let outcome: StageResult | undefined;
    this.database.exec('SAVEPOINT deferred_bundle_stage');
    try {
      // The rows as they are now: another call of the same run may have staged while the checkout was read.
      const current = new Map(this.list(runId).map((entry) => [entry.path, { baseContent: entry.baseContent, content: entry.content }]));
      for (const [path, entry] of next) current.set(path, entry);
      entryCount = current.size;
      if (!withinBundleLimits(current.values())) outcome = { kind: 'unavailable' };
      let seq = (this.database.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM agent_deferred_entries WHERE run_id = ?').get(runId) as { seq: number }).seq;
      for (const [path, entry] of outcome ? [] : next) {
        const prior = staged.get(path);
        let changes: number;
        if (prior) {
          changes = Number(this.database.prepare(`UPDATE agent_deferred_entries SET content = ?, content_sha256 = ?, action_id = ?, decision_json = ?,
            gate_fingerprint = NULL, gate_reason = NULL, updated_at = ? WHERE run_id = ? AND path = ? AND content_sha256 = ?`).run(
            entry.content, sha256Text(entry.content), request.actionId, decision, now, runId, path, prior.contentSha256
          ).changes);
        } else {
          seq += 1;
          changes = Number(this.database.prepare(`INSERT INTO agent_deferred_entries (run_id, owner_id, workspace_id, seq, path, base_sha256, base_content, content,
            content_sha256, action_id, decision_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(run_id, path) DO NOTHING`).run(
            runId, request.binding.principalId, request.binding.workspaceId ?? '', seq, path, entry.baseSha256, entry.baseContent, entry.content,
            sha256Text(entry.content), request.actionId, decision, now, now
          ).changes);
        }
        if (changes !== 1) {
          outcome = { kind: 'conflict', message: `another edit of ${path} was staged at the same time; read the file again and retry` };
          break;
        }
      }
      if (outcome) this.database.exec('ROLLBACK TO deferred_bundle_stage');
      this.database.exec('RELEASE deferred_bundle_stage');
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec('ROLLBACK TO deferred_bundle_stage');
        this.database.exec('RELEASE deferred_bundle_stage');
      }
      throw error;
    }
    if (outcome) return outcome;
    return {
      kind: 'staged',
      entries: [...next.entries()].map(([path, entry]) => ({ path, contentSha256: sha256Text(entry.content) })),
      entryCount
    };
  }

  /** Records the live gate's fingerprint and reason code of each entry, which the bundle digest then binds. */
  bindGates(runId: string, gates: ReadonlyMap<string, { fingerprint: string; reason: string }>): void {
    const update = this.database.prepare('UPDATE agent_deferred_entries SET gate_fingerprint = ?, gate_reason = ? WHERE run_id = ? AND path = ?');
    for (const [path, gate] of gates) update.run(gate.fingerprint, gate.reason, runId, path);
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

/**
 * The owner-only per-entry detail of a bundle: line counts and, as the only content, each entry's bounded,
 * redacted diff preview (`bundle-diff-preview.ts`).
 */
export function bundleDetail(entries: readonly DeferredEntry[]): NonNullable<ApprovalAgentActionDetail['bundle']> {
  const shown = entries.slice(0, BUNDLE_LIMITS.maxEntries);
  const previews = bundleDiffPreviews(shown);
  return {
    entryCount: entries.length,
    entries: shown.map((entry, index) => {
      const change = lineChanges(entry.baseSha256 === null ? '' : entry.baseContent, entry.content);
      return {
        path: entry.path, created: entry.baseSha256 === null, additions: change.additions, deletions: change.deletions,
        preview: previews[index]!
      };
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
export type BundleApplyResult = { ok: true } | { ok: false; code: 'APPROVAL_STALE' | 'APPROVAL_EXPIRED' | 'APPROVALS_DISABLED' | 'BUNDLE_APPLY_FAILED' };

/** What asking the owner for a bundle came to; anything but `waiting` and `lost` ends the run. */
export type BundleRequestOutcome = 'waiting' | 'lost' | 'disabled' | 'stale' | 'oversized';

/**
 * The batch write of an approved bundle threw: whether it changed the checkout is unknown. The approval is
 * spent; the next attempt observes the files again and writes only what is still missing.
 */
export class BundleWriteUnknownError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the review bundle write has an unknown outcome', options);
    this.name = 'BundleWriteUnknownError';
  }
}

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
  broker: Pick<CodingActionBroker, 'begin' | 'evaluate' | 'binding' | 'dispatched' | 'settle' | 'holdInteractiveRun'>;
  approvals: BundleApprovalPort;
  /** AGENT_APPROVAL_DEFER_ENABLED, read on every staging decision. */
  enabled: () => boolean;
  /** Owner-scoped runner operations: `files_read` to check drift and `files_write_batch` to apply. */
  execute(ownerId: string, operation: 'files_read' | 'files_write_batch', input: Record<string, unknown>): Promise<RunnerResponse>;
  /** The workspace's current generation: a bundle applies only to the workspace generation it was staged in. */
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

  /** Stages a held edit of an interactive run that does not ship; anything outside the allowlist is never staged. */
  async stage(request: StageRequest): Promise<StageResult> {
    if (!this.stagingEnabled || request.binding.kind !== 'interactive' || request.binding.coding !== null || !DEFERRABLE_OPERATIONS.has(request.operation)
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
   * Asks the owner for the run's staged entries as one bundle and holds the run as WAITING_FOR_HUMAN. The
   * live gate is run on each entry's own descriptor first; its fingerprint and reason code are stored with
   * the entry and bound into the digest, and the strictest decision is the approval's gate.
   * `disabled`: approvals are off. `stale`: an entry is now denied, or the run lost its binding.
   * `oversized`: the stored entries broke the bundle bounds (the run fails as BUNDLE_REQUEST_FAILED). Each of those discards the entries.
   */
  async request(run: BundleRun, signal?: AbortSignal): Promise<BundleRequestOutcome> {
    const entries = this.store.list(run.id);
    const refuse = (outcome: Exclude<BundleRequestOutcome, 'waiting' | 'lost'>): BundleRequestOutcome => {
      this.store.discard(run.id);
      return outcome;
    };
    if (!this.options.approvals.enabled()) return refuse('disabled');
    const first = entries[0];
    if (!first) return 'lost';
    if (!withinBundleLimits(entries)) return refuse('oversized');
    const binding = this.options.broker.binding(run.owner_id, run.id);
    if (!binding) return refuse('stale');
    const gates = new Map<string, { fingerprint: string; reason: string }>();
    const decisions: GateDecision[] = [];
    for (const entry of entries) {
      const decision = await this.options.broker.evaluate(binding, entryDescriptor(binding.repository, entry.path), signal);
      if (decision.decision === 'DENY') return refuse('stale');
      decisions.push(decision);
      gates.set(entry.path, { fingerprint: decision.inputFingerprint, reason: decision.reasonCode });
    }
    this.store.bindGates(run.id, gates);
    const bound = entries.map((entry) => ({ ...entry, gateFingerprint: gates.get(entry.path)!.fingerprint, gateReason: gates.get(entry.path)!.reason }));
    const record = this.options.approvals.request({
      principalId: run.owner_id, agentId: run.agent_id, agentGeneration: run.agent_generation, workspaceId: run.workspace_id,
      workspaceGeneration: run.workspace_generation, actionId: first.actionId, stepKey: bundleStepKey(run.id),
      descriptor: bundleDescriptor(run.repository, entries), gate: strictestDecision(decisions)!, diff: bundleDiff(entries), digest: bundleDigest(run.id, bound)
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
   * Applies an approved bundle: exactly the approved bytes, once. Approvals must still be on, the workspace
   * must be the generation the bundle was staged in, and the stored entries must still hash to the approved
   * digest. The live gate is re-run for every entry: an ALLOW permits it, and the approval lifts a hold only
   * when the gate's fingerprint and reason code are the ones bound into that digest; a DENY, or a hold for
   * another reason, is drift. The gate is decided again here rather than reusing the request-time decision
   * (or its advisor answer): every brokered step is admitted on a live decision, so a revocation or a policy
   * change since the owner was asked still wins.
   * Every file must still be the base it was staged on (or already hold the staged bytes, after a restart).
   * Only then is the approval spent and the entries written in one atomic batch fenced by each base hash;
   * a created entry is written create-only, so a file that appeared at its path since it was observed
   * refuses the batch rather than being replaced. Any drift spends nothing more, writes nothing and ends
   * as APPROVAL_STALE. A write that throws has an
   * unknown outcome and is reported as BundleWriteUnknownError; the caller decides whether to try again.
   */
  async apply(run: BundleRun, record: AgentApprovalRecord, signal?: AbortSignal): Promise<BundleApplyResult> {
    if (!this.options.approvals.enabled()) {
      this.store.discard(run.id);
      return { ok: false, code: 'APPROVALS_DISABLED' };
    }
    const generation = this.options.workspaceGeneration?.(run.workspace_id);
    if (generation !== undefined && (generation !== run.workspace_generation || generation !== record.workspaceGeneration)) {
      return this.stale(run, record, 'WORKSPACE_CHANGED');
    }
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
        descriptor: entryDescriptor(binding.repository, entry.path),
        approvedFor: (fingerprint) => (fingerprint === entry.gateFingerprint ? record.approvalId : null), signal
      });
      const decision = admission.decision;
      const permitted = decision?.decision === 'ALLOW'
        || (decision?.decision === 'REQUIRE_APPROVAL' && decision.inputFingerprint === entry.gateFingerprint && decision.reasonCode === entry.gateReason);
      if (admission.refusal !== null || !admission.allowed || !permitted) return this.stale(run, record, 'GATE_CHANGED');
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
    if (record.state === 'APPROVED' && !this.options.approvals.consume(record.approvalId)) {
      // The approval reached its deadline (or was withdrawn) before it could be spent.
      return this.stale(run, record, 'NOT_LIVE', 'APPROVAL_EXPIRED');
    }
    if (record.state !== 'APPROVED' && record.state !== 'CONSUMED') return this.stale(run, record, 'NOT_APPROVED');
    const startedAt = this.now();
    for (const admission of admissions) this.options.broker.dispatched(admission.record);
    if (pending.length > 0) {
      let result: RunnerResponse;
      try {
        result = await this.options.execute(run.owner_id, 'files_write_batch', {
          workspaceId: run.workspace_id, atomic: true, createParents: true,
          files: pending.map((entry) => ({ path: entry.path, content: entry.content, ...(entry.baseSha256 === null ? { createOnly: true } : { expectedSha256: entry.baseSha256 }) }))
        });
      } catch (error) {
        for (const admission of admissions) this.options.broker.settle(binding, admission.record, 'UNKNOWN', { errorCode: 'UNKNOWN' }, startedAt);
        throw new BundleWriteUnknownError({ cause: error });
      }
      if (!result.ok) {
        for (const admission of admissions) {
          this.options.broker.settle(binding, admission.record, 'REJECTED', { errorCode: result.error?.code ?? 'TOOL_ERROR' }, startedAt);
        }
        this.store.discard(run.id);
        return { ok: false, code: result.error?.code === 'CONFLICT' ? 'APPROVAL_STALE' : 'BUNDLE_APPLY_FAILED' };
      }
      if (!createOnlyConfirmed(pending, result)) {
        // The batch landed, but the executor did not confirm the create-only fence: a worker older than
        // createOnly ignores the flag and may have replaced a file that appeared at a created path. The
        // run fails closed before anything is committed, and the drift is audited.
        for (const admission of admissions) {
          this.options.broker.settle(binding, admission.record, 'APPLIED', { errorCode: 'CREATE_ONLY_UNVERIFIED' }, startedAt);
        }
        return this.stale(run, record, 'CREATE_ONLY_UNVERIFIED');
      }
    }
    for (const admission of admissions) this.options.broker.settle(binding, admission.record, 'APPLIED', {}, startedAt);
    this.store.discard(run.id);
    return { ok: true };
  }

  /**
   * Ends a bundle the driver gave up on after repeated failures: an approval not yet spent is revoked as
   * stale at once rather than left APPROVED until its deadline, and the staged entries are dropped.
   */
  abandon(run: Pick<BundleRun, 'id' | 'approval_id'>): void {
    const record = this.approvalOf(run);
    if (record && (record.state === 'APPROVED' || record.state === 'CONSUMED')) this.options.approvals.stale(record.approvalId, 'RETRIES_EXHAUSTED');
    this.store.discard(run.id);
  }

  private async read(run: BundleRun, input: Record<string, unknown>): Promise<RunnerResponse> {
    return await this.options.execute(run.owner_id, 'files_read', { ...input, workspaceId: run.workspace_id });
  }

  private stale(run: BundleRun, record: AgentApprovalRecord, reason: string, code: 'APPROVAL_STALE' | 'APPROVAL_EXPIRED' = 'APPROVAL_STALE'): BundleApplyResult {
    this.options.approvals.stale(record.approvalId, reason);
    this.store.discard(run.id);
    return { ok: false, code };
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
