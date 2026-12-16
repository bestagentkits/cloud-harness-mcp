import type { AgentRuntimeKind } from '@cloud-harness/contracts';
import type { AgentStartRecord, AgentStorageRequestRecord, AgentStorageResponseRecord } from './agent-protocol.js';
import type { DurableSessionBudget, DurableSessionStore } from './durable-session-store.js';

/** What the runner knows about one run when it opens the run's engine session. */
export type AgentRunDescriptor = {
  agentId: string;
  /** The first agent of the run's chain of continuations, or the agent itself. */
  lineageRootId: string;
  /** The runner epoch the run belongs to. */
  epoch: number;
  /** The run's position in its chain of continuations; 0 for a lineage root. */
  depth: number;
  /**
   * For a continuation: `continue` resumes the predecessor's unfinished work, `abort` cancels it
   * first because the predecessor was cancelled. Absent for a fresh agent.
   */
  resume?: 'continue' | 'abort' | undefined;
  /** The coding runtime's persisted history to replay before the prompt, when the agent persists one. */
  sessionLog?: { messages: unknown[]; headSha256: string } | undefined;
  /** The aggregate session byte budgets of the run's workspace, owner, and instance, for an engine that stores sessions itself. */
  sessionBudget?: DurableSessionBudget | undefined;
};

/** The engine side of one run: how its start record is shaped and where its session state lives. */
export interface AgentRuntimeSession {
  readonly kind: AgentRuntimeKind;
  /** Completes the engine-neutral start record for this engine. */
  startRecord(base: AgentStartRecord): AgentStartRecord;
  /**
   * Runs one session-storage request of the run. `limitExceeded` reports that the run's session
   * store is over its size cap or an aggregate session budget, so the run must end as LIMIT_EXCEEDED.
   */
  handleStorage(request: AgentStorageRequestRecord): Promise<{ response: AgentStorageResponseRecord; limitExceeded: boolean }>;
  /** Ends the run's hold on its session state; see AgentRuntimeSealResult. */
  seal(): Promise<AgentRuntimeSealResult>;
}

/**
 * How a run left its session state: `resumable` when a continuation would resume unfinished work,
 * `overCap` when the store stays over its size cap after closing, so no continuation could commit
 * to it. A passed aggregate budget is not reported here: it frees up once other stores go.
 */
export interface AgentRuntimeSealResult {
  readonly resumable: boolean;
  readonly overCap: boolean;
}

/**
 * The version of the adapter port. A breaking change to `AgentRuntimeAdapter` adds a new version
 * instead of changing this one, and the registry refuses an adapter built against another version.
 */
export const AGENT_RUNTIME_ADAPTER_VERSION = 1 as const;

/**
 * What an engine supports, so the agent manager decides by capability rather than by engine name.
 * `sessionHost` names where a run's session state lives: `runner-log` is the runner's persisted
 * message log, replayed through the start record; `runtime-store` is a store the engine reaches
 * through storage requests on the agent channel, which records a lineage for every agent and is
 * sealed when the run ends.
 */
export interface AgentRuntimeCapabilities {
  /** Whether this instance lets a new agent start on the engine. */
  readonly enabled: boolean;
  /** Whether a new agent may continue a finished agent of this engine. */
  readonly continuable: boolean;
  readonly sessionHost: 'runner-log' | 'runtime-store';
  /** Whether a continuation resumes, or explicitly aborts, its predecessor's unfinished work. */
  readonly resumesUnfinishedWork: boolean;
}

export interface AgentRuntimeAdapter {
  readonly contractVersion: typeof AGENT_RUNTIME_ADAPTER_VERSION;
  readonly kind: AgentRuntimeKind;
  readonly capabilities: AgentRuntimeCapabilities;
  /** Prepares one run before any lease or container exists. */
  open(run: AgentRunDescriptor): Promise<AgentRuntimeSession>;
  /** For a run that ended with no open session, for example after a runner restart: whether a continuation would resume work. */
  inspect(lineageRootId: string): Promise<AgentRuntimeSealResult>;
  /** Whether this release refuses to continue a lineage, as last measured. */
  sealedLineage(lineageRootId: string): boolean;
  /** As `sealedLineage`, measured now; consulted when a continuation is admitted. */
  isLineageSealed(lineageRootId: string): Promise<boolean>;
}

/** Instance switches the Pi engines read when they are registered. */
export interface PiRuntimeOptions {
  /** Whether the coding runtime persists its message log, which is what lets it be continued. */
  readonly sessionPersistenceEnabled: boolean;
  /** Whether the durable engine is on; off, no new durable agent starts. */
  readonly durableRuntimeEnabled: boolean;
}

/** The default engine: its session is the runner's message log, replayed through the start record. */
export function piCodingAdapter(options: Pick<PiRuntimeOptions, 'sessionPersistenceEnabled'>): AgentRuntimeAdapter {
  return {
    contractVersion: AGENT_RUNTIME_ADAPTER_VERSION,
    kind: 'pi-coding',
    // Always on: it is the production default every instance can start.
    capabilities: Object.freeze({
      enabled: true,
      continuable: options.sessionPersistenceEnabled,
      sessionHost: 'runner-log',
      resumesUnfinishedWork: false
    }),
    async open(run) {
      const sessionLog = run.sessionLog;
      return {
        kind: 'pi-coding',
        // Appended last and only for a persisting agent, so every other start record is unchanged.
        startRecord: (base) => sessionLog ? { ...base, session: { messages: sessionLog.messages, headSha256: sessionLog.headSha256 } } : base,
        async handleStorage(request) {
          // The coding runtime has no runner-side store; its channel never routes storage requests here.
          return {
            response: { type: 'storage_response', id: request.id, ok: false, error: { code: 'unavailable', message: 'this agent runtime has no session store', retryable: false } },
            limitExceeded: false
          };
        },
        seal: async () => ({ resumable: false, overCap: false })
      };
    },
    inspect: async () => ({ resumable: false, overCap: false }),
    sealedLineage: () => false,
    isLineageSealed: async () => false
  };
}

/**
 * The opt-in durable engine: its session store lives in the runner, one database per lineage, and
 * the run holds the lineage's single-owner claim from launch until cleanup. A continuation claims
 * at a greater (epoch, depth), so a stale predecessor is fenced and the loser of two racing
 * continuations cannot claim.
 */
export function piDurableAdapter(store: DurableSessionStore, options: Pick<PiRuntimeOptions, 'durableRuntimeEnabled'>): AgentRuntimeAdapter {
  return {
    contractVersion: AGENT_RUNTIME_ADAPTER_VERSION,
    kind: 'pi-durable',
    // A lineage the previous durable engine wrote is sealed, so continuation is refused per lineage.
    capabilities: Object.freeze({
      enabled: options.durableRuntimeEnabled,
      continuable: true,
      sessionHost: 'runtime-store',
      resumesUnfinishedWork: true
    }),
    async open(run) {
      const claim = await store.claim(run.lineageRootId, run.agentId, run.epoch, run.depth);
      const resume = run.resume;
      return {
        kind: 'pi-durable',
        startRecord: (base) => ({ ...base, runtime: 'pi-durable', ...(resume ? { durableResume: resume } : {}) }),
        async handleStorage(request) {
          const response = await store.handle(claim, request, run.sessionBudget);
          return { response, limitExceeded: store.limitExceeded(claim) };
        },
        async seal() {
          const { pendingTasks, overCap } = await store.seal(claim);
          return { resumable: pendingTasks, overCap };
        }
      };
    },
    async inspect(lineageRootId) {
      const { pendingTasks, overCap } = await store.inspectPending(lineageRootId);
      return { resumable: pendingTasks, overCap };
    },
    sealedLineage: (lineageRootId) => store.sealedLineage(lineageRootId),
    isLineageSealed: (lineageRootId) => store.isSealed(lineageRootId)
  };
}
