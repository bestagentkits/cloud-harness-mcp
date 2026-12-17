import type { DatabaseSync } from 'node:sqlite';
import {
  AdmissionDecisionSchema,
  AdmissionRoutePreviewSchema,
  HarnessError,
  ManagedCliRuntimeIdSchema,
  ModelCredentialIdSchema,
  type AccountConnection,
  type AccountConnectionId,
  type AccountPool,
  type AccountPoolId,
  type AccountReasonCode,
  type AccountRuntimeKind,
  type AdmissionCandidateEvaluation,
  type AdmissionDecision,
  type AdmissionReason,
  type AdmissionRoutePreview,
  type AdmissionStep,
  type ModelProfileBinding,
  type QuotaObservation,
  type RuntimeAccountFlags
} from '@cloud-harness/contracts';
import type { RuntimeAccountConnectionStore, RuntimeAccountUsableConnection } from './runtime-account-connection-store.js';
import type { RuntimeAccountPoolStore } from './runtime-account-pool-store.js';

/**
 * Account admission (ADR 0016 section 4). It runs after `AgentRuntimeRegistry.admit` has admitted the
 * engine, so the `runtime` step is never evaluated here, and before anything is reserved. Evaluation
 * has no side effects; `commit` is called inside the spawn reservation transaction, the one atomic
 * point that also takes the run's lease, and re-checks the evaluated grant revision and pool
 * generation there. The admitted connection, grant revision, pool generation, quota observation and
 * the run's admitted project are pinned on the run in `agent_account_admissions`.
 *
 * The table is a side table, not a column on agents or run records: a release that predates it never
 * reads it, so a rollback leaves agents and run records exactly as that release understands them.
 */
export function initializeAccountAdmissionSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_account_admissions (
      agent_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      owner_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      connection_owner_id TEXT NOT NULL,
      project_id TEXT,
      grant_revision INTEGER NOT NULL,
      pool_id TEXT,
      pool_generation INTEGER,
      quota_observed_at INTEGER,
      quota_unknown INTEGER NOT NULL,
      admitted_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, generation)
    );
    CREATE INDEX IF NOT EXISTS agent_account_admissions_connection_idx
      ON agent_account_admissions(connection_id, owner_id, project_id);
  `);
}

/** What a spawn asks to run on: one connection, or an opt-in pool. */
export type AccountAdmissionTarget =
  | { kind: 'connection'; connectionId: string }
  | { kind: 'pool'; poolId: string };

export interface AccountAdmissionRequest {
  principalId: string;
  runtimeKind: AccountRuntimeKind;
  target: AccountAdmissionTarget;
  /** The run's admitted project, derived server-side from the workspace binding; null when none. */
  projectId: string | null;
  /**
   * The stored credential the run's model profile binds, or null when the profile binds none (a
   * static profile). An API-key or organization connection is admitted only when it is that same
   * credential, because the Model Gateway pays with the profile's credential: attributing a run to a
   * connection that did not pay would be false.
   */
  profileCredentialId: string | null;
  /** The model the profile runs, checked against a pool's model constraint. */
  profileModel: string | null;
}

/** The internal spend and compute decision for one candidate (#540/#727); null admits. */
export type AccountBudgetCheck = (input: { principalId: string; connection: AccountConnection }) => { code: string } | null;

export interface RuntimeAccountAdmissionOptions {
  database: DatabaseSync;
  connections: Pick<RuntimeAccountConnectionStore, 'find' | 'getUsable'>;
  pools?: Pick<RuntimeAccountPoolStore, 'find'> | undefined;
  flags: RuntimeAccountFlags;
  /**
   * The quota observation admission decides on for a connection and the run's model, read at the
   * current time; absent means none is known, so every admission is labelled quota-unknown.
   */
  quota?: ((connectionId: AccountConnectionId, model: string | null) => QuotaObservation | undefined) | undefined;
  /**
   * Upstream health of a candidate (ADR 0016 section 5): an open provider circuit or a connection in
   * cooldown. Read-only; consulted for new admissions only, never to stop a run already admitted.
   */
  health?: ((connection: AccountConnection, principalId: string) => AccountReasonCode | undefined) | undefined;
  /** Consumed, never computed here: absent means no budget decision refuses, and the spawn's own lease reservation still bounds spend. */
  budget?: AccountBudgetCheck | undefined;
  /** A per-connection concurrent-run cap, when one is known; absent or undefined means none is enforced. */
  capacity?: ((connection: AccountConnection) => number | undefined) | undefined;
  now?: (() => number) | undefined;
  /**
   * False builds a reader that only re-checks and ends runs admitted while admission was on (the
   * flag-off rollback path); it never creates the table. Default true.
   */
  createSchema?: boolean | undefined;
}

/** An admitted spawn: the schema-valid decision plus what the reservation needs to commit it. */
export interface AccountAdmission {
  decision: Extract<AdmissionDecision, { outcome: 'admitted' }>;
  connection: AccountConnection;
  ownerPrincipalId: string;
  principalId: string;
  projectId: string | null;
  runtimeKind: AccountRuntimeKind;
}

export interface AccountAdmittedRun {
  ownerId: string;
  workspaceId: string;
  agentId: string;
}

interface CandidateResult {
  evaluation: AdmissionCandidateEvaluation;
  usable?: RuntimeAccountUsableConnection;
  quotaObservedAt: number | null;
}

interface Evaluation {
  binding: ModelProfileBinding | null;
  pool: AccountPool | null;
  candidates: CandidateResult[];
  chosen: CandidateResult | undefined;
  refusal: { step: AdmissionStep; reason: AdmissionReason } | undefined;
}

const account = (code: AccountReasonCode): AdmissionReason => ({ owner: 'account', code });

/**
 * A refused decision as the error the spawn returns. The reason code leads the message, because the
 * MCP result envelope carries only the error code and message, and is also kept in `details.reason`.
 */
export function admissionRefusal(step: AdmissionStep, reason: AdmissionReason): HarnessError {
  const details = { reason: reason.code };
  const refuse = (code: ConstructorParameters<typeof HarnessError>[0], text: string, status: number, retryable = false) =>
    new HarnessError(code, `${reason.code}: ${text}`, status, retryable, details);
  if (reason.owner === 'budget') return refuse('LIMIT_EXCEEDED', 'runtime account admission was refused by the budget', 429);
  switch (reason.code) {
    case 'AUTH_REQUIRED':
      return refuse('AUTHORIZATION_REQUIRED', 'runtime account connection needs to be signed in again', 401);
    case 'REVOKED':
      return refuse('FORBIDDEN', 'runtime account connection or grant is revoked or disabled', 403);
    case 'QUOTA_EXHAUSTED':
      return refuse('LIMIT_EXCEEDED', 'runtime account quota is exhausted until its reset', 429);
    case 'PROVIDER_UNAVAILABLE':
      return step === 'provider-eligibility'
        ? refuse('FEATURE_DISABLED', 'the runtime account auth mode is not enabled for this runtime on this instance', 403)
        : refuse('UNAVAILABLE', 'the runtime account provider is unavailable', 503, true);
    case 'GRANTEE_NOT_YET_SUPPORTED':
      return refuse('NOT_SUPPORTED', 'a granted runtime account cannot run agents yet; use an account you own', 400);
    case 'RATE_LIMITED':
      return refuse('UNAVAILABLE', 'the runtime account is rate limited or has no free capacity; retry later', 503, true);
    default:
      return refuse('INVALID_INPUT', 'runtime account connection cannot serve this run with the selected runtime and model profile', 400);
  }
}

export class RuntimeAccountAdmission {
  private readonly database: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly options: RuntimeAccountAdmissionOptions) {
    this.database = options.database;
    this.now = options.now ?? Date.now;
    // A reader for runs admitted earlier never creates the table: with admission off, nothing is written.
    if (options.createSchema !== false) initializeAccountAdmissionSchema(this.database);
  }

  /** The connection one agent generation was admitted on; undefined when it was not admitted on an account. */
  admittedConnectionId(principalId: string, agentId: string, generation: number): string | undefined {
    if (!this.hasTable()) return undefined;
    const row = this.database.prepare('SELECT connection_id FROM agent_account_admissions WHERE owner_id = ? AND agent_id = ? AND generation = ?')
      .get(principalId, agentId, generation) as { connection_id: string } | undefined;
    return row?.connection_id;
  }

  /**
   * The connection and its administering owner an agent was admitted on, whatever generation it now
   * runs: an agent keeps its admission across restarts, as revocation and the launch re-check assume.
   * Undefined when it was not admitted on an account.
   */
  admittedAccount(principalId: string, agentId: string): { connectionId: string; connectionOwnerId: string } | undefined {
    if (!this.hasTable()) return undefined;
    const row = this.database.prepare(`SELECT connection_id, connection_owner_id FROM agent_account_admissions
      WHERE owner_id = ? AND agent_id = ? ORDER BY generation DESC LIMIT 1`).get(principalId, agentId) as { connection_id: string; connection_owner_id: string } | undefined;
    return row ? { connectionId: row.connection_id, connectionOwnerId: row.connection_owner_id } : undefined;
  }

  /** The admitted connections of a page of agents in one query, keyed `agentId:generation`. */
  admittedConnectionIds(principalId: string, agentIds: readonly string[]): Map<string, string> {
    const found = new Map<string, string>();
    if (agentIds.length === 0 || !this.hasTable()) return found;
    const rows = this.database.prepare(`SELECT agent_id, generation, connection_id FROM agent_account_admissions
      WHERE owner_id = ? AND agent_id IN (${agentIds.map(() => '?').join(',')})`)
      .all(principalId, ...agentIds) as Array<{ agent_id: string; generation: number; connection_id: string }>;
    for (const row of rows) found.set(`${row.agent_id}:${row.generation}`, row.connection_id);
    return found;
  }

  private hasTable(): boolean {
    return Boolean(this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_account_admissions'").get());
  }

  /**
   * Admits a spawn or throws. A connection the caller neither owns nor holds a grant on for the run's
   * project reads as NOT_FOUND, exactly like a missing one, so admission never reveals it exists. A
   * refusal names its step's reason in `details.reason`. Side-effect-free: nothing is reserved.
   */
  admit(request: AccountAdmissionRequest): AccountAdmission {
    const evaluation = this.evaluate(request);
    const decidedAt = this.now();
    if (!evaluation.chosen?.usable || evaluation.refusal) {
      const refusal = evaluation.refusal ?? { step: 'preference' as const, reason: account('REVOKED') };
      // Validated so a refusal can never carry a reason its step does not own.
      AdmissionDecisionSchema.parse({
        outcome: 'refused', runtimeKind: request.runtimeKind, binding: evaluation.binding, step: refusal.step,
        reason: refusal.reason, candidates: evaluation.candidates.map((candidate) => candidate.evaluation), decidedAt
      });
      throw admissionRefusal(refusal.step, refusal.reason);
    }
    const { usable } = evaluation.chosen;
    const decision = AdmissionDecisionSchema.parse({
      outcome: 'admitted',
      runtimeKind: request.runtimeKind,
      binding: evaluation.binding,
      attribution: {
        connectionId: usable.connection.connectionId,
        grantRevision: usable.connection.grantRevision,
        poolId: evaluation.pool?.poolId ?? null,
        poolGeneration: evaluation.pool?.generation ?? null,
        quotaObservedAt: evaluation.chosen.quotaObservedAt
      },
      quotaUnknown: evaluation.chosen.evaluation.quotaUnknown,
      candidates: evaluation.candidates.map((candidate) => candidate.evaluation),
      decidedAt
    }) as Extract<AdmissionDecision, { outcome: 'admitted' }>;
    return {
      decision, connection: usable.connection, ownerPrincipalId: usable.ownerPrincipalId,
      principalId: request.principalId, projectId: request.projectId, runtimeKind: request.runtimeKind
    };
  }

  /**
   * The read-only route preview: the same evaluation with per-candidate reasons, no upstream call,
   * no credential, no grant and no reservation. It never promises the later admission.
   */
  preview(request: AccountAdmissionRequest): AdmissionRoutePreview {
    const evaluation = this.evaluate(request);
    const admitted = evaluation.chosen?.usable !== undefined && evaluation.refusal === undefined;
    return AdmissionRoutePreviewSchema.parse({
      runtimeKind: request.runtimeKind,
      binding: evaluation.binding,
      candidates: evaluation.candidates.map((candidate) => candidate.evaluation),
      wouldAdmit: admitted ? evaluation.chosen!.usable!.connection.connectionId : null,
      step: admitted ? null : evaluation.refusal?.step ?? 'preference',
      reason: admitted ? null : evaluation.refusal?.reason ?? account('REVOKED'),
      previewedAt: this.now()
    });
  }

  /**
   * Commits an admission inside the spawn reservation transaction. The caller's entitlement is
   * re-evaluated there: ownership or this project's grant, the same administering owner, an active
   * status, and the credential the evaluation matched. A grant revision moved by an unrelated change
   * (another member's grant) does not refuse a caller who is still entitled; the current revision is
   * pinned. A lost entitlement refuses with the account reason; a change admission cannot decide
   * without a fresh evaluation (a re-pointed credential or a changed pool) is a retryable CONFLICT.
   * A known per-connection capacity is counted against the runs already admitted on it. Any refusal
   * rolls the caller's transaction back, so no lease, row or attribution is left behind.
   */
  commit(admission: AccountAdmission, run: AccountAdmittedRun): void {
    if (!this.database.isTransaction) throw new Error('account admission commits only inside the spawn reservation transaction');
    const { attribution } = admission.decision;
    let current: RuntimeAccountUsableConnection;
    try {
      current = this.usable(admission.principalId, attribution.connectionId, admission.projectId);
    } catch (error) {
      if (error instanceof HarnessError && error.code === 'NOT_FOUND') throw admissionRefusal('principal-grant', account('REVOKED'));
      throw error;
    }
    if (current.ownerPrincipalId !== admission.ownerPrincipalId) throw admissionRefusal('principal-grant', account('REVOKED'));
    const health = healthReason(current.connection);
    if (health) throw admissionRefusal('health-quota', health);
    if (current.connection.grantRevision !== attribution.grantRevision
      && (current.connection.credentialRef !== admission.connection.credentialRef
        || !current.connection.runtimeKinds.includes(admission.runtimeKind))) {
      throw undecided();
    }
    if (attribution.poolId !== null) {
      const pool = this.options.pools?.find(admission.principalId, attribution.poolId);
      if (!pool) throw admissionRefusal('principal-grant', account('REVOKED'));
      if (pool.generation !== attribution.poolGeneration) throw undecided();
    }
    const limit = this.options.capacity?.(current.connection);
    if (limit !== undefined && this.activeCount(attribution.connectionId) >= limit) {
      // The proposed registry has no capacity code; a full connection is a short-lived rate limit.
      throw admissionRefusal('health-quota', account('RATE_LIMITED'));
    }
    this.database.prepare(`INSERT INTO agent_account_admissions (agent_id, generation, owner_id, workspace_id, connection_id,
      connection_owner_id, project_id, grant_revision, pool_id, pool_generation, quota_observed_at, quota_unknown, admitted_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      run.agentId, run.ownerId, run.workspaceId, attribution.connectionId, admission.ownerPrincipalId, admission.projectId,
      current.connection.grantRevision, attribution.poolId, attribution.poolGeneration, attribution.quotaObservedAt,
      admission.decision.quotaUnknown ? 1 : 0, this.now()
    );
  }

  /**
   * Re-checks an admitted run at launch: the caller still owns or holds a grant on the connection for
   * the pinned project, and it is still active. A grant-revision bump alone does not stop a run that
   * is still entitled; a revoked grant, connection or sign-out does.
   */
  assertStillUsable(principalId: string, agentId: string): void {
    if (!this.hasTable()) return;
    const row = this.database.prepare(`SELECT connection_id, project_id FROM agent_account_admissions
      WHERE owner_id = ? AND agent_id = ? AND generation = 1`).get(principalId, agentId) as { connection_id: string; project_id: string | null } | undefined;
    if (!row) return;
    let current: RuntimeAccountUsableConnection;
    try {
      current = this.usable(principalId, row.connection_id, row.project_id);
    } catch (error) {
      if (error instanceof HarnessError && error.code === 'NOT_FOUND') throw admissionRefusal('principal-grant', account('REVOKED'));
      throw error;
    }
    const health = healthReason(current.connection);
    if (health) throw admissionRefusal('health-quota', health);
  }

  /**
   * The unfinished runs admitted on a connection. With `projectId`, only that principal's runs pinned
   * to that project: a revoked grant ends exactly the runs it admitted. Without, every run of that
   * principal on the connection.
   */
  activeRuns(principalId: string, connectionId: string, scope?: { projectId: string }): AccountAdmittedRun[] {
    if (!this.hasTable()) return [];
    const rows = (scope === undefined
      ? this.database.prepare(`SELECT x.owner_id, x.workspace_id, x.agent_id FROM agent_account_admissions x
          JOIN agents a ON a.id = x.agent_id AND a.owner_id = x.owner_id AND a.workspace_id = x.workspace_id
          WHERE x.owner_id = ? AND x.connection_id = ? AND a.status IN ('SPAWNING','RUNNING','CANCELLING')
          ORDER BY a.created_at ASC, a.id ASC`).all(principalId, connectionId)
      : this.database.prepare(`SELECT x.owner_id, x.workspace_id, x.agent_id FROM agent_account_admissions x
          JOIN agents a ON a.id = x.agent_id AND a.owner_id = x.owner_id AND a.workspace_id = x.workspace_id
          WHERE x.owner_id = ? AND x.connection_id = ? AND x.project_id = ? AND a.status IN ('SPAWNING','RUNNING','CANCELLING')
          ORDER BY a.created_at ASC, a.id ASC`).all(principalId, connectionId, scope.projectId)) as Array<{ owner_id: string; workspace_id: string; agent_id: string }>;
    return rows.map((row) => ({ ownerId: row.owner_id, workspaceId: row.workspace_id, agentId: row.agent_id }));
  }

  private activeCount(connectionId: string): number {
    const row = this.database.prepare(`SELECT count(*) AS count FROM agent_account_admissions x
      JOIN agents a ON a.id = x.agent_id AND a.owner_id = x.owner_id AND a.workspace_id = x.workspace_id
      WHERE x.connection_id = ? AND a.status IN ('SPAWNING','RUNNING','CANCELLING')`).get(connectionId) as { count: number };
    return Number(row.count);
  }

  private usable(principalId: string, connectionId: string, projectId: string | null): RuntimeAccountUsableConnection {
    if (this.options.flags.accountGrants) return this.options.connections.getUsable(principalId, connectionId, { projectId });
    // Grants off: only the caller's own connection, and a grant is never honoured.
    const owned = this.options.connections.find(principalId, connectionId);
    if (!owned) throw new HarnessError('NOT_FOUND', 'runtime account connection was not found', 404, false);
    return { connection: owned, ownerPrincipalId: principalId };
  }

  private evaluate(request: AccountAdmissionRequest): Evaluation {
    if (request.target.kind === 'connection') {
      // Principal and grant: anything the caller may not use reads as NOT_FOUND before any decision.
      const usable = this.usable(request.principalId, request.target.connectionId, request.projectId);
      const result = this.candidate(request, usable, null);
      const credential = request.profileCredentialId === null ? undefined : ModelCredentialIdSchema.safeParse(request.profileCredentialId);
      const binding: ModelProfileBinding | null = credential?.success ? { kind: 'credential', credentialId: credential.data } : null;
      return this.conclude(binding, null, [result]);
    }
    if (!this.options.flags.accountPools || !this.options.pools) {
      throw new HarnessError('FEATURE_DISABLED', 'runtime account pools are not enabled on this instance', 403, false);
    }
    const pool = this.options.pools.find(request.principalId, request.target.poolId);
    if (!pool) throw new HarnessError('NOT_FOUND', 'runtime account pool was not found', 404, false);
    const binding: ModelProfileBinding = { kind: 'pool', poolId: pool.poolId as AccountPoolId };
    // A strict pin is the only candidate: a pin that fails denies and is never replaced.
    const order = pool.strictPin !== null ? [pool.strictPin] : [...new Set([...pool.preference, ...pool.allowlist])];
    const candidates = order.map((connectionId) => {
      let usable: RuntimeAccountUsableConnection;
      try {
        usable = this.usable(request.principalId, connectionId, request.projectId);
      } catch (error) {
        if (!(error instanceof HarnessError) || error.code !== 'NOT_FOUND') throw error;
        return refusedCandidate(connectionId as AccountConnectionId, 'principal-grant', account('REVOKED'));
      }
      return this.candidate(request, usable, pool);
    });
    return this.conclude(binding, pool, candidates);
  }

  private conclude(binding: ModelProfileBinding | null, pool: AccountPool | null, candidates: CandidateResult[]): Evaluation {
    const chosen = candidates.find((candidate) => candidate.evaluation.outcome === 'eligible');
    if (chosen) return { binding, pool, candidates, chosen, refusal: undefined };
    // Nothing eligible: the most preferred candidate's refusal (the pin's, when pinned) is the decision's.
    const first = candidates[0];
    const refusal = first?.evaluation.reason
      ? { step: first.evaluation.step, reason: first.evaluation.reason }
      : { step: 'preference' as const, reason: account('REVOKED') };
    return { binding, pool, candidates, chosen: undefined, refusal };
  }

  /** Steps 3 to 7 for one candidate the caller may use; the runtime step already passed. */
  private candidate(request: AccountAdmissionRequest, usable: RuntimeAccountUsableConnection, pool: AccountPool | null): CandidateResult {
    const { connection } = usable;
    const id = connection.connectionId;
    // Provider eligibility: a native login only on a managed CLI the owner enabled it for.
    if (nativeLoginRefused(connection, request.runtimeKind, this.options.flags)) {
      return refusedCandidate(id, 'provider-eligibility', account('PROVIDER_UNAVAILABLE'));
    }
    // Compatibility: the connection serves this runtime, an API-key connection is the credential the
    // run's profile pays with, and a pool's model constraint admits the profile's model.
    if (!connection.runtimeKinds.includes(request.runtimeKind)) return refusedCandidate(id, 'compatibility', account('REQUEST_INVALID'));
    // A grantee is entitled but cannot be admitted yet: the Model Gateway pays only with the run's own
    // profile credential, never a granted one, and a grantee's workspace binds only the grantee's own
    // projects, never the account owner's. Refused explicitly instead of as an invalid request.
    if (usable.ownerPrincipalId !== request.principalId) return refusedCandidate(id, 'compatibility', account('GRANTEE_NOT_YET_SUPPORTED'));
    if (connection.authMode !== 'native-subscription'
      && (connection.credentialRef === null || request.profileCredentialId !== connection.credentialRef)) {
      return refusedCandidate(id, 'compatibility', account('REQUEST_INVALID'));
    }
    if (pool && pool.constraints.models.length > 0 && (request.profileModel === null || !pool.constraints.models.includes(request.profileModel))) {
      return refusedCandidate(id, 'compatibility', account('MODEL_UNAVAILABLE'));
    }
    // Budget: consumed from #540/#727, never computed here.
    const budget = this.options.budget?.({ principalId: request.principalId, connection });
    if (budget) return refusedCandidate(id, 'budget', { owner: 'budget', code: budget.code });
    // Health and quota.
    const observation = this.options.quota?.(id, request.profileModel);
    const step = healthQuotaStep(connection, this.options.health?.(connection, request.principalId), observation, this.now());
    if (step.refusal) return refusedCandidate(id, 'health-quota', account(step.refusal));
    const fresh = step.fresh;
    // Missing or stale quota is labelled unknown: never refused, never preferred.
    return {
      usable,
      quotaObservedAt: fresh && observation ? observation.observedAt : null,
      evaluation: { connectionId: id, step: 'preference', outcome: 'eligible', reason: null, quotaUnknown: !fresh }
    };
  }
}

/** A change since evaluation that only a fresh evaluation can decide; the caller retries the spawn. */
function undecided(): HarnessError {
  return new HarnessError('CONFLICT', 'the runtime account changed while the agent was being admitted; retry the spawn', 409, true);
}

function healthReason(connection: AccountConnection): AdmissionReason | undefined {
  const refusal = healthQuotaStep(connection, undefined, undefined, 0).refusal;
  return refusal ? account(refusal) : undefined;
}

/** Provider eligibility for a native login: only on a managed CLI the owner enabled it for. */
export function nativeLoginRefused(
  connection: Pick<AccountConnection, 'authMode'>, runtimeKind: string, flags: Pick<RuntimeAccountFlags, 'nativeSubscriptionAuth'>
): boolean {
  if (connection.authMode !== 'native-subscription') return false;
  const runtime = ManagedCliRuntimeIdSchema.safeParse(runtimeKind);
  return !runtime.success || !flags.nativeSubscriptionAuth[runtime.data];
}

/**
 * The health and quota step (ADR 0016 section 4 step 6), shared with the runtime account listing so
 * the two can never disagree: the connection's status, then its upstream health, then the decisive
 * quota observation. `fresh` is false when no fresh observation is known (labelled quota-unknown).
 */
export function healthQuotaStep(
  connection: Pick<AccountConnection, 'status'>, upstream: AccountReasonCode | undefined, observation: QuotaObservation | undefined, now: number
): { refusal: AccountReasonCode | undefined; fresh: boolean } {
  if (connection.status === 'revoked' || connection.status === 'disabled') return { refusal: 'REVOKED', fresh: false };
  if (connection.status === 'auth_required') return { refusal: 'AUTH_REQUIRED', fresh: false };
  if (upstream) return { refusal: upstream, fresh: false };
  const fresh = observation !== undefined && observation.freshness === 'fresh' && (observation.resetAt === null || observation.resetAt > now);
  if (fresh && observation.remaining === 0) return { refusal: 'QUOTA_EXHAUSTED', fresh };
  return { refusal: undefined, fresh };
}

function refusedCandidate(connectionId: AccountConnectionId, step: AdmissionStep, reason: AdmissionReason): CandidateResult {
  return { quotaObservedAt: null, evaluation: { connectionId, step, outcome: 'refused', reason, quotaUnknown: false } };
}

