import { randomUUID } from 'node:crypto';
import type { AgentRuntimeKind } from '@cloud-harness/contracts';
import type {
  AgentInputRecord,
  AgentOutputRecord,
  AgentStartRecord,
  AgentStorageRequestRecord,
  AgentStorageResponseRecord
} from './agent-protocol.js';
import type { DurableSessionBudget, DurableSessionStore } from './durable-session-store.js';
import { proxyBrokeredActions, type RuntimeActionManifest } from './agent-governance/runtime-adapters.js';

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

/** Where an engine's native session for one lineage lives. Runner-internal: never projected to callers. */
export type AgentNativeSessionRef = {
  readonly host: AgentRuntimeCapabilities['sessionHost'];
  readonly lineageRootId: string;
  /** The engine's own id for the session, for an engine that names its sessions; the Pi engines key them by lineage. */
  readonly sessionId?: string | undefined;
};

/** Why an engine cannot start a run: turned off, an installed version outside the supported range, or not reachable. */
export type AgentRuntimeUnavailableCode = 'disabled' | 'unsupported-version' | 'unavailable';

/**
 * An engine's health as last checked: whether it can start a run on this instance now and, when a
 * lineage is named, where that lineage's native session lives. Probing never claims or changes state.
 */
export type AgentRuntimeProbe = {
  readonly kind: AgentRuntimeKind;
  readonly available: boolean;
  /** Why the engine is unavailable, as a code and as text; both absent when it is available. */
  readonly reasonCode?: AgentRuntimeUnavailableCode | undefined;
  readonly reason?: string | undefined;
  /** The engine version the probe found, for an engine installed separately from the runner. */
  readonly version?: string | undefined;
  readonly nativeSession?: AgentNativeSessionRef | undefined;
};

/** The runner's side of a run's agent channel, as an engine sees it. A failed send rejects. */
export interface AgentRuntimeTransport {
  send(record: AgentInputRecord): Promise<void>;
}

/**
 * An owner or runner command to a running agent, in engine-neutral terms. equestId is the id the
 * engine's command_receipt answers by; an engine that writes the runner protocol must carry it.
 */
export type AgentRuntimeCommand =
  | { readonly type: 'message'; readonly behavior: 'steer' | 'followUp'; readonly text: string; readonly requestId?: string | undefined }
  | { readonly type: 'cancel'; readonly reason?: string | undefined; readonly requestId?: string | undefined };

/** The engine side of one run: how it starts, how its output is read, how it is commanded, and where its session state lives. */
export interface AgentRuntimeSession {
  readonly kind: AgentRuntimeKind;
  /** Completes the engine-neutral start record for this engine. */
  startRecord(base: AgentStartRecord): AgentStartRecord;
  /** Starts the run by delivering its completed start record; rejects when delivery fails. */
  startRun(transport: AgentRuntimeTransport, start: AgentStartRecord): Promise<void>;
  /** Normalizes one record the engine emitted into the runner's agent event pipeline. */
  observe(output: AgentOutputRecord): AgentOutputRecord;
  /** Delivers a message or cancel to the running engine; rejects when delivery fails. */
  command(transport: AgentRuntimeTransport, command: AgentRuntimeCommand): Promise<void>;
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
export const AGENT_RUNTIME_ADAPTER_VERSION = 3 as const;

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
  /**
   * The Model Gateway wire APIs the engine can drive, for an engine that speaks only some of them;
   * absent means every API a model profile may name. A spawn whose profile names another is refused.
   */
  readonly modelApis?: readonly AgentModelApi[] | undefined;
  /** The compatibility manifest's adapter revision, for an engine that drives a separately installed CLI. */
  readonly adapterRevision?: number | undefined;
  /** The compatibility manifest's supported CLI versions (`min` inclusive, `maxExclusive` exclusive), for the same engines. */
  readonly supportedVersions?: { readonly min: string; readonly maxExclusive: string } | undefined;
}

/** The Model Gateway wire API a model profile names. */
export type AgentModelApi = AgentStartRecord['model']['api'];

/**
 * The one runtime port: the engine lifecycle the agent manager drives and the governance view the
 * policy gate relies on (ADR 0006's `RuntimeAdapter`, which `agent-governance/ports.ts` aliases to
 * this interface). Spawn admission probes the engine and then checks the spawn's operations against
 * `actions`, so every engine, whatever its name, is admitted and governed the same way.
 */
export interface AgentRuntimeAdapter {
  readonly contractVersion: typeof AGENT_RUNTIME_ADAPTER_VERSION;
  readonly kind: AgentRuntimeKind;
  readonly capabilities: AgentRuntimeCapabilities;
  /** The actions the engine brokers through the runner proxy and any it performs natively; `runtimeId` is the kind. */
  readonly actions: RuntimeActionManifest;
  /** Checks whether the engine can start a run now and, for a named lineage, where its native session lives. */
  probe(lineageRootId?: string): Promise<AgentRuntimeProbe>;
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

/** The engine a new agent starts on when it names none, and the engine of a stored record that names none. */
export const PI_DEFAULT_RUNTIME: AgentRuntimeKind = 'pi-coding';

/**
 * Where each shipped engine keeps its sessions. Storage that runs before the registry is wired
 * reads this; the registry's adapters declare the same values in their capabilities. The managed
 * CLI engines persist no session and record nothing in the runner's log.
 */
export const PI_SESSION_HOSTS: Readonly<Record<AgentRuntimeKind, AgentRuntimeCapabilities['sessionHost']>> = Object.freeze({
  'pi-coding': 'runner-log',
  'pi-durable': 'runtime-store',
  codex: 'runner-log',
  'claude-code': 'runner-log'
});

/** The kinds whose sessions live in a runner-side store, from a kind-to-session-host declaration. */
export function runtimeStoreKindsOf(hosts: Readonly<Record<AgentRuntimeKind, AgentRuntimeCapabilities['sessionHost']>>): AgentRuntimeKind[] {
  return (Object.keys(hosts) as AgentRuntimeKind[]).filter((kind) => hosts[kind] === 'runtime-store');
}

/**
 * The run lifecycle of every engine whose agent container speaks the runner protocol: one JSON-lines
 * record per start, message or cancel, and events read as emitted. A managed CLI engine translates
 * its CLI's native events into runner records inside the agent container, so it shares it too.
 */
export const runnerProtocolLifecycle: Pick<AgentRuntimeSession, 'startRun' | 'observe' | 'command'> = Object.freeze({
  startRun: (transport: AgentRuntimeTransport, start: AgentStartRecord) => transport.send(start),
  observe: (output: AgentOutputRecord) => output,
  command(transport: AgentRuntimeTransport, command: AgentRuntimeCommand) {
    return transport.send(command.type === 'message'
      ? { type: 'message', requestId: command.requestId ?? randomUUID(), behavior: command.behavior, text: command.text }
      : { type: 'cancel', requestId: command.requestId ?? randomUUID(), ...(command.reason === undefined ? {} : { reason: command.reason }) });
  }
});

/**
 * The Model Gateway wire APIs the Pi engines drive. They speak the OpenAI protocols only, so a
 * spawn on an Anthropic Messages profile is refused instead of handing Pi a route it cannot use.
 */
export const PI_MODEL_APIS: readonly AgentModelApi[] = Object.freeze(['openai-completions', 'openai-responses'] as const);

function piProbe(kind: AgentRuntimeKind, capabilities: AgentRuntimeCapabilities, lineageRootId: string | undefined): AgentRuntimeProbe {
  return {
    kind,
    available: capabilities.enabled,
    ...(capabilities.enabled ? {} : { reasonCode: 'disabled', reason: `the ${kind} agent runtime is off on this instance` }),
    ...(lineageRootId === undefined ? {} : { nativeSession: { host: capabilities.sessionHost, lineageRootId } })
  };
}

/** The default engine: its session is the runner's message log, replayed through the start record. */
export function piCodingAdapter(options: Pick<PiRuntimeOptions, 'sessionPersistenceEnabled'>): AgentRuntimeAdapter {
  const capabilities: AgentRuntimeCapabilities = Object.freeze({
    enabled: true,
    continuable: options.sessionPersistenceEnabled,
    sessionHost: PI_SESSION_HOSTS['pi-coding'],
    resumesUnfinishedWork: false,
    modelApis: PI_MODEL_APIS
  });
  return {
    contractVersion: AGENT_RUNTIME_ADAPTER_VERSION,
    kind: 'pi-coding',
    // Always on: it is the production default every instance can start.
    capabilities,
    actions: proxyBrokeredActions('pi-coding'),
    probe: async (lineageRootId) => piProbe('pi-coding', capabilities, lineageRootId),
    async open(run) {
      const sessionLog = run.sessionLog;
      return {
        kind: 'pi-coding',
        ...runnerProtocolLifecycle,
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
  const capabilities: AgentRuntimeCapabilities = Object.freeze({
    enabled: options.durableRuntimeEnabled,
    continuable: true,
    sessionHost: PI_SESSION_HOSTS['pi-durable'],
    resumesUnfinishedWork: true,
    modelApis: PI_MODEL_APIS
  });
  return {
    contractVersion: AGENT_RUNTIME_ADAPTER_VERSION,
    kind: 'pi-durable',
    // A lineage the previous durable engine wrote is sealed, so continuation is refused per lineage.
    capabilities,
    actions: proxyBrokeredActions('pi-durable'),
    probe: async (lineageRootId) => piProbe('pi-durable', capabilities, lineageRootId),
    async open(run) {
      const claim = await store.claim(run.lineageRootId, run.agentId, run.epoch, run.depth);
      const resume = run.resume;
      return {
        kind: 'pi-durable',
        ...runnerProtocolLifecycle,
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
