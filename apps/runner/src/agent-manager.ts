import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AGENT_MISSION_LIMITS,
  AgentLaunchOptionsSchema,
  ManagedCliRuntimeIdSchema,
  type AgentLaunchOptions,
  AGENT_PROXY_REPLAY_CLASS,
  AgentIdSchema,
  AgentProxyOperationSchema,
  BROKERED_ONLY_PROXY_OPERATIONS,
  HarnessError,
  isMissionProxyOperation,
  MISSION_PROXY_INPUT_SCHEMAS,
  MissionSpawnToolResultSchema,
  MissionStatusToolResultSchema,
  presetWithin,
  composeAgentBootstrapPrompt,
  resolveEffectivePricing,
  routePriceBasis,
  TOOL_SCHEMA_BY_NAME,
  type AgentBudget,
  type AgentDependencyBootstrap,
  type AgentIsolation,
  type MissionProxyOperation,
  type AgentMissionSpawn,
  type AgentVerification,
  type AgentEventType,
  type AgentLeaseAccounting,
  type AgentLineageSpend,
  type AgentContinuity,
  type AgentSessionId,
  type AgentModelProfile,
  type AgentModelProfileMetadata,
  type AgentProxyOperation,
  type AgentNextAction,
  type AgentOutcome,
  type AgentRuntimeKind,
  type AgentStatus,
  type AgentTerminalReasonCode,
  type CapabilityPreset,
  type CodingRemediateAction,
  type CodingShipAction,
  type ProjectRecipe,
  type AgentGovernedRun,
  type GuidanceProfile,
  DEFAULT_AGENT_GUIDANCE_PROFILE,
  type ModelProviderKind,
  type RepositoryGuidanceSnapshot,
  type RunnerAgentsConfig,
  type RunnerOperation,
  type RunnerResponse,
  type ProjectKnowledgeSuggestionCard,
  type FailureDiagnosis,
  type SupervisionAdvice,
  effectiveApiMode,
  type AgentModelApiMode,
  AGENT_STATUS_COMMAND_RECEIPTS_MAX
} from '@cloud-harness/contracts';
import type { z } from 'zod';
import type { ProjectKnowledgeReport } from './project-knowledge.js';
import {
  AGENT_TERMINAL_STATUSES,
  AgentStateRepository,
  type AgentEffectFence,
  type AgentEffectKey,
  type AgentEffectRecord,
  type AgentEffectState,
  AgentRunRecordSchema,
  type AgentRecord,
  type AgentRunRecord,
  type AgentTombstone
} from './agent-state-repository.js';
import {
  capturePatchImages,
  capturePreEntry,
  effectPayloadHash,
  danglingToolCalls,
  effectErrorText,
  reconcileEffect,
  reconciledResultText,
  writeImages,
  unknownEffectText,
  type DanglingToolCall,
  type EffectDispatchState,
  type EffectStateReader
} from './agent-effect-reconciler.js';
import { AgentEventStore } from './agent-event-store.js';
import type { AgentCheckpointStore } from './agent-checkpoints.js';
import type { ModelProfileStateRepository } from './model-profile-state-repository.js';
import type { CachedModelCapabilities } from './model-catalog/model-catalog-service.js';
import { agentModelWindow } from './agent-model-window.js';
import {
  DockerAgentGatewayControl,
  isDefiniteIssueRefusal,
  type AgentGatewayControl,
  type AgentLeaseRevocation
} from './agent-gateway-control.js';
import {
  ModelSpendLedger,
  savedProfileSpendKey,
  staticProfileSpendKey,
  type ModelSpendThresholdCrossing
} from './model-spend-ledger.js';
import {
  AgentProtocolChannel,
  MAX_AGENT_TOOL_OUTCOME_ID_LENGTH,
  MAX_AGENT_TOOL_OUTCOME_TEXT_BYTES,
  MAX_AGENT_TOOL_OUTCOMES,
  MAX_PROTOCOL_RECORD_BYTES,
  MAX_TOOL_RESULT_RECORD_BYTES,
  MAX_TOOL_RESULT_TEXT_BYTES,
  type AgentInputRecord,
  type AgentOutputRecord,
  type AgentStartRecord,
  type AgentStorageRequestRecord,
  type AgentToolOutcome
} from './agent-protocol.js';
import type { AgentRuntimeSession } from './agent-runtime-adapter.js';
import { AgentLifecycleCommands } from './agent-governance/command-broker.js';
import { productionRuntimeRegistry, type AgentRuntimeRegistry } from './agent-runtime-registry.js';
import { DurableSessionStore, sealedLineageError } from './durable-session-store.js';
import { DockerAgentLauncher, type AgentLaunchSpec, type AgentLauncher, type AgentRuntimeProcess } from './agent-launcher.js';
import type { NativeCredentialHome, RuntimeConnectionEndedListener } from './credential-broker.js';
import type { AccountAdmission, RuntimeAccountAdmission } from './runtime-account-admission.js';
import { DEFAULT_ACCOUNT_HEALTH_POLICY } from './runtime-account-health.js';

/**
 * Native subscription login for managed CLI agents (ADR 0016 section 1a), the owner's opt-in
 * exception. Absent, or off for a runtime, refuses every `accountConnectionId` spawn.
 */
export interface AgentNativeLoginPort {
  /**
   * Refuses a runtime the owner did not enable native login for (FEATURE_DISABLED), or one that
   * drives no managed CLI and so has no native login (INVALID_INPUT).
   */
  assertEnabled(runtime: AgentRuntimeKind): void;
  /**
   * The CredentialBroker's run home of the caller's own signed-in connection. Throws NOT_FOUND for
   * another principal's connection, so nothing about it is revealed.
   */
  homeForRun(ownerId: string, connectionId: string, runtime: AgentRuntimeKind): NativeCredentialHome;
  /** Attests that the provider egress profile can be provided; throws DEPENDENCY_EGRESS_UNAVAILABLE. */
  ensureEgress(): Promise<void>;
  /** Registers the callback run whenever a connection is revoked or deleted. */
  onConnectionEnded?(listener: RuntimeConnectionEndedListener): void;
}

/**
 * Quota-aware account admission (ADR 0016 section 4). `admissionEnabled` is the owner's
 * `AGENT_RUNTIME_ACCOUNT_ADMISSION_ENABLED`: off, `accountConnectionId` keeps the native-login-only
 * path exactly as before, while runs admitted when it was on are still re-checked at launch and ended
 * when their account or grant is revoked.
 */
export interface AgentAccountAdmissionPort {
  admissionEnabled: boolean;
  admission: Pick<RuntimeAccountAdmission, 'admit' | 'commit' | 'assertStillUsable' | 'activeRuns'>;
  /** The run's admitted project: the active project the workspace was opened from, or null. */
  projectOfWorkspace(ownerId: string, workspaceId: string): string | null;
  /** Registers the callback run whenever a connection or a grant on it ends; the broker's own. */
  onConnectionEnded?(listener: RuntimeConnectionEndedListener): void;
  /** The connection one agent generation was admitted on, or undefined; read for the run's status. */
  admittedConnectionId?(ownerId: string, agentId: string, generation: number): string | undefined;
  /** As `admittedConnectionId` for a page of agents in one read, keyed `agentId:generation`. */
  admittedConnectionIds?(ownerId: string, agentIds: readonly string[]): Map<string, string>;
  /** Feeds a model turn's bounded end of an admitted run into its account's upstream health. */
  observeTurn?(ownerId: string, agentId: string, generation: number, signal: { outcome: string | undefined; errorClass: string | undefined }): void;
  /**
   * Feeds provider 5xx statuses the Model Gateway itself received for an admitted run into its
   * account's provider breaker. They come from the gateway over the control socket, never from the
   * agent, so repository code in the agent container cannot forge them. `read` is called only for
   * an admitted run, so other runs cost no gateway round trip.
   */
  relayUpstreamStatuses?(ownerId: string, agentId: string, generation: number, read: () => Promise<readonly number[]>): Promise<void>;
}

/** Run records and admitted accounts of a listed page, read once for the whole page. */
type RunRecordPage = { records: Map<string, AgentRunRecord>; admitted: Map<string, string> };

/** How long the launch dialog's engine views are reused, so a burst of reads probes the agent image once. */
export const LAUNCH_OPTIONS_TTL_MS = 30_000;

/** Turn outcomes that end a model turn normally; such a turn triggers no provider-fault read. */
const SUCCESSFUL_TURN_OUTCOMES: ReadonlySet<string> = new Set(['stop', 'toolUse', 'length']);
/** Runs whose provider-fault read position is remembered; the oldest is forgotten beyond this. */
const MAX_UPSTREAM_FAULT_CURSORS = 1_024;

/** The cleanup reason of an agent ended because its admitted runtime account or grant was revoked. */
export const ACCOUNT_REVOKED_REASON = 'the runtime account or grant this agent was admitted on was revoked';

/** The cleanup reason of an agent ended because its native login was revoked or deleted. */
export const NATIVE_LOGIN_REVOKED_REASON = 'the native login connection this agent ran on was revoked';

function nativeLoginDisabled(): HarnessError {
  return new HarnessError('FEATURE_DISABLED', 'native subscription login is not enabled on this instance', 403, false);
}
import type { StateStore, WorkspaceRecord } from './state-store.js';
import { truncateUtf8, type AgentTraceHooks } from './agent-trace-recorder.js';
import { hasOpenBundle } from './agent-governance/deferred-bundle.js';
import { AgentParkStore, type AgentParkErrorCode, type AgentParkRecord } from './agent-governance/agent-park.js';
import { AgentMissionStore, type AgentMissionMember } from './agent-missions.js';
import { remediationPrompt, runMissionVerification, type MissionGitPort, type MissionRecipeRunner } from './agent-mission-verifier.js';
import { STUCK_LOOP_STEER_MESSAGE, STUCK_LOOP_TERMINAL_REASON, StuckLoopGuard } from './agent-stuck-loop.js';
import { SupervisionTracker, type SupervisionAdviceRequest } from './decision-plane/supervision-advisor.js';

/** A profile whose cache prices are resolved to the concrete prices the agent reports. */
type PricedAgentModelProfile = AgentModelProfile & {
  cacheReadMicrosPerMillionTokens: number;
  cacheWriteMicrosPerMillionTokens: number;
  /** The ledger key of the stable profile: a saved profile's id, or the static profile's id, namespaced. */
  spendProfileKey: string;
  revisionId: string | null;
  /** The cached catalog's limits and capabilities of a saved profile's model, when it knows them. */
  catalog?: CachedModelCapabilities | undefined;
  /** A saved profile's image input opt-in; static profiles have none. */
  imageInput?: boolean | undefined;
};

const BROKERED_ONLY: ReadonlySet<AgentProxyOperation> = new Set(BROKERED_ONLY_PROXY_OPERATIONS);

/** The stored bound, in UTF-8 bytes, of an agent's terminal, cleanup and delivery-error reasons. */
const AGENT_REASON_MAX_BYTES = 2_000;
/** How often, and after how long, open spend ledger rows are swept for settlement. */
const SPEND_SWEEP_INTERVAL_MS = 60_000;
const SPEND_SWEEP_MIN_AGE_MS = 60_000;

const AGENT_OPERATIONS: Readonly<Partial<Record<RunnerOperation, true>>> = {
  agent_spawn: true,
  agent_status: true,
  agent_result: true,
  agent_logs: true,
  agent_events: true,
  agent_message: true,
  agent_cancel: true,
  agent_list: true,
  agent_verify: true
};
/** The fixed reason a mission's deadline ends its agents with; classified as MISSION_DEADLINE. */
export const MISSION_DEADLINE_TERMINAL_REASON = 'mission deadline exceeded';
/** How far up the parent chain a member's worktree is looked for; deeper than any admitted lineage. */
const MAX_WORKTREE_ANCESTRY = 32;
const terminalStatuses = new Set<AgentStatus>(AGENT_TERMINAL_STATUSES);
/** Mutations whose target is read before dispatch so a continuation can settle a lost outcome. */
const OBSERVES_TARGET_BEFORE_DISPATCH: ReadonlySet<string> = new Set(['files_apply_patch', 'files_delete', 'files_mkdir', 'files_move']);
/** Mirrors the agent runtime's `start` record prompt bound (`apps/agent-runtime/src/protocol-schemas.ts`). */
const AGENT_START_PROMPT_MAX_BYTES = 256 * 1024;
/** Room kept in a start record for every field other than the prompt and the replayed session. */
const START_RECORD_FIXED_RESERVE_BYTES = 16 * 1024;

/** The Model Gateway wire API an engine must speak for a profile's API mode. */
export function modelApiForMode(apiMode: AgentModelApiMode | undefined): AgentStartRecord['model']['api'] {
  switch (effectiveApiMode(apiMode)) {
    case 'chat-completions': return 'openai-completions';
    case 'responses': return 'openai-responses';
    case 'messages': return 'anthropic-messages';
  }
}

/**
 * Bytes left in a start record after the replayed session (each stored message's JSON plus its
 * array separator) and the JSON-encoded prompt. Negative means the record cannot be sent.
 */
function startRecordHeadroom(log: { bytes: number; messageCount: number }, prompt: string): number {
  return MAX_PROTOCOL_RECORD_BYTES - START_RECORD_FIXED_RESERVE_BYTES
    - log.bytes - log.messageCount - Buffer.byteLength(JSON.stringify(prompt), 'utf8');
}
type TerminalAgentStatus = 'CANCELLED' | 'TIMED_OUT' | 'LIMIT_EXCEEDED' | 'INTERRUPTED' | 'FAILED' | 'SUCCEEDED';

export type AgentToolExecutor = (input: {
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  agentId: string;
  agentGeneration: number;
  /** The agent's session lineage root, which an owner approval of a held call is bound to. */
  rootAgentId?: string | undefined;
  requestId: string;
  operation: AgentProxyOperation;
  toolInput: Record<string, unknown>;
  /** The run's ledger usage when the request arrived, for budget re-checks at execution. */
  usage: { inputTokens: number; outputTokens: number; costMicros: number };
  /**
   * The mission worktree the call is confined to (a READY worktree of the agent or its nearest worktree
   * ancestor), resolved by the runner; absent means the workspace checkout.
   */
  worktree?: string | undefined;
  signal: AbortSignal;
  /**
   * Set only by the agent manager on a mission operation, which runs in the runner instead of the
   * executor. The coding broker decides and records the call first, then runs it through this.
   */
  runInRunner?: ((request: AgentMissionToolRequest) => Promise<RunnerResponse>) | undefined;
}) => Promise<RunnerResponse>;

/** A project recipe as a preset run records it at admission: its name and the manifest digest it is pinned to. */
export type AdmittedProjectRecipe = Pick<ProjectRecipe, 'name' | 'manifestDigest'>;

/** Whether an agent generation runs under a preset admission: none, recorded but unreadable, or admitted. */
export type AgentPresetAdmission =
  | { state: 'none' }
  | { state: 'unreadable' }
  | { state: 'admitted'; recipes: AdmittedProjectRecipe[] | undefined };

/** The fields of a brokered tool request a mission operation reads. */
export type AgentMissionToolRequest = {
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  agentId: string;
  agentGeneration: number;
  requestId: string;
  operation: AgentProxyOperation;
  toolInput: Record<string, unknown>;
};
type RuntimeContext = {
  record: AgentRecord;
  process: AgentRuntimeProcess;
  channel: AgentProtocolChannel;
  /** The gateway lease handed to the runtime, held in memory only so receipts can redact it. */
  lease: string;
  /** The engine side of the run: start-record shaping and, for the durable engine, its session store claim. */
  session: AgentRuntimeSession;
  proxy: Map<string, { controller: AbortController; completion: Promise<void> }>;
  lastUsage: { input: number; output: number; costMicros: number; wallAt: number };
  /** Usage records this runtime has reported, counted against the same per-agent record budget as log events. */
  usageRecords: number;
  /** Set once the usage-record budget has ended the run, so the limit span and the cancel happen once. */
  usageRecordsExceeded: boolean;
  terminalSeen: boolean;
  cleanup?: Promise<void>;
  cleanupTerminal?: TerminalAgentStatus;
  deadline?: NodeJS.Timeout;
  messageChain: Promise<void>;
  /** Request ids of receipted commands sent to this run that the engine has not settled yet. */
  sentCommands: Set<string>;
  pendingMessages: number;
  pendingMessageBytes: number;
  /** Set when a tool call was held for an owner approval and the agent parks once that call settles. */
  parking?: { approvalId: string; requestId: string } | undefined;
  /** Bounded, deterministic supervision of repeated identical failing tool calls. */
  stuckLoop: StuckLoopGuard;
  /** Bounded progress counters and the latest advisory Decision Plane suggestion; nothing acts on it. */
  supervision: SupervisionTracker;
};

/** One proxied tool call, as the effect ledger and its reconciliation see it. */
type ProxyCall = {
  context: RuntimeContext;
  record: AgentRecord;
  output: Extract<AgentOutputRecord, { type: 'tool_request' }>;
  raw: Record<string, unknown>;
  fence: AgentEffectFence;
  key: AgentEffectKey;
  signal: AbortSignal;
};

/**
 * Resolves the workspace's repository-guidance snapshot for an agent's first message. It must
 * fail rather than return stale content when the workspace fence no longer holds.
 */
export type AgentRepositoryGuidance = (input: {
  ownerId: string;
  workspaceId: string;
  workspaceGeneration: number;
  /** The repository of a multi-repository workspace whose guidance is used; absent means the primary one. */
  repositoryId?: string;
  signal?: AbortSignal;
}) => Promise<{
  snapshot: RepositoryGuidanceSnapshot;
  reused: boolean;
  /** The repository that answered, in a multi-repository workspace; absent for one repository. */
  repositoryId?: string | undefined;
}>;
export type AgentRepositoryContext = GuidanceProfile | 'none';

/**
 * The owner-approval side of parking a preset agent whose tool call the gate held for approval: the
 * interactive run it was admitted under and the approval it waits for. Absent, a held call is only refused.
 */
export type AgentApprovalParkPort = {
  /** Whether the agent generation runs under an interactive run that can wait for a human. */
  parkable(ownerId: string, workspaceId: string, agentId: string, generation: number): boolean;
  /** Moves the interactive run to WAITING_FOR_HUMAN for the approval; false when it is not running. */
  holdRun(ownerId: string, workspaceId: string, agentId: string, generation: number, approvalId: string): boolean;
  /** Rebinds the waiting run to the continuation and runs it again; called inside the continuation's spawn transaction. */
  resumeRun(ownerId: string, workspaceId: string, agentId: string, generation: number, successorId: string, successorGeneration: number): boolean;
  /** Fails the waiting run of a parked agent whose approval will not resume it. */
  failRun(ownerId: string, workspaceId: string, agentId: string, generation: number, code: string): void;
  /** The approval's current state and deadline; undefined when it no longer exists. */
  approval(approvalId: string): { state: string; expiresAt: number } | undefined;
  /** Expires a still-pending approval whose parked agent can no longer be resumed. */
  expireApproval(approvalId: string, code: 'APPROVAL_STALE' | 'AGENT_CANCELLED'): void;
};

/** What the first bootstrap phase did, recorded as the agent's `dependency_bootstrap` log event. */
export type AgentDependencyBootstrapReport =
  | { outcome: 'installed'; packages: number }
  | { outcome: 'skipped'; reason: string };

/**
 * The two-phase dependency bootstrap of a `dependency-access` workspace (docs/adr/0012). `prepare` runs
 * before any gateway lease or agent container exists: phase one installs the admitted npm lockfile in a
 * credential-free helper on the attested egress path, phase two readies the network-disabled tool sandbox
 * every agent tool call of that workspace then runs in. A rejection fails the agent; nothing falls back.
 */
export type AgentDependencyBootstrapControl = {
  prepare(request: {
    ownerId: string;
    workspaceId: string;
    workspaceGeneration: number;
    mode: AgentDependencyBootstrap;
    /**
     * True while another agent of the workspace is running. Phase one is then skipped and that agent's
     * install reused, since reinstalling would replace `node_modules` under its tool calls.
     */
    reuseInstall: boolean;
    signal: AbortSignal;
  }): Promise<AgentDependencyBootstrapReport>;
  /**
   * Called once the workspace's last active agent has ended, to remove its tool sandbox. Best-effort: a
   * failure never fails the agent, and the next agent tool call recreates a sandbox that is still needed.
   */
  release(request: {
    ownerId: string;
    workspaceId: string;
    workspaceGeneration: number;
    /** Re-checked right before the removal: false once another agent of the workspace is active again. */
    stillIdle: () => boolean;
  }): Promise<void>;
};

export type AgentManagerDependencies = {
  repository?: AgentStateRepository | undefined;
  gateway?: AgentGatewayControl | undefined;
  launcher?: AgentLauncher | undefined;
  toolExecutor: AgentToolExecutor;
  repositoryGuidance?: AgentRepositoryGuidance | undefined;
  modelProfiles?: ModelProfileStateRepository | undefined;
  spendLedger?: ModelSpendLedger | undefined;
  eventStore?: AgentEventStore | undefined;
  checkpoints?: AgentCheckpointStore | undefined;
  /** Runner-side session stores of durable-runtime agents; absent means no store, so durable runs cannot start. */
  durableSessions?: DurableSessionStore | undefined;
  /** The engines agents start on; absent means the production Pi registry built from this config. */
  runtimes?: AgentRuntimeRegistry | undefined;
  /** Native subscription login; absent refuses `accountConnectionId` on a native-subscription connection. */
  nativeLogin?: AgentNativeLoginPort | undefined;
  /** Account admission; absent keeps today's behaviour, where `accountConnectionId` names only a native login. */
  accountAdmission?: AgentAccountAdmissionPort | undefined;
  now?: (() => number) | undefined;
  /** Durable trace recording; absent when agent traces are disabled. Its failures never fail an agent. */
  traceRecorder?: AgentTraceHooks | undefined;
  /**
   * Resolves the workflow an agent belongs to (the interactive run it was admitted under, or the
   * automation workflow that owns its workspace), so its traces carry the workflow id.
   */
  workflowFor?: ((ownerId: string, workspaceId: string, agentId?: string) => string | null) | undefined;
  /**
   * Admits a spawn that names a capability preset against the owner's policy, inside the reservation
   * transaction, and binds the agent to the pinned policy snapshot; throws to refuse. Absent means every
   * preset spawn is refused.
   */
  admitPresetSpawn?: ((request: {
    ownerId: string; workspaceId: string; workspaceGeneration: number; agentId: string; agentGeneration: number; preset: CapabilityPreset;
    /** The runner-owned publish steps to run once the agent finishes; only with a preset that ships. */
    ship?: CodingShipAction;
    /** The digest-pinned project recipes a project launch admits; absent when no project recipe applies. */
    recipes?: ProjectRecipe[];
    /**
     * The recipes a mission child's parent run was admitted with. Present, the child runs at most these
     * (its own project recipes narrowed to them, or exactly these), so it never runs a recipe its parent
     * would have had to ask for.
     */
    parentRecipes?: AdmittedProjectRecipe[];
    /** The ship run whose pull request this run updates; only with a preset that ships, never with `ship`. */
    remediate?: CodingRemediateAction;
  }) => void) | undefined;
  /**
   * Whether an agent generation was admitted under a preset and with which project recipes (`recipes`
   * undefined for a run admitted without a project recipe restriction); `unreadable` for a recorded run
   * that cannot be read. A mission child of a preset parent is refused while this is not wired.
   */
  presetAdmissionFor?: ((ownerId: string, workspaceId: string, agentId: string, generation: number) => AgentPresetAdmission) | undefined;
  /** The policy-governed run a preset agent generation was admitted under, for its status. */
  governedRunFor?: ((ownerId: string, workspaceId: string, agentId: string, generation: number) => AgentGovernedRun | undefined) | undefined;
  /**
   * Whether this workspace's agents may be granted the brokered-only proxy operations (commands and Git
   * reads). Absent means never: only a coding workflow's broker can execute them.
   */
  permitsBrokeredOperations?: ((ownerId: string, workspaceId: string) => boolean) | undefined;
  /**
   * The cached model catalog's limits and capabilities of a saved profile's model. Never makes a
   * provider request; absent or unknown means the window is derived from the profile and budget alone.
   */
  modelCapabilities?: ((provider: ModelProviderKind, model: string) => CachedModelCapabilities | undefined) | undefined;
  /** Parks a preset agent on an owner approval of a held tool call and resumes it after an approve. */
  approvalPark?: AgentApprovalParkPort | undefined;
  /**
   * The bounded, provenance-tagged Project and Repository knowledge block for an agent of a
   * project-bound workspace, within `maxBytes`; undefined when the workspace has no project, the
   * project turned injection off, or nothing fits. Never throws for a missing project.
   */
  projectKnowledge?: ((request: { ownerId: string; workspaceId: string; repositoryId?: string; maxBytes: number; task?: string; signal?: AbortSignal }) => Promise<{ text: string; report: ProjectKnowledgeReport } | undefined> | { text: string; report: ProjectKnowledgeReport } | undefined) | undefined;
  /**
   * Runs once an agent generation reached a terminal status and its trace is finished, to offer an
   * owner-reviewable knowledge suggestion. Its failures never affect the agent.
   */
  onAgentTerminal?: ((record: AgentRecord) => void) | undefined;
  /**
   * The advisory `supervision` Decision Plane suggestion for a run that shows a stall pattern. Absent, or
   * an undefined answer, leaves only the deterministic stuck-loop guard. The runner never acts on it.
   */
  supervisionAdvice?: ((request: SupervisionAdviceRequest) => Promise<SupervisionAdvice | undefined>) | undefined;
  /**
   * An advisory diagnosis of a run whose terminal reason the deterministic classifier called UNCLASSIFIED,
   * for `agent_result`. Absent, or an undefined answer, leaves the result unchanged.
   */
  diagnoseAgentFailure?: ((record: AgentRecord) => Promise<FailureDiagnosis | undefined>) | undefined;
  /**
   * Removes the workspace's secrets and known credential patterns from a whole terminal reason, before it
   * is cut to its stored length, so a cut can never leave a fragment of a secret. Undefined means the
   * secrets could not be read; the reason is then withheld. Absent leaves reasons as reported.
   */
  redactTerminalReason?: ((record: AgentRecord, reason: string) => string | undefined) | undefined;
  /** The knowledge suggestion card a finished agent generation produced, for `agent_result`. */
  knowledgeSuggestionCard?: ((ownerId: string, agentId: string, generation: number) => ProjectKnowledgeSuggestionCard | undefined) | undefined;
  /**
   * Admits agents on `dependency-access` workspaces through the two-phase bootstrap. Absent means such a
   * workspace cannot host agents and a spawn there is refused with CONFLICT.
   */
  dependencyBootstrap?: AgentDependencyBootstrapControl | undefined;
  /**
   * Runner-internal Git steps of mission worktrees and reconciliation. Absent means no mission child may
   * use isolation "worktree" and agent_verify is BLOCKED with WORKTREE_UNAVAILABLE.
   */
  missionGit?: MissionGitPort | undefined;
  /** Runs one owner-pinned Project Verified Recipe for agent_verify; absent blocks verification the same way. */
  missionRecipes?: MissionRecipeRunner | undefined;
};

/**
 * A Model Gateway budget refusal, recognised by the structured refusal code the gateway puts in its
 * error envelope — the same code the runtime's own `classifyModelError` matches — and, for
 * compatibility with strings that carry only the gateway's message, by that message's shape.
 *
 * Both are kept deliberately. The code match makes the classification independent of the gateway's
 * wording; the message match preserves every string that classified correctly before this code
 * existed. Dropping the message match would be a behaviour change that cannot be verified without a
 * live gateway refusal, so it is not made here.
 */
const GATEWAY_BUDGET_REFUSAL = /\b(?:budget_exceeded|model[\s_](?:(?:input|output|cost)[\s_])?budget[\s_]exhausted)\b|budget exhausted: requested/iu;

/**
 * Classifies what ended an agent from its persisted terminal status and reason, so a client
 * branches on a code instead of parsing text.
 *
 * Every branch is gated by its owning terminal status and uses exact matching for fixed
 * runner/worker literals, so caller-supplied cancel text or wrapped upstream error prose cannot
 * spoof a runner code or advise `RAISE_BUDGET`. Unrecognised reasons — including provider errors,
 * custom cancel reasons, and worker limits without a dedicated code (`event count limit exceeded`,
 * `model output token limit exceeded`, `tool result exceeds job byte limit`) — return
 * `UNCLASSIFIED` honestly at read time rather than guessing.
 */
export function classifyTerminalReason(record: Pick<AgentRecord, 'status' | 'terminalReason'>): AgentTerminalReasonCode | null {
  if (!terminalStatuses.has(record.status) || record.status === 'SUCCEEDED') return null;
  const reason = record.terminalReason;
  if (reason === null || reason === '') return null;
  if (record.status === 'TIMED_OUT' && (reason === 'agent TTL expired' || reason === 'agent deadline exceeded')) {
    return 'TTL_EXPIRED';
  }
  if (
    record.status === 'LIMIT_EXCEEDED'
    && (
      reason === 'agent output byte budget is exhausted'
      || reason === 'agent log event exceeds configured size'
      || reason === 'output byte limit exceeded'
      || reason === 'event byte limit exceeded'
    )
  ) return 'OUTPUT_BYTES_EXHAUSTED';
  if (record.status === 'LIMIT_EXCEEDED' && reason === 'agent usage record budget exhausted') {
    return 'USAGE_RECORDS_EXHAUSTED';
  }
  if (
    record.status === 'LIMIT_EXCEEDED'
    && (
      reason === 'durable agent session exceeded its size limit or a session byte budget'
      || reason === 'agent session storage exceeded its size limit'
    )
  ) return 'SESSION_SIZE_EXCEEDED';
  if ((record.status === 'LIMIT_EXCEEDED' || record.status === 'FAILED') && GATEWAY_BUDGET_REFUSAL.test(reason)) {
    return 'GATEWAY_BUDGET_REFUSED';
  }
  // Fixed prefixes the agent runtimes put on a provider failure once its bounded retries are spent.
  if (record.status === 'FAILED' && reason.startsWith('model provider rate limited: ')) return 'PROVIDER_RATE_LIMITED';
  if (record.status === 'FAILED' && reason.startsWith('model provider unavailable: ')) return 'PROVIDER_TRANSIENT';
  if (
    record.status === 'INTERRUPTED'
    && (reason.startsWith('agent runtime exited before terminal record') || reason === 'agent runtime failed')
  ) return 'RUNTIME_EXITED';
  if (record.status === 'CANCELLED' && reason === 'runner stopping') return 'RUNNER_STOPPING';
  if (record.status === 'LIMIT_EXCEEDED' && reason === STUCK_LOOP_TERMINAL_REASON) return 'STUCK_LOOP';
  if (record.status === 'CANCELLED' && reason === MISSION_DEADLINE_TERMINAL_REASON) return 'MISSION_DEADLINE';
  if (record.status === 'INTERRUPTED' && reason.startsWith('runner restart')) return 'RUNNER_RESTART';
  return 'UNCLASSIFIED';
}

/** Reason codes a larger agent budget fixes: a spent gateway lease, an output byte bound, a record budget. */
const RAISE_BUDGET_CODES: readonly AgentTerminalReasonCode[] = ['OUTPUT_BYTES_EXHAUSTED', 'USAGE_RECORDS_EXHAUSTED', 'GATEWAY_BUDGET_REFUSED'];

/**
 * Maps a terminal agent to its outcome and next action. A mutation still DISPATCHED or UNKNOWN after
 * the run ended, or a run whose last mutation is unknown, is never reported as done. Read-safe calls
 * never change the outcome: only an applied mutation makes a failed run PARTIAL. Raising the budget
 * is advised only when a budget the owner sets ended the run, never for provider throttling or an
 * unclassified limit.
 */
export function agentVerdict(
  record: Pick<AgentRecord, 'status' | 'outcomeUnknown' | 'terminalReason'>,
  mutations: Record<AgentEffectState, number>,
  continuable: boolean
): { outcome: AgentOutcome; nextAction: AgentNextAction } {
  if (record.outcomeUnknown || mutations.UNKNOWN > 0 || mutations.DISPATCHED > 0) {
    return { outcome: 'UNKNOWN_EFFECTS', nextAction: 'RECONCILE_EFFECTS' };
  }
  if (record.status === 'SUCCEEDED') return { outcome: 'UNVERIFIED', nextAction: 'NONE' };
  const outcome: AgentOutcome = mutations.APPLIED > 0 ? 'PARTIAL' : 'FAILED';
  switch (record.status) {
    case 'TIMED_OUT':
      // The runner ends a run TIMED_OUT only when its TTL, part of the agent budget, expires.
      return { outcome, nextAction: 'RAISE_BUDGET' };
    case 'LIMIT_EXCEEDED': {
      const code = classifyTerminalReason(record);
      return { outcome, nextAction: code !== null && RAISE_BUDGET_CODES.includes(code) ? 'RAISE_BUDGET' : 'INSPECT_LOGS' };
    }
    case 'INTERRUPTED':
      return { outcome, nextAction: continuable ? 'CONTINUE' : 'INSPECT_LOGS' };
    case 'CANCELLED':
      return { outcome, nextAction: 'NONE' };
    default:
      return { outcome, nextAction: 'INSPECT_LOGS' };
  }
}

export class AgentManager {
  private readonly repository: AgentStateRepository;
  private readonly gateway: AgentGatewayControl;
  private readonly launcher: AgentLauncher;
  private readonly modelProfiles?: ModelProfileStateRepository | undefined;
  private readonly spendLedger: ModelSpendLedger;
  private readonly eventStore: AgentEventStore;
  private readonly checkpoints?: AgentCheckpointStore | undefined;
  private readonly durableSessions: DurableSessionStore;
  private readonly missions: AgentMissionStore;
  /** Verifications running in this process, awaited by tests and stop(). */
  private readonly verifications = new Map<string, Promise<void>>();
  private readonly engines: AgentRuntimeRegistry;
  private lastSpendSweepAt = 0;
  /** Durable lineages whose sessions are all purged but whose store removal has not succeeded yet. */
  private readonly purgedLineageStores = new Set<string>();
  private spendSweep?: Promise<void> | undefined;
  private readonly runtimes = new Map<string, RuntimeContext>();
  /** Every engine's messages and cancels go out through the command broker's lifecycle half. */
  private readonly lifecycle: AgentLifecycleCommands;
  private readonly launches = new Map<string, Promise<void>>();
  /** Aborts a launch's dependency bootstrap when the agent is cancelled before it starts. */
  private readonly launchAborts = new Map<string, AbortController>();
  private readonly cleanupTargets = new Map<string, TerminalAgentStatus>();
  private readonly now: () => number;
  private accepting = true;
  /** Set while stopping, so a reap already in flight cannot start a spend sweep after stop() returns. */
  private stopping = false;
  private epoch = 0;
  private reaper?: NodeJS.Timeout;
  private readonly parks: AgentParkStore;
  /** Resumes of parked agents in flight, by parked agent id, so a decision and the reconciler never race. */
  private readonly resuming = new Map<string, Promise<void>>();
  /** Per run (`agentId:generation`), how far the gateway's provider-fault log was read; bounded. */
  private readonly upstreamFaultCursors = new Map<string, { leaseId: string; after: number; reading: boolean }>();
  private lastParkReconcileAt = 0;
  constructor(
    private readonly config: RunnerAgentsConfig,
    private readonly store: StateStore,
    private readonly dependencies: AgentManagerDependencies
  ) {
    this.modelProfiles = dependencies.modelProfiles;
    this.repository = dependencies.repository ?? new AgentStateRepository(store.database, config.limits, store.instanceId(), {
      agentNetworkProfiles: dependencies.dependencyBootstrap ? ['network-none', 'dependency-access'] : ['network-none']
    });
    this.lifecycle = new AgentLifecycleCommands(this.repository);
    this.gateway = dependencies.gateway ?? new DockerAgentGatewayControl();
    this.launcher = dependencies.launcher ?? new DockerAgentLauncher(this.gateway, store.instanceId());
    this.now = dependencies.now ?? Date.now;
    // A revoked or deleted login ends every agent still running on it, through the normal cancel path.
    // With account admission on, its port carries the same broker's listener, which also reaches
    // API-key runs and scopes a grant revocation to the grant's project; it is registered once.
    const endedSource = dependencies.accountAdmission?.onConnectionEnded !== undefined ? dependencies.accountAdmission : dependencies.nativeLogin;
    endedSource?.onConnectionEnded?.((ownerId, connectionId, scope) => {
      void this.cancelForConnection(ownerId, connectionId, scope).catch(() => undefined);
    });
    // The ledger shares the state database so that admission commits atomically with the spawn.
    this.spendLedger = dependencies.spendLedger ?? new ModelSpendLedger(store.database);
    this.eventStore = dependencies.eventStore ?? new AgentEventStore(this.repository);
    this.checkpoints = dependencies.checkpoints;
    this.durableSessions = dependencies.durableSessions ?? new DurableSessionStore({ stateDir: undefined, enabled: false });
    // The pool shares the state database so that a member's reservation commits atomically with its spawn.
    this.missions = new AgentMissionStore(store.database);
    this.engines = dependencies.runtimes ?? productionRuntimeRegistry(this.durableSessions, config);
    // Durable lineage databases count toward the same aggregate session byte budgets as persisted logs.
    this.repository.countDurableStorage(this.durableSessions, this.engines.kindsWithSessionHost('runtime-store'));
    this.parks = new AgentParkStore(store.database);
    this.epoch = this.repository.currentEpoch(store.instanceId());
    if (this.epoch === 0) {
      this.epoch = this.repository.bumpEpoch(store.instanceId(), this.now());
    }
  }


  async ensureGatewaySynced(): Promise<void> {
    const modelProfiles = this.modelProfiles;
    if (!modelProfiles || !this.hasSnapshotSync()) return;
    try {
      // Compare with the snapshot as it is now, built after any earlier push landed: it changes
      // without a push when an agent pinned to an older revision ends, and a restarted gateway
      // reports an empty digest.
      await this.gateway.syncSnapshot(() => modelProfiles.getExportSnapshot(), { onlyIfMismatch: true });
    } catch (err) {
      throw new HarnessError('UNAVAILABLE', `model gateway reconciliation failed: ${err instanceof Error ? err.message : 'unreachable'}`, 503, true);
    }
  }
  /** Lease-only gateway doubles built with a cast have no snapshot surface; there is nothing to reconcile. */
  private hasSnapshotSync(): boolean {
    return typeof (this.gateway as Partial<AgentGatewayControl>).syncSnapshot === 'function';
  }
  static isPublicOperation(operation: RunnerOperation): boolean {
    return AGENT_OPERATIONS[operation] === true;
  }
  fence(): void {
    this.accepting = false;
  }

  async start(): Promise<void> {
    this.accepting = false;
    this.stopping = false;
    this.epoch = this.repository.bumpEpoch(this.store.instanceId(), this.now());
    // Sized before any admission, so the session budgets count the durable stores already on disk.
    await this.durableSessions.measure();
    // A store whose removal failed before a restart is retried by the reaper like any other.
    for (const lineageRootId of this.repository.purgedDurableLineages(this.durableSessions.lineages())) {
      this.purgedLineageStores.add(lineageRootId);
    }
    await this.launcher.reconcile?.();
    const modelProfiles = this.modelProfiles;
    if (modelProfiles && this.hasSnapshotSync()) {
      try {
        await this.gateway.syncSnapshot(() => modelProfiles.getExportSnapshot(), { onlyIfMismatch: false });
      } catch {
        // Gateway will be reconciled upon spawn or status check
      }
    }
    for (const workspace of this.store.active()) {
      if (workspace.status !== 'ACTIVE') continue;
      // Agent admission matches the eligibility guard in reserveSpawn and dispatch: network-disabled
      // workspaces always, dependency-access workspaces only through the two-phase bootstrap. Without
      // it an ACTIVE dependency-access workspace is a normal, lease-bounded workspace that simply cannot
      // host agents, so it is skipped rather than closed. Admitting it would throw CONFLICT, abort runner
      // startup, and take the whole compose stack down.
      if (!this.hostsAgents(workspace)) continue;
      const records = this.repository.prepareWorkspaceStartupRepair(workspace.ownerId, workspace.id, workspace.generation, this.now());
      records.sort((left, right) => agentDepth(right, records) - agentDepth(left, records));
      for (const record of records) await this.reconcileInterrupted(record);
      this.repository.openWorkspaceAdmission(workspace.ownerId, workspace.id, workspace.generation, this.now());
    }
    this.repository.maintainClosedWorkspaces(this.now());
    // A verification the previous runner was running never finished; it is recorded as blocked.
    this.missions.failInterruptedVerifications(this.now());
    this.accepting = true;
    // Every agent of the previous runner has been reconciled, so any row still open is an orphan.
    // The sweep may wait on the gateway for each row, so it runs in the background, never
    // delaying admission or failing startup.
    void this.sweepSpend(0);
    this.reaper = setInterval(() => { void this.reap().catch(() => undefined); }, 1_000);
    this.reaper.unref();
  }

  async stop(): Promise<void> {
    this.fence();
    this.stopping = true;
    clearInterval(this.reaper);
    // Promise.allSettled keeps teardown non-throwing: one workspace failing to stop must not abort
    // the rest. The callback returns the promise explicitly so that intent is unambiguous.
    await Promise.allSettled(this.store.active().map((workspace) => this.stopWorkspaceForShutdown(workspace)));
    // A sweep never rejects; waiting keeps it from touching the store after shutdown.
    await this.spendSweep;
    await this.durableSessions.close();
  }

  private async stopWorkspaceForShutdown(workspace: WorkspaceRecord): Promise<void> {
    this.repository.closeWorkspaceAdmission(workspace.ownerId, workspace.id, this.now());
    // A runner restart keeps the workspace, so its persisted sessions stay continuable.
    await this.cancelWorkspaceAgents(workspace.ownerId, workspace.id, 'runner stopping');
  }

  /**
   * What the Dashboard's launch dialog may offer: each engine's switch and current probe (a code,
   * never the probe's text), a managed CLI's installed version against its supported range, and the
   * native-login and account-admission switches. A probe that throws reads as unavailable.
   */
  async launchOptions(): Promise<AgentLaunchOptions> {
    // The engine views (and so the image probes behind them) are reused for a short TTL. The
    // configured image is fixed for the process, so the cache needs no other key; a spawn still
    // probes on its own path and is never answered from here.
    const cached = this.launchRuntimes;
    const runtimes = cached && cached.until > this.now() ? await cached.views : await this.refreshLaunchRuntimes();
    // The spawn path's own gate decides: a runtime whose native login it would refuse reads as off.
    const nativeLogin = Object.fromEntries(ManagedCliRuntimeIdSchema.options.map((runtime) => {
      const port = this.dependencies.nativeLogin;
      if (!port) return [runtime, false];
      try {
        port.assertEnabled(runtime);
        return [runtime, true];
      } catch {
        return [runtime, false];
      }
    }));
    return AgentLaunchOptionsSchema.parse({
      runtimes,
      nativeLogin,
      accountAdmission: this.dependencies.accountAdmission?.admissionEnabled === true
    });
  }

  private launchRuntimes: { until: number; views: Promise<AgentLaunchOptions['runtimes']> } | undefined;

  private refreshLaunchRuntimes(): Promise<AgentLaunchOptions['runtimes']> {
    const views = Promise.all(this.engines.kinds().map(async (runtime) => {
      const adapter = this.engines.find(runtime);
      const capabilities = adapter?.capabilities;
      const enabled = capabilities?.enabled === true;
      let probe: Awaited<ReturnType<NonNullable<typeof adapter>['probe']>> | undefined;
      if (adapter && enabled) {
        try {
          probe = await adapter.probe();
        } catch {
          probe = undefined;
        }
      }
      const available = enabled && probe?.available === true;
      return {
        runtime,
        enabled,
        available,
        unavailableReason: available ? null : !enabled ? 'disabled' as const : probe?.reasonCode ?? 'unavailable' as const,
        cliVersion: probe?.version ?? null,
        supportedVersions: capabilities?.supportedVersions ? { ...capabilities.supportedVersions } : null,
        adapterRevision: capabilities?.adapterRevision ?? null,
        modelApis: capabilities?.modelApis ? [...capabilities.modelApis] : null
      };
    }));
    this.launchRuntimes = { until: this.now() + LAUNCH_OPTIONS_TTL_MS, views };
    // A failed read is not kept: the next read probes again.
    views.catch(() => { this.launchRuntimes = undefined; });
    return views;
  }

  /**
   * What a managed CLI run ran on, for its status: the recorded CLI version, adapter revision and
   * credential mode, and the account it ran on (its native login, or the account admission
   * admitted). Secret-free: an opaque connection id, never a path or a credential. Absent for a run
   * with no record, such as a Pi run.
   */
  private runRecordField(record: AgentRecord, page?: RunRecordPage): { runRecord?: { runtime: string; cliVersion: string; adapterRevision: number; credentialMode: string; accountConnectionId: string | null } } {
    const key = `${record.id}:${record.generation}`;
    const run = page ? page.records.get(key) : this.repository.findRunRecord(record.ownerId, record.workspaceId, record.id, record.generation);
    if (!run) return {};
    let admitted: string | undefined;
    try {
      admitted = page ? page.admitted.get(key) : this.dependencies.accountAdmission?.admittedConnectionId?.(record.ownerId, record.id, record.generation);
    } catch {
      admitted = undefined;
    }
    return {
      runRecord: {
        runtime: run.runtime,
        cliVersion: run.cliVersion,
        adapterRevision: run.adapterRevision,
        credentialMode: run.credentialMode,
        accountConnectionId: run.connectionRef ?? admitted ?? null
      }
    };
  }

  async dispatch(
    ownerId: string,
    workspace: WorkspaceRecord,
    operation: RunnerOperation,
    input: Record<string, unknown>,
    /** Runner-resolved launch facts that never come from the caller input: a project launch's recipes. */
    launch: { projectRecipes?: ProjectRecipe[] } = {}
  ): Promise<RunnerResponse> {
    if (!AgentManager.isPublicOperation(operation)) {
      throw new HarnessError('INVALID_INPUT', 'operation is not an agent operation');
    }
    if (!this.accepting && (operation === 'agent_spawn' || operation === 'agent_message' || operation === 'agent_cancel' || operation === 'agent_verify')) {
      throw new HarnessError('UNAVAILABLE', 'agent mutation admission is closed', 503, true);
    }
    const validated = TOOL_SCHEMA_BY_NAME[operation].parse(input) as Record<string, unknown>;
    if (workspace.ownerId !== ownerId || workspace.id !== validated.workspaceId) {
      throw new HarnessError('NOT_FOUND', 'workspace was not found', 404, false);
    }
    switch (operation) {
      case 'agent_spawn': return await this.spawn(ownerId, workspace, validated, launch.projectRecipes ? { projectRecipes: launch.projectRecipes } : {});
      case 'agent_status': return this.status(ownerId, workspace.id, validated);
      case 'agent_result': return await this.result(ownerId, workspace.id, validated);
      case 'agent_logs': return this.logs(ownerId, workspace.id, validated);
      case 'agent_events': return this.events(ownerId, workspace.id, validated);
      case 'agent_message': return await this.message(ownerId, workspace.id, validated);
      case 'agent_cancel': return await this.cancel(ownerId, workspace.id, validated.agentId as string, (validated.reason as string | undefined) ?? 'cancelled by owner');
      case 'agent_list': return this.list(ownerId, workspace.id, validated);
      case 'agent_verify': return await this.verify(ownerId, workspace, validated);
      default: throw new HarnessError('INVALID_INPUT', 'unsupported agent operation');
    }
  }

  /**
   * What `operation_wait({agentId})` reports: the agent's public status, following `continuedBy` to the
   * agent that carries the work on now. Principal-scoped: another principal's agent is NOT_FOUND.
   * `settled` is true once the agent is terminal or parked on an owner approval.
   */
  waitView(ownerId: string, agentId: string): AgentWaitView {
    let current = agentId;
    const followed: string[] = [];
    for (let hop = 0; hop <= AGENT_WAIT_MAX_HOPS; hop += 1) {
      const record = this.repository.findAgentForPrincipal(ownerId, current);
      if (!record) {
        const tombstone = this.repository.findTombstoneForPrincipal(ownerId, current, this.now());
        if (!tombstone) throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
        return { agentId: tombstone.agentId, workspaceId: tombstone.workspaceId, status: tombstone.status, settled: true, followed };
      }
      const view = this.publicStatus(record);
      if (view.status === 'CONTINUED' && view.continuedBy && hop < AGENT_WAIT_MAX_HOPS) {
        followed.push(record.id);
        current = view.continuedBy;
        continue;
      }
      return {
        agentId: record.id,
        workspaceId: record.workspaceId,
        status: view.status,
        settled: view.status === 'WAITING_FOR_HUMAN' || terminalStatuses.has(view.status) || view.status === 'CONTINUED',
        followed,
        ...(view.pendingApprovalId ? { pendingApprovalId: view.pendingApprovalId } : {}),
        ...(view.continuedBy ? { continuedBy: view.continuedBy } : {}),
        terminalReasonCode: view.terminalReasonCode
      };
    }
    throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
  }

  /** Whether any agent of this workspace is still running, which keeps the reaper from auto-closing it. */
  hasActiveAgents(ownerId: string, workspaceId: string): boolean {
    // The agent reaper skips expired workspaces, so an agent past its TTL is never timed out there and
    // must not hold the close forever; closing the workspace stops it.
    const now = this.now();
    return this.repository.listActiveAgents(ownerId, workspaceId).some((agent) => agent.expiresAt > now);
  }

  /**
   * Whether an agent of this workspace is parked on an owner approval that has not passed its deadline.
   * Its workspace is kept alive for it until then, so an approve can still continue it.
   */
  hasParkedAgents(ownerId: string, workspaceId: string): boolean {
    // A review bundle staged or waiting in this workspace keeps it too: its approve applies there.
    return this.parks.hasOpen(ownerId, workspaceId, this.now()) || hasOpenBundle(this.store.database, ownerId, workspaceId);
  }

  /** Stops every agent of a closing or expiring workspace, then deletes its persisted sessions. */
  async stopWorkspace(ownerId: string, workspaceId: string, reason: string, generation?: number): Promise<void> {
    // A parked agent cannot be continued in a closed workspace: its approval goes stale with it.
    for (const park of this.parks.openInWorkspace(ownerId, workspaceId)) this.abandonPark(park, 'APPROVAL_STALE');
    await this.cancelWorkspaceAgents(ownerId, workspaceId, reason, generation);
    // The session stores go first: the rows that name their lineages are deleted next, so a failed
    // file removal leaves them in place for the retried close.
    await this.durableSessions.deleteLineages(this.repository.durableLineageRoots(ownerId, workspaceId));
    this.repository.deleteWorkspaceSessions(ownerId, workspaceId);
    this.parks.deleteSettledInWorkspace(ownerId, workspaceId);
  }

  private async cancelWorkspaceAgents(ownerId: string, workspaceId: string, reason: string, generation?: number): Promise<void> {
    this.repository.closeWorkspaceAdmission(ownerId, workspaceId, this.now(), generation);
    const active = this.repository.listActiveAgents(ownerId, workspaceId, generation);
    const seen = new Set<string>();
    const ordered: AgentRecord[] = [];
    for (const record of active) {
      for (const descendant of this.repository.descendants(ownerId, workspaceId, record.id)) {
        if (!terminalStatuses.has(descendant.status) && !seen.has(descendant.id)) {
          seen.add(descendant.id);
          ordered.push(descendant);
        }
      }
      if (!seen.has(record.id)) {
        seen.add(record.id);
        ordered.push(record);
      }
    }
    for (const record of ordered) await this.cancelOne(record, reason, 'CANCELLED', false);
  }

  /**
   * Admits and launches one agent. `resume` is set only for the runner's own continuation of an agent
   * parked on an owner approval: the continuation takes over the parked agent's interactive run (so its
   * brokered tools stay under the same admission and pinned policy) instead of being admitted again.
   * `remediationOf` is set only by agent_verify: it lets a remediation child join a mission whose root has
   * already SUCCEEDED, which no caller-supplied spawn can do.
   */
  private async spawn(
    ownerId: string,
    workspace: WorkspaceRecord,
    input: Record<string, unknown>,
    options: { remediationOf?: string; worktreeBase?: string; projectRecipes?: ProjectRecipe[]; resume?: { predecessor: AgentRecord } } = {}
  ): Promise<RunnerResponse> {
    if (!this.accepting || this.epoch !== this.repository.currentEpoch(this.store.instanceId())) {
      throw new HarnessError('UNAVAILABLE', 'agent mutation admission is closed', 503, true);
    }
    if (workspace.ownerId !== ownerId || workspace.status !== 'ACTIVE' || workspace.expiresAt <= this.now()) {
      throw new HarnessError('NOT_FOUND', 'workspace was not found', 404, false);
    }
    if (!this.hostsAgents(workspace)) {
      throw new HarnessError('CONFLICT', 'agents require a network-disabled workspace; open a separate workspace with networkProfile "network-none"', 409, false);
    }
    const dependencyBootstrap = (input.dependencyBootstrap as AgentDependencyBootstrap | undefined) ?? 'auto';
    // A network-disabled workspace has no egress, so an install it cannot perform is refused, never skipped.
    if (workspace.networkProfile === 'network-none' && dependencyBootstrap === 'lockfile') {
      throw new HarnessError('INVALID_INPUT', 'dependencyBootstrap "lockfile" needs a dependency-access workspace; a network-none workspace has no egress to install from', 400, false);
    }
    const continueFrom = input.continueFrom as string | undefined;
    if (continueFrom !== undefined && !this.config.sessionPersistenceEnabled && !this.config.durableRuntimeEnabled) {
      throw new HarnessError('NOT_SUPPORTED', 'continueFrom needs agent session persistence, which is off on this instance', 400, false);
    }
    const runtime = this.spawnRuntime(ownerId, workspace.id, continueFrom, input.runtime as AgentRuntimeKind | undefined);
    const tools = AgentProxyOperationSchema.array().parse(input.proxyOperations);
    // Conformance needs only the engine's declared actions, so it runs before any egress proxy,
    // gateway sync or probe: a refused spawn starts and syncs nothing. A kind with no adapter is
    // refused by the registry's admission below.
    const declared = this.engines.find(runtime);
    if (declared) this.engines.conform(declared, tools);
    // A native login is admitted before anything else is checked or reserved: the owner's flag
    // first, then the caller's own connection, then the attested egress path. A refusal here
    // creates no row, lease, network or container.
    const accountConnectionId = input.accountConnectionId as string | undefined;
    let nativeLogin: { connectionId: string } | undefined;
    const accountAdmission = this.dependencies.accountAdmission?.admissionEnabled === true ? this.dependencies.accountAdmission : undefined;
    // With account admission on, the account is admitted after the engine and the profile (below).
    if (accountConnectionId !== undefined && accountAdmission === undefined) {
      const port = this.dependencies.nativeLogin;
      if (!port) throw nativeLoginDisabled();
      port.assertEnabled(runtime);
      port.homeForRun(ownerId, accountConnectionId, runtime);
      await port.ensureEgress();
      nativeLogin = { connectionId: accountConnectionId };
    }
    const { adapter: engine, probe: engineProbe } = await this.engines.admitReadyProbe(runtime);
    if (continueFrom !== undefined && !engine.capabilities.continuable) {
      throw new HarnessError('NOT_SUPPORTED', 'continueFrom needs agent session persistence, which is off on this instance', 400, false);
    }
    // A lineage a previous engine release wrote may be sealed; its files stay as that release left them.
    // A retry of a continuation accepted before the upgrade is left to the reservation, which
    // replays the agent it created (or refuses a different payload) instead of refusing the lineage.
    if (continueFrom !== undefined
      && !this.repository.findByIdempotency(ownerId, workspace.id, input.idempotencyKey as string)
      && await engine.isLineageSealed(this.repository.lineageRoot(continueFrom))) {
      throw sealedLineageError();
    }
    const requestedProfileId = input.profileId as string | undefined;
    const profile = continueFrom !== undefined
      ? this.continuationProfile(ownerId, workspace.id, continueFrom, requestedProfileId)
      : requestedProfileId !== undefined ? this.profile(requestedProfileId, ownerId) : this.defaultProfile(ownerId);
    const dashboardManaged = this.modelProfiles !== undefined
      && (profile.id.startsWith('rev_') || this.config.profiles.every((p) => p.id !== profile.id));
    if (dashboardManaged) await this.ensureGatewaySynced();
    // Account admission (ADR 0016 section 4) runs after the runtime registry admitted the engine and
    // before anything is reserved. It only evaluates; the reservation transaction below commits it.
    let admittedAccount: AccountAdmission | undefined;
    if (accountConnectionId !== undefined && accountAdmission !== undefined) {
      admittedAccount = accountAdmission.admission.admit({
        principalId: ownerId,
        runtimeKind: runtime,
        target: { kind: 'connection', connectionId: accountConnectionId },
        projectId: accountAdmission.projectOfWorkspace(ownerId, workspace.id),
        profileCredentialId: this.profileCredentialId(ownerId, profile.id),
        profileModel: profile.model
      });
      if (admittedAccount.connection.authMode === 'native-subscription') {
        const port = this.dependencies.nativeLogin;
        if (!port) throw nativeLoginDisabled();
        port.assertEnabled(runtime);
        port.homeForRun(ownerId, accountConnectionId, runtime);
        await port.ensureEgress();
        nativeLogin = { connectionId: accountConnectionId };
      }
    }
    const modelApi = modelApiForMode(profile.apiMode);
    // A native-login run talks to its provider directly, never through the Model Gateway, so the
    // profile names only its model; its token and cost caps are not enforced by the gateway.
    if (nativeLogin === undefined && engine.capabilities.modelApis !== undefined && !engine.capabilities.modelApis.includes(modelApi)) {
      throw new HarnessError('NOT_SUPPORTED', `the ${runtime} agent runtime cannot use model profile ${profile.id}: it speaks ${engine.capabilities.modelApis.join(', ') || 'no Model Gateway API'} and the profile uses ${modelApi}`, 400, false);
    }
    if (tools.some((operation) => !profile.maxProxyOperations.includes(operation))) {
      throw new HarnessError('INVALID_INPUT', 'requested proxy operation exceeds the selected profile');
    }
    // A preset spawn is admitted against the owner's policy in the reservation transaction below, and its
    // brokered tools are then decided action by action; without a preset nothing changes.
    const requestedPreset = input.preset as CapabilityPreset | undefined;
    const admitPreset = this.dependencies.admitPresetSpawn;
    if (requestedPreset !== undefined && !admitPreset) {
      throw new HarnessError('FORBIDDEN', 'capability presets are not available on this instance', 403, false);
    }
    const ship = input.ship as CodingShipAction | undefined;
    if (ship !== undefined && (requestedPreset === undefined || !presetWithin('ship-pr', requestedPreset))) {
      throw new HarnessError('FORBIDDEN', 'ship needs preset ship-pr or full-autonomy', 403, false);
    }
    const remediate = input.remediate as CodingRemediateAction | undefined;
    if (remediate !== undefined && ship !== undefined) {
      throw new HarnessError('INVALID_INPUT', 'ship and remediate are mutually exclusive: a remediation run updates the pull request of an earlier ship run');
    }
    if (remediate !== undefined && (requestedPreset === undefined || !presetWithin('ship-pr', requestedPreset))) {
      throw new HarnessError('FORBIDDEN', 'remediate needs preset ship-pr or full-autonomy', 403, false);
    }
    const budget: AgentBudget = {
      ttlSeconds: input.ttlSeconds as number,
      maxOutputBytes: input.maxOutputBytes as number,
      maxInputTokens: input.maxInputTokens as number,
      maxOutputTokens: input.maxOutputTokens as number,
      maxCostMicros: input.maxCostMicros as number
    };
    if (budget.maxInputTokens > profile.maxInputTokens
      || budget.maxOutputTokens > profile.maxOutputTokens
      || budget.maxCostMicros > profile.maxCostMicros) {
      throw new HarnessError('INVALID_INPUT', 'requested budget exceeds the selected profile');
    }
    const missionPlan = this.planMissionSpawn(ownerId, workspace.id, input, tools, budget, requestedPreset, ship, continueFrom);
    // A mission child that names no preset runs under its parent's, so it is never governed less.
    const preset = missionPlan?.kind === 'member' ? missionPlan.preset : requestedPreset;
    if (preset !== undefined && !admitPreset) {
      throw new HarnessError('FORBIDDEN', 'capability presets are not available on this instance', 403, false);
    }
    const projectRecipes = options.projectRecipes;
    if (projectRecipes !== undefined && preset === undefined) {
      throw new HarnessError('INVALID_INPUT', 'project recipes apply to a preset agent', 400, false);
    }
    if (options.resume === undefined && preset === undefined && tools.some((operation) => BROKERED_ONLY.has(operation)) && this.dependencies.permitsBrokeredOperations?.(ownerId, workspace.id) !== true) {
      throw new HarnessError('FORBIDDEN', `${BROKERED_ONLY_PROXY_OPERATIONS.join(', ')} are available only to a coding workflow agent`, 403, false);
    }
    const prompt = input.prompt as string;
    if (Buffer.byteLength(prompt, 'utf8') > this.config.limits.maxPromptBytes) {
      throw new HarnessError('LIMIT_EXCEEDED', 'agent prompt exceeds the configured byte limit', 413, false);
    }
    // What a managed CLI run runs on (ADR 0015 decision 7), checked before anything is reserved and
    // written in the reservation transaction, so no run of a managed CLI exists without its record.
    let runRecord: AgentRunRecord | undefined;
    // An engine that drives a separately installed CLI reports its manifest adapter revision.
    if (engine.capabilities.adapterRevision !== undefined) {
      const parsed = AgentRunRecordSchema.safeParse({
        runtime,
        cliVersion: engineProbe.version,
        adapterRevision: engine.capabilities.adapterRevision,
        credentialMode: nativeLogin ? 'native-subscription' : 'api-key',
        connectionRef: nativeLogin?.connectionId ?? null
      });
      if (!parsed.success) throw new HarnessError('UNAVAILABLE', `the ${runtime} agent runtime did not report its CLI version and adapter revision`, 503, true);
      runRecord = parsed.data;
    }
    const now = this.now();
    const agentId = `agent_${randomBytes(24).toString('base64url')}`;
    const suffix = createHash('sha256').update(agentId).digest('hex').slice(0, 20);
    const payloadHash = digest({ ...input, workspaceId: workspace.id, proxyOperations: tools });
    const gatewayLeaseId = `lease_${randomBytes(24).toString('base64url')}`;
    let crossings: ModelSpendThresholdCrossing[] = [];
    const reservation = this.repository.reserveSpawn({
      id: agentId,
      ownerId,
      workspaceId: workspace.id,
      workspaceGeneration: workspace.generation,
      ...(input.parentAgentId ? { parentAgentId: input.parentAgentId as string } : {}),
      idempotencyKey: input.idempotencyKey as string,
      payloadHash,
      promptHash: digest(prompt),
      profileId: profile.id,
      proxyOperations: tools,
      budget,
      containerName: `ch-agent-${suffix}`,
      networkName: `ch-agent-net-${suffix}`,
      gatewayLeaseId,
      runtimeEpoch: this.epoch,
      runtime,
      now,
      // A mission member never outlives its mission's deadline.
      expiresAt: Math.min(workspace.expiresAt, now + budget.ttlSeconds * 1_000,
        missionPlan?.kind === 'member' ? missionPlan.deadlineAt : missionPlan?.kind === 'root' ? now + missionPlan.mission.budget.maxDurationSeconds * 1_000 : Infinity),
      ...(missionPlan?.kind === 'member' && options.remediationOf !== undefined ? { admitSucceededParent: true } : {}),
      // An engine with its own session store always records its lineage, which names that store; an
      // engine that is never continued records no session, so none is reported continuable.
      ...((this.config.sessionPersistenceEnabled && engine.capabilities.continuable) || engine.capabilities.sessionHost === 'runtime-store' ? {
        session: continueFrom === undefined ? {} : {
          continuedFrom: continueFrom,
          admitContinuation: (predecessor: AgentRecord, log: { bytes: number; messageCount: number }) => {
            try {
              this.profile(predecessor.profileId, ownerId);
            } catch {
              throw new HarnessError('CONFLICT', 'the model profile of the agent to continue is no longer enabled', 409, false);
            }
            // The replayed log and the prompt travel in one start record, so a continuation that
            // cannot fit is refused here instead of failing at launch.
            if (startRecordHeadroom(log, prompt) < 0) {
              throw new HarnessError(
                'LIMIT_EXCEEDED',
                'the continued session and prompt exceed the agent start record limit; shorten the prompt or start a fresh agent',
                413,
                false
              );
            }
          }
        }
      } : {}),
      // The run's whole cost cap is reserved against every applicable spend policy. The gateway
      // still enforces the cap itself; a policy only bounds how many caps may be outstanding.
      lookupSpendLineageRoot: (leaseId: string) => this.spendLedger.find(leaseId)?.lineageRootId ?? null,
      admit: ({ lineageRootId }) => {
        // The account is committed first: a grant revision, pool generation or capacity that changed
        // since evaluation refuses here and rolls the whole reservation back, so no lease is left.
        if (admittedAccount !== undefined) accountAdmission?.admission.commit(admittedAccount, { ownerId, workspaceId: workspace.id, agentId });
        // A new agent row is always generation 1.
        if (runRecord) this.repository.recordRun({ ownerId, workspaceId: workspace.id, agentId, generation: 1, record: runRecord, now });
        const resume = options.resume;
        if (resume !== undefined) {
          const { predecessor } = resume;
          if (this.dependencies.approvalPark?.resumeRun(ownerId, workspace.id, predecessor.id, predecessor.generation, agentId, 1) !== true) {
            throw new HarnessError('CONFLICT', 'the parked agent\'s run no longer waits for this approval', 409, false);
          }
        }
        // The mission pool goes first: a spawn it refuses never reaches the policy or the spend ledger.
        const reservation = { costMicros: budget.maxCostMicros, inputTokens: budget.maxInputTokens, outputTokens: budget.maxOutputTokens };
        if (missionPlan?.kind === 'root') {
          this.missions.openMission({
            rootAgentId: agentId, ownerId, workspaceId: workspace.id, budget: missionPlan.mission.budget,
            definitionOfDone: missionPlan.mission.definitionOfDone, reservation, now
          });
        } else if (missionPlan?.kind === 'member') {
          this.missions.reserveMember({
            rootAgentId: missionPlan.rootAgentId, agentId, ownerId, workspaceId: workspace.id, isRoot: false,
            isolation: missionPlan.isolation, reservation, now,
            ...(options.worktreeBase !== undefined ? { worktreeBase: options.worktreeBase } : {})
          });
          // The attempt is counted in the same transaction as the child, so a restart cannot lose it.
          if (options.remediationOf !== undefined) this.missions.recordRemediation(options.remediationOf, missionPlan.rootAgentId, agentId);
        }
        if (preset !== undefined && admitPreset) {
          admitPreset({
            ownerId, workspaceId: workspace.id, workspaceGeneration: workspace.generation, agentId, agentGeneration: 1, preset,
            ...(ship ? { ship } : {}), ...(remediate ? { remediate } : {}), ...(projectRecipes ? { recipes: projectRecipes } : {}),
            ...(missionPlan?.kind === 'member' && missionPlan.parentRecipes !== undefined ? { parentRecipes: missionPlan.parentRecipes } : {})
          });
        }
        crossings = this.spendLedger.admit({
          leaseId: gatewayLeaseId,
          principalId: ownerId,
          profileKey: profile.spendProfileKey,
          revisionId: profile.revisionId,
          agentId,
          lineageRootId,
          ...(this.config.limits.maxCostMicrosPerLineage !== undefined
            ? { lineageLimitMicros: this.config.limits.maxCostMicrosPerLineage }
            : {}),
          workspaceId: workspace.id,
          reservedMicros: budget.maxCostMicros,
          now
        });
      }
    });
    this.spendLedger.reportThresholds(crossings);
    if (reservation.replayed) {
      return success('Agent spawn replayed', spawnData(reservation.record, true));
    }

    const parentAgentId = reservation.record.parentAgentId;
    this.traced(reservation.record, (traces) => traces.begin({
      agentId: reservation.record.id,
      generation: reservation.record.generation,
      principalId: ownerId,
      workspaceId: workspace.id,
      parent: parentAgentId
        ? { agentId: parentAgentId, generation: this.repository.findAgent(ownerId, workspace.id, parentAgentId)?.generation ?? 1 }
        : null,
      profileId: profile.spendProfileKey.replace(/^(?:profile|static):/u, ''),
      profileRevisionId: profile.revisionId,
      workflowId: this.dependencies.workflowFor?.(ownerId, workspace.id, reservation.record.id) ?? null,
      at: now
    }));
    this.traced(reservation.record, (traces) => traces.budget(traceKey(reservation.record), {
      phase: 'reserve', reservedCostMicros: budget.maxCostMicros, at: now
    }));
    const repositoryContext = (input.repositoryContext as AgentRepositoryContext | undefined) ?? DEFAULT_AGENT_GUIDANCE_PROFILE;
    const guidanceRepositoryId = typeof input.repositoryId === 'string' ? input.repositoryId : undefined;
    const bootstrapAbort = new AbortController();
    this.launchAborts.set(reservation.record.id, bootstrapAbort);
    const launch = this.launch(reservation.record, prompt, profile, repositoryContext, dashboardManaged, guidanceRepositoryId,
      workspace.networkProfile === 'dependency-access' ? { mode: dependencyBootstrap, signal: bootstrapAbort.signal } : undefined,
      nativeLogin)
      .finally(() => {
        this.launches.delete(reservation.record.id);
        this.launchAborts.delete(reservation.record.id);
      });
    this.launches.set(reservation.record.id, launch);
    void launch.catch(() => undefined);
    return success('Agent spawn accepted', spawnData(reservation.record, false));
  }

  /**
   * Decides how a spawn joins a mission, before the reservation transaction (which rechecks the pool).
   * A mission is opened only on a root; a child of any mission member joins that mission and is
   * narrowed to its parent: no proxy operation, budget, TTL, or preset beyond the parent's. A mission
   * agent never continues another session and never ships on its own, since agent_verify alone decides
   * the mission's outcome.
   */
  private planMissionSpawn(
    ownerId: string,
    workspaceId: string,
    input: Record<string, unknown>,
    tools: readonly AgentProxyOperation[],
    budget: AgentBudget,
    preset: CapabilityPreset | undefined,
    ship: CodingShipAction | undefined,
    continueFrom: string | undefined
  ): { kind: 'root'; mission: AgentMissionSpawn }
    | {
      kind: 'member'; rootAgentId: string; isolation: AgentIsolation; deadlineAt: number; preset: CapabilityPreset | undefined;
      parentRecipes: AdmittedProjectRecipe[] | undefined;
    }
    | undefined {
    const mission = input.mission as AgentMissionSpawn | undefined;
    const isolation = input.isolation as AgentIsolation | undefined;
    const parentAgentId = input.parentAgentId as string | undefined;
    const parentMember = parentAgentId === undefined ? undefined : this.missions.member(parentAgentId);
    if (mission === undefined && parentMember === undefined) {
      if (isolation === 'worktree') {
        throw new HarnessError('INVALID_INPUT', 'isolation "worktree" needs a parentAgentId that belongs to a mission', 400, false);
      }
      return undefined;
    }
    if (!this.config.autonomyEnabled) {
      throw new HarnessError('NOT_SUPPORTED', 'missions need AGENT_AUTONOMY_ENABLED, which is off on this instance', 400, false);
    }
    if (continueFrom !== undefined) {
      throw new HarnessError('INVALID_INPUT', 'a mission agent cannot continue another session; spawn a fresh mission member', 400, false);
    }
    if (ship !== undefined) {
      throw new HarnessError('INVALID_INPUT', 'ship is not available to a mission agent; agent_verify decides the mission outcome', 400, false);
    }
    if (input.remediate !== undefined) {
      throw new HarnessError('INVALID_INPUT', 'remediate is not available to a mission agent; agent_verify decides the mission outcome', 400, false);
    }
    if (mission !== undefined) {
      if (parentAgentId !== undefined) {
        throw new HarnessError('INVALID_INPUT', 'mission is accepted only on a root agent, without parentAgentId', 400, false);
      }
      if (isolation === 'worktree') {
        throw new HarnessError('INVALID_INPUT', 'a mission root works in the workspace checkout; isolation "worktree" is for its children', 400, false);
      }
      return { kind: 'root', mission };
    }
    const member = parentMember as AgentMissionMember;
    const root = this.missions.mission(member.rootAgentId);
    if (!root || root.ownerId !== ownerId || root.workspaceId !== workspaceId) {
      throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
    }
    if (root.state !== 'OPEN') throw new HarnessError('CONFLICT', 'the mission is closed; no further agent may join it', 409, false);
    if (root.deadlineAt <= this.now()) throw new HarnessError('LIMIT_EXCEEDED', 'the mission deadline has passed', 429, false);
    const parent = this.repository.findAgent(ownerId, workspaceId, parentAgentId as string);
    if (!parent) throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
    if (tools.some((operation) => !parent.proxyOperations.includes(operation))) {
      throw new HarnessError('FORBIDDEN', 'a mission child cannot be granted a proxy operation its parent lacks', 403, false);
    }
    if (budget.maxInputTokens > parent.budget.maxInputTokens
      || budget.maxOutputTokens > parent.budget.maxOutputTokens
      || budget.maxCostMicros > parent.budget.maxCostMicros
      || budget.maxOutputBytes > parent.budget.maxOutputBytes
      || budget.ttlSeconds > parent.budget.ttlSeconds) {
      throw new HarnessError('FORBIDDEN', 'a mission child budget cannot exceed its parent agent budget', 403, false);
    }
    const parentPreset = this.dependencies.governedRunFor?.(ownerId, workspaceId, parent.id, parent.generation)?.preset;
    if (preset !== undefined && (parentPreset === undefined || !presetWithin(preset, parentPreset))) {
      throw new HarnessError('FORBIDDEN', 'a mission child capability preset cannot exceed its parent agent preset', 403, false);
    }
    if (isolation === 'worktree' && !this.dependencies.missionGit) {
      throw new HarnessError('NOT_SUPPORTED', 'mission worktrees are not available on this instance', 400, false);
    }
    // A parent admitted with a project recipe restriction passes it on, so a child never runs a recipe
    // without asking that its parent would have had to ask for. A parent whose preset admission cannot be
    // read, or whose governed run and admission disagree, refuses the child: it would otherwise spawn
    // ungoverned (no preset to inherit) or unrestricted (no recipes to inherit).
    const parentRecipes = this.parentRecipesFor(ownerId, workspaceId, parent, parentPreset);
    return {
      kind: 'member', rootAgentId: root.rootAgentId, isolation: isolation ?? 'shared', deadlineAt: root.deadlineAt,
      // Without its own preset the child inherits its parent's, so its edits still pass the policy gate.
      preset: preset ?? parentPreset,
      parentRecipes
    };
  }

  /**
   * Places the workspace's applicable repository guidance before the caller's task. Guidance gets at
   * most a quarter of the agent's input-token budget (about four bytes per token), capped by the
   * composer's absolute bound. What was injected, skipped, or truncated is recorded as a bounded
   * `repository_context` log event that carries paths and digests but never document content.
   */
  private async bootstrapPrompt(
    record: AgentRecord,
    prompt: string,
    repositoryContext: AgentRepositoryContext,
    session?: { bytes: number; messages: unknown[] },
    repositoryId?: string
  ): Promise<string> {
    if (repositoryContext === 'none') return prompt;
    // Only awaited when a knowledge source is wired, so admission without one keeps its timing.
    if (this.dependencies.projectKnowledge) prompt = await this.withProjectKnowledge(record, prompt, session, repositoryId);
    if (!this.dependencies.repositoryGuidance) return prompt;
    let resolved: Awaited<ReturnType<AgentRepositoryGuidance>>;
    try {
      resolved = await this.dependencies.repositoryGuidance({
        ownerId: record.ownerId,
        workspaceId: record.workspaceId,
        workspaceGeneration: record.workspaceGeneration,
        ...(repositoryId ? { repositoryId } : {})
      });
    } catch (error) {
      const reason = error instanceof HarnessError ? error.message : 'repository guidance could not be scanned';
      throw new HarnessError('UNAVAILABLE', `agent bootstrap failed: ${reason}; retry, or spawn with repositoryContext "none"`, 503, true);
    }
    const promptBytes = Buffer.byteLength(prompt, 'utf8');
    const composed = composeAgentBootstrapPrompt({
      snapshot: resolved.snapshot,
      profile: repositoryContext,
      prompt,
      // The gateway reserves one input token per request-body byte and every model turn re-sends the
      // first message, so guidance and task together take at most a quarter of the input budget,
      // and never pass the runtime's start-record prompt bound once the block framing is added.
      // A replayed session shares the start record, so guidance also gets only the room it leaves,
      // divided by the worst-case JSON escaping expansion.
      budgetBytes: Math.max(0, Math.min(
        Math.floor(record.budget.maxInputTokens / 4) - promptBytes,
        AGENT_START_PROMPT_MAX_BYTES - promptBytes - 1_024,
        session ? Math.floor(startRecordHeadroom({ bytes: session.bytes, messageCount: session.messages.length }, prompt) / 6) : Infinity
      ))
    });
    const answeredBy = resolved.repositoryId ?? repositoryId;
    const event = { ...composed.report, snapshotReused: resolved.reused, ...(answeredBy ? { repositoryId: answeredBy } : {}) };
    // The report is charged to the caller's output bytes like any log event, so it is kept to a
    // quarter of that budget and is dropped rather than ending the agent when it cannot fit.
    const eventLimit = Math.min(this.config.limits.maxLogEventBytes, Math.floor(record.budget.maxOutputBytes / 4));
    let serialized = JSON.stringify(event);
    if (Buffer.byteLength(serialized, 'utf8') > eventLimit) {
      serialized = JSON.stringify({ ...event, injected: event.injected.length, skipped: event.skipped.length, listsOmitted: true });
    }
    if (Buffer.byteLength(serialized, 'utf8') <= eventLimit) {
      try {
        this.repository.appendLog(record.ownerId, record.workspaceId, record.id, record.generation, 'repository_context', serialized, this.now());
      } catch (error) {
        if (!(error instanceof HarnessError && error.code === 'LIMIT_EXCEEDED')) throw error;
      }
    }
    return composed.prompt;
  }

  /**
   * Places the project's knowledge block before the task. It gets at most half of the room the
   * guidance budget leaves for the task (so guidance keeps the rest), capped by the project's own
   * byte limit. A `project_knowledge` log event records item ids, kinds, scopes and digests only.
   */
  private async withProjectKnowledge(record: AgentRecord, prompt: string, session?: { bytes: number; messages: unknown[] }, repositoryId?: string): Promise<string> {
    if (!this.dependencies.projectKnowledge) return prompt;
    const promptBytes = Buffer.byteLength(prompt, 'utf8');
    const room = Math.max(0, Math.floor(Math.min(
      Math.floor(record.budget.maxInputTokens / 4) - promptBytes,
      AGENT_START_PROMPT_MAX_BYTES - promptBytes - 2_048,
      session ? Math.floor(startRecordHeadroom({ bytes: session.bytes, messageCount: session.messages.length }, prompt) / 6) : Infinity
    ) / 2));
    // The task is offered for relevance ranking; the block keeps its bound whatever the order. A
    // cancelled spawn aborts this signal, so it makes no ranking call.
    const signal = this.launchAborts.get(record.id)?.signal;
    const block = await this.dependencies.projectKnowledge({
      ownerId: record.ownerId,
      workspaceId: record.workspaceId,
      ...(repositoryId ? { repositoryId } : {}),
      maxBytes: room,
      task: prompt,
      ...(signal ? { signal } : {})
    });
    if (!block) return prompt;
    const eventLimit = Math.min(this.config.limits.maxLogEventBytes, Math.floor(record.budget.maxOutputBytes / 4));
    let serialized = JSON.stringify(block.report);
    if (Buffer.byteLength(serialized, 'utf8') > eventLimit) {
      const { projectId, skipped, bytes, order, decisionId, orderFallback } = block.report;
      serialized = JSON.stringify({ projectId, injected: block.report.injected.length, skipped, bytes, order, decisionId, orderFallback, listsOmitted: true });
    }
    if (Buffer.byteLength(serialized, 'utf8') <= eventLimit) {
      try {
        this.repository.appendLog(record.ownerId, record.workspaceId, record.id, record.generation, 'project_knowledge', serialized, this.now());
      } catch (error) {
        if (!(error instanceof HarnessError && error.code === 'LIMIT_EXCEEDED')) throw error;
      }
    }
    return `${block.text}${prompt}`;
  }

  private async launch(
    record: AgentRecord,
    prompt: string,
    profile: PricedAgentModelProfile,
    repositoryContext: AgentRepositoryContext,
    reconcileGateway: boolean,
    guidanceRepositoryId?: string,
    bootstrap?: { mode: AgentDependencyBootstrap; signal: AbortSignal },
    nativeLogin?: { connectionId: string }
  ): Promise<void> {
    const spec = this.launchSpec(record);
    let leaseMayExist = false;
    let runSession: AgentRuntimeSession | undefined;
    try {
      if (this.epoch !== this.repository.currentEpoch(this.store.instanceId())) {
        throw new HarnessError('CONFLICT', 'agent launch lost its runtime epoch fence', 409, true);
      }
      if (reconcileGateway) {
        // The revision was resolved before the agent row existed, so a snapshot built in that gap
        // (a profile edit's push) may omit it, and the gateway replaces its set with each snapshot.
        // Every snapshot built from now on includes the revision; reconcile once before the lease.
        await this.ensureGatewaySynced();
      }
      // A cancel that landed while this launch waited owns the cleanup; it waits for this launch,
      // so stop before any lease or container exists.
      if (!this.stillSpawning(record)) return;
      // A persisting agent always receives its log, empty for a fresh one, and it is verified
      // before any lease exists so a corrupted log costs nothing.
      const sessionLog = this.engines.find(record.runtime)?.capabilities.sessionHost === 'runner-log' && this.repository.findSession(record.id)
        ? this.repository.loadSessionLog(record.id, record.generation)
        : undefined;
      // Guidance is composed before any lease or container exists, so an agent never starts its
      // first turn without the repository's applicable guidance, and a failed scan costs nothing.
      const initialPrompt = await this.bootstrapPrompt(record, prompt, repositoryContext, sessionLog, guidanceRepositoryId);
      if (!this.stillSpawning(record)) return;
      // Dependencies are installed and the network-disabled tool sandbox is ready before any lease or
      // container exists, so a failed install or an unattested egress path costs nothing.
      if (bootstrap) {
        await this.prepareDependencies(record, bootstrap);
        if (!this.stillSpawning(record)) return;
      }
      // A worktree member's linked worktree exists before any lease or container, so its first tool
      // call is already confined and a failed checkout costs nothing.
      // Only a worktree member awaits here, so every other spawn keeps its launch timing.
      if (this.missions.member(record.id)?.worktree) {
        await this.prepareMissionWorktree(record);
        if (!this.stillSpawning(record)) return;
      }
      // The engine session is opened before any lease exists: for the durable engine this claims
      // the lineage's session store, so a run that cannot own it costs nothing.
      runSession = await this.engines.get(record.runtime).open({
        agentId: record.id,
        lineageRootId: this.repository.lineageRoot(record.id),
        epoch: this.epoch,
        depth: this.repository.lineageDepth(record.id),
        resume: this.durableResume(record),
        sessionLog,
        sessionBudget: (addedBytes) => this.repository.exceededSessionBudget(record.ownerId, record.workspaceId, addedBytes)
      });
      const session = runSession;
      if (!this.stillSpawning(record)) {
        await session.seal();
        return;
      }
      // An admitted account is re-checked at launch, so a revoked grant, connection or sign-out since
      // the spawn stops the run here, before any lease or container.
      this.dependencies.accountAdmission?.admission.assertStillUsable(record.ownerId, record.id);
      if (nativeLogin !== undefined) {
        // Resolved again at launch, so a revocation or sign-out since the spawn stops the run here,
        // before any lease or container; the home goes into this agent's container only.
        const port = this.dependencies.nativeLogin;
        if (!port) throw nativeLoginDisabled();
        port.assertEnabled(record.runtime);
        const home = port.homeForRun(record.ownerId, nativeLogin.connectionId, record.runtime);
        await port.ensureEgress();
        spec.nativeLogin = { runtime: home.runtime, homePath: home.homePath };
        if (!this.stillSpawning(record)) {
          await session.seal();
          return;
        }
      }
      // From here the lease may exist in the gateway, so an unsettled row is charged its whole cap.
      leaseMayExist = true;
      this.spendLedger.markIssuing(record.gatewayLeaseId);
      let grant: Awaited<ReturnType<AgentGatewayControl['issue']>>;
      const issueStartedAt = this.now();
      try {
        grant = await this.gateway.issue({
          leaseId: record.gatewayLeaseId,
          agentId: record.id,
          profileId: record.profileId,
          ttlMs: Math.max(1_000, record.expiresAt - this.now()),
          maxInputTokens: record.budget.maxInputTokens,
          maxOutputTokens: record.budget.maxOutputTokens,
          maxCostMicros: record.budget.maxCostMicros
        });
      } catch (error) {
        // An explicit refusal means no lease exists; any other failure may have issued one.
        const refused = isDefiniteIssueRefusal(error);
        this.traced(record, (traces) => traces.budget(traceKey(record), {
          phase: 'lease_issue', outcome: refused ? 'refused' : 'unknown', startedAt: issueStartedAt, endedAt: this.now()
        }));
        if (refused) this.spendLedger.releaseRefusedIssue(record.gatewayLeaseId, this.now());
        throw error;
      }
      this.traced(record, (traces) => traces.budget(traceKey(record), {
        phase: 'lease_issue', outcome: 'issued', startedAt: issueStartedAt, endedAt: this.now()
      }));
      if (grant.gatewayBootId !== undefined) this.spendLedger.recordGatewayBoot(record.gatewayLeaseId, grant.gatewayBootId);
      const runtime = await this.launcher.launch(spec);
      const lease = grant.lease;
      const contextRef: { current?: RuntimeContext } = {};
      const channel = new AgentProtocolChannel(
        runtime.process.stdin,
        runtime.process.stdout,
        runtime.process.stderr,
        async (output) => {
          if (!contextRef.current) throw new Error('agent runtime emitted output before initialization');
          await this.onRecord(contextRef.current, output);
        },
        async (content) => { this.appendLogOrLimit(record, 'stderr', content); },
        (error) => { void this.interrupt(record, error.message); },
        this.engines.find(record.runtime)?.capabilities.sessionHost === 'runtime-store'
          ? async (request) => {
            if (!contextRef.current) throw new Error('agent runtime emitted output before initialization');
            await this.onStorage(contextRef.current, request);
          }
          : undefined
      );
      const context: RuntimeContext = {
        record, process: runtime, channel, lease, session, proxy: new Map(),
        lastUsage: { input: 0, output: 0, costMicros: 0, wallAt: this.now() }, terminalSeen: false,
        usageRecords: 0,
        usageRecordsExceeded: false,
        messageChain: Promise.resolve(),
      sentCommands: new Set(),
        pendingMessages: 0,
        pendingMessageBytes: 0,
        stuckLoop: new StuckLoopGuard(this.config.limits.stuckLoopSteerAfter, this.config.limits.stuckLoopStopAfter),
        supervision: new SupervisionTracker()
      };
      contextRef.current = context;
      this.runtimes.set(record.id, context);
      const running = this.repository.transitionStatus({
        ownerId: record.ownerId,
        workspaceId: record.workspaceId,
        agentId: record.id,
        generation: record.generation,
        runtimeEpoch: this.epoch,
        expectedStatuses: ['SPAWNING'],
        status: 'RUNNING',
        now: this.now()
      });
      if (!running) throw new HarnessError('CONFLICT', 'agent launch lost its lifecycle fence', 409, true);
      context.record = running;
      const deadlineMs = Math.max(1_000, running.expiresAt - this.now());
      context.deadline = setTimeout(() => {
        // `cleanup` rethrows so a durable retry can be scheduled, and the timer has no caller to
        // observe that rejection. Swallow it here; the retry row and the audit trail carry the failure.
        void this.cancelOne(running, 'agent TTL expired', 'TIMED_OUT').catch(() => undefined);
      }, deadlineMs);
      context.deadline.unref();
      // A coding continuation learns what became of the tool calls its predecessor left unanswered
      // before its first turn, so it never issues an applied mutation again under a new tool call
      // ID. The durable engine reruns its interrupted calls under their first request IDs when it
      // resumes, and the ledger settles those repeats, so it gets none.
      // A cancel that lands meanwhile closes the channel, so the send below fails into failLaunch,
      // which leaves the cancel's cleanup in charge.
      const toolOutcomes = sessionLog ? await this.danglingToolOutcomes(context, sessionLog.messages) : [];
      await session.startRun(channel, this.startRecord(running, initialPrompt, profile, lease, session, toolOutcomes));
      void runtime.exited.then(({ code }) => {
        if (!context.terminalSeen) void this.interrupt(running, `agent runtime exited before terminal record (${code ?? 'signal'})`);
      }).catch((error: unknown) => { void this.interrupt(running, error instanceof Error ? error.message : 'agent runtime failed'); });
    } catch (error) {
      if (!leaseMayExist) {
        // No lease can exist, so the reservation is released at zero now instead of waiting for a
        // cleanup that may need the same unreachable gateway. A failure here leaves the row open for
        // the cleanup retry or the spend sweep, and must not keep the agent from ending.
        try {
          this.spendLedger.settle(record.gatewayLeaseId, undefined, this.now());
        } catch {
          // The open row is settled later; ending the agent below matters more.
        }
      }
      // Without a runtime context no cleanup will release the engine session, so it is released here.
      if (runSession && !this.runtimes.has(record.id)) await runSession.seal().catch(() => undefined);
      await this.failLaunch(record, error instanceof Error ? error.message : 'agent launch failed');
    }
  }

  /**
   * The engine of a new agent. A continuation runs on its predecessor's engine: an omitted runtime
   * inherits it, and a different one is refused.
   */
  private spawnRuntime(ownerId: string, workspaceId: string, continueFrom: string | undefined, requested: AgentRuntimeKind | undefined): AgentRuntimeKind {
    if (continueFrom === undefined) return requested ?? this.engines.defaultKind;
    const predecessor = this.repository.findAgent(ownerId, workspaceId, continueFrom);
    if (!predecessor) throw new HarnessError('NOT_FOUND', 'the agent to continue was not found in this workspace', 404, false);
    if (requested !== undefined && requested !== predecessor.runtime) {
      throw new HarnessError('INVALID_INPUT', 'a continuation runs on the agent engine of the agent it continues; omit runtime or pass that engine');
    }
    return predecessor.runtime;
  }

  /**
   * How a durable continuation treats its predecessor's unfinished work. A cancelled predecessor's
   * tasks are cancelled, never continued; only the new prompt runs.
   */
  private durableResume(record: AgentRecord): 'continue' | 'abort' | undefined {
    if (!this.engines.find(record.runtime)?.capabilities.resumesUnfinishedWork) return undefined;
    const predecessorId = this.repository.findSession(record.id)?.continuedFrom;
    if (!predecessorId) return undefined;
    return this.repository.findAgent(record.ownerId, record.workspaceId, predecessorId)?.status === 'CANCELLED' ? 'abort' : 'continue';
  }

  /**
   * Runs one durable-runtime storage request against the run's claim. A store over its size cap or
   * an aggregate session byte budget ends the run as LIMIT_EXCEEDED; the cancel is not awaited, because finishing the run may need
   * further storage requests on this same chain.
   */
  private async onStorage(context: RuntimeContext, request: AgentStorageRequestRecord): Promise<void> {
    const { response, limitExceeded } = await context.session.handleStorage(request);
    if (!context.channel.isClosed) await context.channel.send(response);
    if (limitExceeded) void this.cancelOne(context.record, 'durable agent session exceeded its size limit or a session byte budget', 'LIMIT_EXCEEDED').catch(() => undefined);
  }

  private stillSpawning(record: AgentRecord): boolean {
    return this.repository.findAgent(record.ownerId, record.workspaceId, record.id)?.status === 'SPAWNING';
  }

  /** Whether agents may run on a `dependency-access` workspace, which needs the two-phase bootstrap. */
  hostsDependencyAccessAgents(): boolean {
    return this.dependencies.dependencyBootstrap !== undefined;
  }

  /**
   * Whether agents may run on this workspace: a network-disabled one always, a dependency-access one only
   * when the two-phase bootstrap is wired, because its agents' tools then run in a network-disabled sandbox.
   */
  private hostsAgents(workspace: Pick<WorkspaceRecord, 'networkProfile'>): boolean {
    return workspace.networkProfile === 'network-none'
      || (workspace.networkProfile === 'dependency-access' && this.dependencies.dependencyBootstrap !== undefined);
  }

  /** Runs both bootstrap phases and records what the first did as a bounded `dependency_bootstrap` log event. */
  private async prepareDependencies(record: AgentRecord, bootstrap: { mode: AgentDependencyBootstrap; signal: AbortSignal }): Promise<void> {
    const control = this.dependencies.dependencyBootstrap;
    if (!control) throw new HarnessError('CONFLICT', 'agents require a network-disabled workspace; open a separate workspace with networkProfile "network-none"', 409, false);
    let report: AgentDependencyBootstrapReport;
    try {
      report = await control.prepare({
        ownerId: record.ownerId,
        workspaceId: record.workspaceId,
        workspaceGeneration: record.workspaceGeneration,
        mode: bootstrap.mode,
        reuseInstall: this.repository.listActiveAgents(record.ownerId, record.workspaceId, record.workspaceGeneration)
          .some((agent) => agent.id !== record.id && (agent.status === 'RUNNING' || agent.status === 'CANCELLING')),
        signal: bootstrap.signal
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'dependency bootstrap failed';
      const code = error instanceof HarnessError ? error.code : 'UNAVAILABLE';
      // Only a loose bound here: the stored terminal reason is redacted whole and then cut to 2,000
      // characters, so an earlier cut at that size could leave a secret fragment no rule recognises.
      throw new HarnessError(code, `dependency bootstrap failed: ${reason}`.slice(0, 16_384), error instanceof HarnessError ? error.status : 503, false);
    }
    try {
      this.repository.appendLog(record.ownerId, record.workspaceId, record.id, record.generation, 'dependency_bootstrap',
        JSON.stringify({ mode: bootstrap.mode, ...report }), this.now());
    } catch (error) {
      if (!(error instanceof HarnessError && error.code === 'LIMIT_EXCEEDED')) throw error;
    }
  }

  /**
   * Removes the tool sandbox of a dependency-access workspace once its last active agent has ended, so an
   * idle workspace holds no sandbox container. Best-effort and never awaited: the agent has already ended.
   */
  private releaseIdleSandbox(record: AgentRecord): void {
    const control = this.dependencies.dependencyBootstrap;
    if (!control) return;
    try {
      const stillIdle = () => this.repository.listActiveAgents(record.ownerId, record.workspaceId).length === 0;
      if (!stillIdle()) return;
      // An agent can start while the release awaits, so the release asks again right before it removes.
      void control.release({
        ownerId: record.ownerId, workspaceId: record.workspaceId, workspaceGeneration: record.workspaceGeneration,
        stillIdle: () => { try { return stillIdle(); } catch { return false; } }
      }).catch(() => undefined);
    } catch {
      // A failed lookup keeps the sandbox; workspace close or expiry removes it.
    }
  }

  /** Ends an agent whose launch failed: cancels its descendants, releases its lease, and records it FAILED. */
  private async failLaunch(record: AgentRecord, message: string): Promise<void> {
    const current = this.repository.findAgent(record.ownerId, record.workspaceId, record.id);
    if (!current || current.status === 'CANCELLING' || terminalStatuses.has(current.status)) return;
    const cancelling = this.repository.transitionStatus({
      ownerId: current.ownerId, workspaceId: current.workspaceId, agentId: current.id, generation: current.generation,
      runtimeEpoch: this.epoch,
      expectedStatuses: [current.status], status: 'CANCELLING', now: this.now(), cleanupReason: truncateUtf8(message, AGENT_REASON_MAX_BYTES)
    });
    if (!cancelling) return;
    await this.claimSettlement(record.id, 'FAILED', async (claim) => {
      await this.cancelDescendants(cancelling, message);
      const { decided, runtime } = claim();
      return await this.cleanup(cancelling, runtime, message, decided);
    });
  }
  private status(ownerId: string, workspaceId: string, input: Record<string, unknown>): RunnerResponse {
    const record = this.lookup(ownerId, workspaceId, input);
    if (!('profileId' in record)) return success('Agent status', this.compactedStatus(record));
    return success('Agent status', { ...this.publicStatus(record), commandReceipts: this.commandReceipts(ownerId, record) });
  }

  /** The caller's own recent lifecycle-command receipts for this agent, newest first; a cancel exposes its generation, not its internal key. */
  private commandReceipts(callerId: string, record: AgentRecord) {
    // Scoped by the caller, not the record, so a read never returns another principal's commands.
    return this.repository.recentReceipts(callerId, record.workspaceId, record.id, AGENT_STATUS_COMMAND_RECEIPTS_MAX).map((receipt) => ({
      ...(receipt.mode === 'cancel'
        ? { kind: 'cancel' as const }
        : { kind: 'message' as const, mode: receipt.mode, idempotencyKey: receipt.idempotencyKey }),
      generation: receipt.agentGeneration,
      state: receipt.state,
      createdAt: new Date(receipt.createdAt).toISOString(),
      updatedAt: new Date(receipt.updatedAt).toISOString(),
      reason: receipt.error
    }));
  }

  /** The post-run knowledge suggestion card, present only when this generation produced one. */
  private knowledgeSuggestionField(record: AgentRecord): { knowledgeSuggestion?: ProjectKnowledgeSuggestionCard } {
    if (!terminalStatuses.has(record.status) || !this.dependencies.knowledgeSuggestionCard) return {};
    try {
      const card = this.dependencies.knowledgeSuggestionCard(record.ownerId, record.id, record.generation);
      return card ? { knowledgeSuggestion: card } : {};
    } catch {
      return {};
    }
  }

  /**
   * The runner's verdict on an agent, derived from its persisted terminal state and effect ledger.
   * A successful run is UNVERIFIED: nothing here checks the task's Definition of Done, and the
   * model's own claim never makes it VERIFIED.
   */
  private async result(ownerId: string, workspaceId: string, input: Record<string, unknown>): Promise<RunnerResponse> {
    if (!this.config.autonomyEnabled) {
      throw new HarnessError('NOT_SUPPORTED', 'agent_result needs AGENT_AUTONOMY_ENABLED, which is off on this instance', 400, false);
    }
    const record = this.lookup(ownerId, workspaceId, input);
    if (!('profileId' in record)) {
      // A compacted agent keeps only its terminal status: its effect ledger and uncertainty marker
      // are gone, so not even a SUCCEEDED status shows its effects were settled. The verdict is
      // reported as unavailable rather than inferred from the status.
      return success('Agent result', {
        agentId: record.agentId, workspaceId: record.workspaceId, generation: record.generation, status: record.status,
        ready: true, outcome: null, nextAction: 'NONE',
        terminalReason: null, terminalReasonCode: null, outcomeUnknown: true,
        startedAt: null, terminalAt: null, durationMs: null,
        budget: null, usage: null, lease: null, lineageSpend: null, evidence: null,
        ...(this.config.missionsEnabled ? { latestCheckpoint: null } : {}),
        compacted: true as const
      });
    }
    const terminal = terminalStatuses.has(record.status);
    const { mutations, reads } = this.repository.effectCounts(record.ownerId, record.workspaceId, record.id, record.generation);
    const session = this.sessionStatus(record);
    const member = this.missions.member(record.id);
    const verification = member?.isRoot ? this.missions.latestVerification(record.id) : undefined;
    const baseVerdict = terminal ? agentVerdict(record, mutations, session.session?.continuable === true) : { outcome: null, nextAction: 'WAIT' as const };
    const verdict = terminal && member?.isRoot && baseVerdict.outcome !== null
      ? this.missionVerdict(record, { outcome: baseVerdict.outcome, nextAction: baseVerdict.nextAction }, verification ?? null)
      : baseVerdict;
    const missionSummary = member ? this.missions.summary(member.rootAgentId) : undefined;
    const terminalReasonCode = classifyTerminalReason(record);
    // Only the classifier's generic fallback gains an advisory diagnosis; the code and verdict stay as they are.
    const diagnosis = terminalReasonCode === 'UNCLASSIFIED' && this.dependencies.diagnoseAgentFailure
      ? await this.dependencies.diagnoseAgentFailure(record).catch(() => undefined)
      : undefined;
    return success('Agent result', {
      agentId: record.id,
      workspaceId: record.workspaceId,
      generation: record.generation,
      status: record.status,
      ready: terminal,
      ...verdict,
      terminalReason: record.terminalReason,
      terminalReasonCode,
      // True when the record or the effect ledger leaves a mutation's outcome unknown.
      outcomeUnknown: record.outcomeUnknown || verdict.outcome === 'UNKNOWN_EFFECTS',
      startedAt: record.startedAt === null ? null : new Date(record.startedAt).toISOString(),
      terminalAt: record.terminalAt === null ? null : new Date(record.terminalAt).toISOString(),
      durationMs: record.startedAt === null || record.terminalAt === null ? null : Math.max(0, record.terminalAt - record.startedAt),
      budget: record.budget,
      usage: this.repository.usage(record.ownerId, record.workspaceId, record.id, record.generation),
      lease: this.leaseAccounting(record),
      lineageSpend: this.lineageSpend(record),
      evidence: {
        effects: {
          intent: mutations.INTENT, dispatched: mutations.DISPATCHED, applied: mutations.APPLIED,
          rejected: mutations.REJECTED, unknown: mutations.UNKNOWN
        },
        reads
      },
      ...session,
      ...(this.engines.isDefault(record.runtime) ? {} : { runtime: record.runtime }),
      ...(this.config.missionsEnabled ? {
        latestCheckpoint: this.checkpoints?.latestForAgent(record.ownerId, record.workspaceId, record.id, this.now()) ?? null
      } : {}),
      ...(missionSummary ? { mission: missionSummary } : {}),
      ...(member?.isRoot ? { verification: verification ?? null } : {}),
      ...this.knowledgeSuggestionField(record),
      ...(diagnosis ? { diagnosis } : {})
    });
  }

  /**
   * The verdict on a finished mission root. VERIFIED needs the latest verification to have PASSED and
   * still cover the mission (no member joined after it started); nothing the agents report can set it.
   * Any member whose mutation outcome is unknown makes the whole mission UNKNOWN_EFFECTS.
   */
  private missionVerdict(
    root: AgentRecord,
    base: { outcome: AgentOutcome; nextAction: AgentNextAction },
    verification: AgentVerification | null
  ): { outcome: AgentOutcome; nextAction: AgentNextAction } {
    if (base.outcome === 'UNKNOWN_EFFECTS' || root.status !== 'SUCCEEDED') return base;
    const lineage = this.missionLineage(root);
    if (lineage.unknownEffects) return { outcome: 'UNKNOWN_EFFECTS', nextAction: 'RECONCILE_EFFECTS' };
    if (lineage.active > 0 || verification?.state === 'RUNNING') return { outcome: 'UNVERIFIED', nextAction: 'WAIT' };
    const mission = this.missions.mission(root.id);
    if (verification && !verification.stale) {
      if (verification.state === 'PASSED') return { outcome: 'VERIFIED', nextAction: 'NONE' };
      if (verification.state === 'FAILED') {
        return { outcome: 'FAILED', nextAction: mission && this.canRemediate(mission) ? 'REMEDIATE' : 'INSPECT_LOGS' };
      }
      if (verification.state === 'CONFLICT') return { outcome: 'FAILED', nextAction: 'INSPECT_LOGS' };
      // Verifying again cannot clear these; the owner has to look at the mission's agents.
      if (verification.state === 'BLOCKED' && (verification.code === 'FAILED_MEMBER_CHANGES' || verification.code === 'TOO_MANY_MEMBERS')) {
        return { outcome: 'UNVERIFIED', nextAction: 'INSPECT_LOGS' };
      }
    }
    return { outcome: 'UNVERIFIED', nextAction: mission?.definitionOfDone ? 'VERIFY' : 'NONE' };
  }

  /** How many members of a root's mission are still active, and whether any left a mutation unknown. */
  private missionLineage(root: AgentRecord): { active: number; unknownEffects: boolean; members: AgentRecord[] } {
    const members: AgentRecord[] = [];
    let active = 0;
    let unknownEffects = false;
    for (const member of this.missions.members(root.id)) {
      const record = this.repository.findAgent(root.ownerId, root.workspaceId, member.agentId);
      if (!record) continue;
      members.push(record);
      if (!terminalStatuses.has(record.status)) active += 1;
      const { mutations } = this.repository.effectCounts(record.ownerId, record.workspaceId, record.id, record.generation);
      if (record.outcomeUnknown || mutations.UNKNOWN > 0 || mutations.DISPATCHED > 0) unknownEffects = true;
    }
    return { active, unknownEffects, members };
  }

  /**
   * Whether a failed mission may get another remediation child: attempts, deadline, and pool left. A
   * priced profile also needs cost left in both the pool and the root's cap, since the child gets the
   * smaller of the two and could spend nothing with zero.
   */
  private canRemediate(mission: NonNullable<ReturnType<AgentMissionStore['mission']>>): boolean {
    const summary = this.missions.summary(mission.rootAgentId);
    if (mission.state !== 'OPEN'
      || mission.remediationAttempts >= AGENT_MISSION_LIMITS.maxRemediationAttempts
      || mission.deadlineAt - this.now() < Math.max(30, this.config.limits.minTtlSeconds) * 1_000
      || summary === undefined || summary.remaining.inputTokens < 1 || summary.remaining.outputTokens < 1) return false;
    const root = this.repository.findAgent(mission.ownerId, mission.workspaceId, mission.rootAgentId);
    if (!root) return false;
    if (Math.min(root.budget.maxCostMicros, summary.remaining.costMicros) >= 1) return true;
    try {
      const profile = this.profile(root.profileId, mission.ownerId);
      return profile.inputMicrosPerMillionTokens === 0 && profile.outputMicrosPerMillionTokens === 0;
    } catch {
      // A profile that is no longer enabled cannot run a remediation child either.
      return false;
    }
  }

  /**
   * Members that did not succeed but applied a mutation to a tree the verifier would reconcile: the
   * checkout, or the worktree of a member that succeeded. The ledger cannot tell which files such a
   * mutation (an exec_run included) changed, so any one of them blocks verification.
   */
  private failedMembersWithChanges(root: AgentRecord, members: readonly AgentRecord[]): string[] {
    const byId = new Map(members.map((record) => [record.id, record]));
    const reconciledTree = (record: AgentRecord): boolean => {
      let current: AgentRecord | undefined = record;
      for (let depth = 0; current && depth < MAX_WORKTREE_ANCESTRY; depth += 1) {
        const member = this.missions.member(current.id);
        if (!member) return true;
        if (member.isRoot) return true;
        // The first worktree up the lineage holds the work; it is merged only when its owner succeeded.
        if (member.worktree) return current.id === record.id ? false : current.status === 'SUCCEEDED';
        current = current.parentAgentId ? byId.get(current.parentAgentId) ?? this.repository.findAgent(root.ownerId, root.workspaceId, current.parentAgentId) : undefined;
      }
      return true;
    };
    return members.filter((record) => {
      if (record.id === root.id || record.status === 'SUCCEEDED') return false;
      const { mutations } = this.repository.effectCounts(record.ownerId, record.workspaceId, record.id, record.generation);
      return mutations.APPLIED > 0 && reconciledTree(record);
    }).map((record) => record.id);
  }

  /**
   * Starts the runner-side verification of a finished mission root (agent_verify). The verification
   * runs in the background, since recipes can outlast one request; the call returns it RUNNING, and a
   * replay of the same key or agent_result reports its progress. A precondition that fails records a
   * BLOCKED verification at once.
   */
  private async verify(ownerId: string, workspace: WorkspaceRecord, input: Record<string, unknown>): Promise<RunnerResponse> {
    if (!this.config.autonomyEnabled) {
      throw new HarnessError('NOT_SUPPORTED', 'agent_verify needs AGENT_AUTONOMY_ENABLED, which is off on this instance', 400, false);
    }
    const root = this.requireAgent(ownerId, workspace.id, input.agentId as string);
    const mission = this.missions.mission(root.id);
    if (!mission || !this.missions.member(root.id)?.isRoot) {
      throw new HarnessError('INVALID_INPUT', 'agent_verify needs the root agent of a mission (spawned with mission)', 400, false);
    }
    const remediate = input.remediate === true;
    const begun = this.missions.beginVerification({
      verificationId: `ver_${randomBytes(16).toString('hex')}`,
      rootAgentId: root.id, ownerId, workspaceId: workspace.id,
      idempotencyKey: input.idempotencyKey as string,
      payloadHash: digest({ remediate }),
      now: this.now()
    });
    if (begun.replayed) return success('Agent verification replayed', { verification: begun.verification, replayed: true });
    const verificationId = begun.verification.verificationId;
    const blocked = this.verificationBlocker(root, mission, workspace);
    if (blocked) {
      const verification = this.missions.finishVerification({
        verificationId, state: 'BLOCKED', code: blocked,
        evidence: { baseSha: null, headSha: null, reconciled: [], conflicts: [], recipes: [], pathFindings: [] }, now: this.now()
      });
      return success('Agent verification blocked', { verification, replayed: false });
    }
    const run = this.runVerification(ownerId, workspace, root, verificationId, remediate)
      .finally(() => { this.verifications.delete(verificationId); });
    this.verifications.set(verificationId, run);
    void run.catch(() => undefined);
    return success('Agent verification started', { verification: begun.verification, replayed: false });
  }

  /** Why a mission cannot be verified now, or null when it can. */
  private verificationBlocker(
    root: AgentRecord,
    mission: NonNullable<ReturnType<AgentMissionStore['mission']>>,
    workspace: WorkspaceRecord
  ): AgentVerification['code'] {
    if (root.status !== 'SUCCEEDED') return 'ROOT_NOT_SUCCEEDED';
    const lineage = this.missionLineage(root);
    if (lineage.active > 0) return 'MEMBERS_ACTIVE';
    if (lineage.unknownEffects) return 'UNKNOWN_EFFECTS';
    if (!mission.definitionOfDone) return 'NO_DEFINITION_OF_DONE';
    if (lineage.members.length - 1 > AGENT_MISSION_LIMITS.maxReconciledMembers - 1) return 'TOO_MANY_MEMBERS';
    if (this.failedMembersWithChanges(root, lineage.members).length > 0) return 'FAILED_MEMBER_CHANGES';
    // The close sweep removed merged worktrees, so the mission can no longer be reconciled.
    if (!this.dependencies.missionGit || !this.dependencies.missionRecipes || root.workspaceGeneration !== workspace.generation
      || mission.worktreesRemoved > 0) {
      return 'WORKTREE_UNAVAILABLE';
    }
    return null;
  }

  private async runVerification(ownerId: string, workspace: WorkspaceRecord, root: AgentRecord, verificationId: string, remediate: boolean): Promise<void> {
    const mission = this.missions.mission(root.id);
    const git = this.dependencies.missionGit;
    const recipes = this.dependencies.missionRecipes;
    if (!mission?.definitionOfDone || !git || !recipes) return;
    let outcome: Awaited<ReturnType<typeof runMissionVerification>>;
    try {
      const members = this.missionLineage(root).members.filter((member) => member.id !== root.id).map((record) => {
        const worktree = this.missions.member(record.id)?.worktree ?? null;
        return {
          agentId: record.id, status: record.status, createdAt: record.createdAt,
          worktree: worktree ? { name: worktree.name, state: worktree.state } : null
        };
      });
      outcome = await runMissionVerification({
        target: { ownerId, workspaceId: workspace.id, workspaceGeneration: workspace.generation },
        rootAgentId: root.id,
        members,
        definitionOfDone: mission.definitionOfDone,
        git,
        recipes
      });
    } catch {
      outcome = { state: 'BLOCKED', code: 'GIT_FAILED', evidence: { baseSha: null, headSha: null, reconciled: [], conflicts: [], recipes: [], pathFindings: [] } };
    }
    this.missions.finishVerification({ verificationId, ...outcome, now: this.now() });
    if (!remediate || outcome.state !== 'FAILED') return;
    const current = this.missions.mission(root.id);
    if (!current || !this.canRemediate(current)) return;
    try {
      // The spawn's own transaction counts the attempt and records the child on this verification.
      await this.spawnRemediation(ownerId, workspace, root, verificationId, remediationPrompt(outcome.evidence, outcome.code), outcome.evidence.headSha);
    } catch {
      // A remediation that cannot be admitted leaves the FAILED verification as the answer.
    }
  }

  /**
   * Spawns one remediation child under the mission root, in its own worktree, with the root's profile
   * and proxy operations and a budget no larger than the root's or what remains in the pool. Its prompt
   * is fixed text plus bounded, redacted runner evidence.
   */
  private async spawnRemediation(
    ownerId: string,
    workspace: WorkspaceRecord,
    root: AgentRecord,
    verificationId: string,
    prompt: string,
    // The reconciled commit that failed: a failed verification takes it off the branch again, so the
    // remediation worktree starts from it to see the state the recipes saw.
    worktreeBase: string | null
  ): Promise<string | undefined> {
    const summary = this.missions.summary(root.id);
    const mission = this.missions.mission(root.id);
    if (!summary || !mission) return undefined;
    const ttlSeconds = Math.min(root.budget.ttlSeconds, Math.floor((mission.deadlineAt - this.now()) / 1_000));
    const preset = this.dependencies.governedRunFor?.(ownerId, workspace.id, root.id, root.generation)?.preset;
    const input = TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId: workspace.id,
      prompt,
      idempotencyKey: `remediate:${verificationId}`,
      profileId: root.profileId,
      parentAgentId: root.id,
      proxyOperations: root.proxyOperations,
      ttlSeconds,
      maxOutputBytes: root.budget.maxOutputBytes,
      maxInputTokens: Math.min(root.budget.maxInputTokens, summary.remaining.inputTokens),
      maxOutputTokens: Math.min(root.budget.maxOutputTokens, summary.remaining.outputTokens),
      maxCostMicros: Math.min(root.budget.maxCostMicros, summary.remaining.costMicros),
      isolation: 'worktree',
      // The root's preset, so brokered tools stay governed exactly as they were for the root.
      ...(preset ? { preset } : {})
    }) as Record<string, unknown>;
    const response = await this.spawn(ownerId, workspace, input, { remediationOf: verificationId, ...(worktreeBase ? { worktreeBase } : {}) });
    const data = response.data as { agentId?: unknown } | undefined;
    return typeof data?.agentId === 'string' ? data.agentId : undefined;
  }

  /**
   * Runs a mission operation for the agent that asked for it, after the coding broker decided and
   * recorded it. The caller must be a running mission member of this principal and workspace; every
   * answer is scoped to that member's mission. A child is spawned through the owner spawn path with
   * the parent, profile, runtime and idempotency key forced here, so its narrowing to the parent, its
   * reservation from the mission pool and its preset admission are exactly those of agent_spawn.
   */
  private async runMissionOperation(request: AgentMissionToolRequest): Promise<RunnerResponse> {
    try {
      return await this.missionOperation(request);
    } catch (error) {
      // Every refusal here is decided before the spawn reservation commits, so it is a rejection the
      // agent may act on; any other failure propagates and the call's outcome stays unknown.
      if (error instanceof HarnessError) {
        return { ok: false, message: error.message, error: { code: error.code, message: error.message, retryable: error.retryable }, truncated: false };
      }
      throw error;
    }
  }

  private async missionOperation(request: AgentMissionToolRequest): Promise<RunnerResponse> {
    const caller = this.repository.findAgent(request.ownerId, request.workspaceId, request.agentId);
    if (!caller || caller.generation !== request.agentGeneration || caller.status !== 'RUNNING') {
      throw new HarnessError('EXPIRED', 'agent tool execution lost its lifecycle fence', 410, false);
    }
    const member = this.missions.member(caller.id);
    const mission = member ? this.missions.mission(member.rootAgentId) : undefined;
    if (!member || !mission || mission.ownerId !== request.ownerId || mission.workspaceId !== request.workspaceId) {
      throw new HarnessError('FORBIDDEN', 'mission operations are available only to a member of a mission', 403, false);
    }
    if (request.operation === 'mission_status') {
      const input = missionToolInput('mission_status', request.toolInput);
      return this.missionStatusView(caller, member.rootAgentId, input.agentId);
    }
    if (request.operation !== 'mission_spawn') throw new HarnessError('INVALID_INPUT', 'unsupported mission operation', 400, false);
    const input = missionToolInput('mission_spawn', request.toolInput);
    // A brokered caller always runs under a preset; one whose governed run cannot be read spawns nothing,
    // because its child would have no preset to inherit and would run ungoverned.
    if (this.dependencies.governedRunFor?.(caller.ownerId, caller.workspaceId, caller.id, caller.generation)?.preset === undefined) {
      throw new HarnessError('CONFLICT', 'the calling agent preset run could not be read', 409, false);
    }
    // A child inherits the caller's engine but never its login, so a native-login caller's child would
    // silently run on another credential. It is refused instead.
    if (this.repository.findRunRecord(caller.ownerId, caller.workspaceId, caller.id, caller.generation)?.credentialMode === 'native-subscription') {
      throw new HarnessError('NOT_SUPPORTED', 'an agent running on a native subscription login cannot spawn mission members', 400, false);
    }
    const depth = this.missionDepth(caller, member.rootAgentId) + 1;
    if (depth > AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth) {
      throw new HarnessError('LIMIT_EXCEEDED', `an agent may spawn mission members at most ${AGENT_MISSION_LIMITS.maxBrokeredSpawnDepth} levels below the root`, 429, false);
    }
    const workspace = this.store.byId(request.workspaceId);
    if (!workspace || workspace.ownerId !== request.ownerId || workspace.generation !== request.workspaceGeneration) {
      throw new HarnessError('EXPIRED', 'agent tool execution lost its workspace fence', 410, false);
    }
    const spawnInput = TOOL_SCHEMA_BY_NAME.agent_spawn.parse({
      workspaceId: workspace.id,
      prompt: input.prompt,
      // One child per proxied tool call: an identical retry of the same call replays it.
      idempotencyKey: `mission-spawn:${createHash('sha256').update(`${caller.id}\0${caller.generation}\0${request.requestId}`).digest('hex').slice(0, 48)}`,
      profileId: caller.profileId,
      parentAgentId: caller.id,
      proxyOperations: input.proxyOperations,
      ttlSeconds: input.ttlSeconds,
      maxOutputBytes: input.maxOutputBytes,
      maxInputTokens: input.maxInputTokens,
      maxOutputTokens: input.maxOutputTokens,
      maxCostMicros: input.maxCostMicros,
      ...(this.engines.isDefault(caller.runtime) ? {} : { runtime: caller.runtime }),
      // A brokered child never installs dependencies itself: it shares the install of the running workspace
      // agents, and its parent may have been spawned not to install at all.
      dependencyBootstrap: 'none',
      ...(input.isolation ? { isolation: input.isolation } : {}),
      ...(input.preset ? { preset: input.preset } : {})
    }) as Record<string, unknown>;
    const response = await this.spawn(request.ownerId, workspace, spawnInput);
    const data = response.data as { agentId: string; status: string; generation: number; replayed: boolean };
    return success(response.message, MissionSpawnToolResultSchema.parse({
      agentId: data.agentId, parentAgentId: caller.id, rootAgentId: member.rootAgentId, depth,
      status: data.status, generation: data.generation, replayed: data.replayed
    }));
  }

  /**
   * The project recipes a mission child inherits from its parent, after checking that the parent's preset
   * admission is readable and matches its governed run; throws CONFLICT otherwise.
   */
  private parentRecipesFor(ownerId: string, workspaceId: string, parent: AgentRecord, parentPreset: CapabilityPreset | undefined): AdmittedProjectRecipe[] | undefined {
    const unreadable = () => new HarnessError('CONFLICT', 'the parent agent preset run could not be read', 409, false);
    const lookup = this.dependencies.presetAdmissionFor;
    if (!lookup) {
      if (parentPreset !== undefined) throw unreadable();
      return undefined;
    }
    const admission = lookup(ownerId, workspaceId, parent.id, parent.generation);
    if (admission.state === 'unreadable' || (admission.state === 'admitted') !== (parentPreset !== undefined)) throw unreadable();
    return admission.state === 'admitted' ? admission.recipes : undefined;
  }

  /** How many parent links separate an agent from its mission root; bounded by the member limit. */
  private missionDepth(record: AgentRecord, rootAgentId: string): number {
    let current: AgentRecord | undefined = record;
    for (let depth = 0; current && depth <= AGENT_MISSION_LIMITS.maxReconciledMembers; depth += 1) {
      if (current.id === rootAgentId) return depth;
      current = current.parentAgentId === null ? undefined : this.repository.findAgent(record.ownerId, record.workspaceId, current.parentAgentId);
    }
    throw new HarnessError('CONFLICT', 'the agent mission lineage could not be resolved', 409, false);
  }

  /**
   * The caller's mission and its members, or one named member of it. An agent of another mission,
   * principal or workspace is reported exactly like one that does not exist.
   */
  private missionStatusView(caller: AgentRecord, rootAgentId: string, agentId: string | undefined): RunnerResponse {
    const summary = this.missions.summary(rootAgentId);
    if (!summary) throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
    const members = this.missions.members(rootAgentId)
      .filter((member) => agentId === undefined || member.agentId === agentId)
      .slice(0, AGENT_MISSION_LIMITS.maxReconciledMembers);
    const views = members.flatMap((member) => {
      const record = this.repository.findAgent(caller.ownerId, caller.workspaceId, member.agentId);
      if (!record) return [];
      return [{
        agentId: record.id,
        parentAgentId: record.parentAgentId,
        isRoot: member.isRoot,
        status: record.status,
        generation: record.generation,
        isolation: member.isolation,
        worktree: member.worktree ? { branch: member.worktree.branch, state: member.worktree.state } : null,
        proxyOperations: record.proxyOperations,
        budget: record.budget,
        terminalReasonCode: classifyTerminalReason(record),
        outcomeUnknown: record.outcomeUnknown,
        createdAt: new Date(record.createdAt).toISOString(),
        terminalAt: record.terminalAt === null ? null : new Date(record.terminalAt).toISOString()
      }];
    });
    if (agentId !== undefined && views.length === 0) throw new HarnessError('NOT_FOUND', 'agent was not found', 404, false);
    // Parsed against the strict result schema, so a field it does not list fails the call instead of reaching the agent.
    return success('Mission status', MissionStatusToolResultSchema.parse({ mission: summary, members: views }));
  }

  /** Waits for the verifications running in this process; used by tests. */
  async settledVerifications(): Promise<void> {
    await Promise.allSettled([...this.verifications.values()]);
  }

  private logs(ownerId: string, workspaceId: string, input: Record<string, unknown>): RunnerResponse {
    const record = this.requireAgent(ownerId, workspaceId, input.agentId as string);
    const page = this.repository.readLogs(ownerId, workspaceId, record.id, record.generation, input.cursor as string, input.limitBytes as number);
    return success('Agent logs', {
      agentId: record.id,
      ...page,
      events: page.events.map((event) => ({ ...event, timestamp: new Date(event.timestamp).toISOString() }))
    }, page.truncated);
  }

  private events(ownerId: string, workspaceId: string, input: Record<string, unknown>): RunnerResponse {
    if (!this.config.eventsV2Enabled) {
      throw new HarnessError('NOT_SUPPORTED', 'agent_events needs AGENT_EVENTS_V2, which is off on this instance', 400, false);
    }
    const record = this.requireAgent(ownerId, workspaceId, input.agentId as string);
    const entry = this.spendLedger.find(record.gatewayLeaseId);
    const lineageRootId = entry?.lineageRootId ?? this.repository.spendLineageRoot(
      record.ownerId,
      record.workspaceId,
      record.id,
      (leaseId) => this.spendLedger.find(leaseId)?.lineageRootId ?? null
    );
    const page = this.eventStore.readPage({
      ownerId,
      workspaceId,
      agentId: record.id,
      generation: record.generation,
      lineageRootId,
      cursor: input.cursor as string,
      limit: input.limit as number,
      limitBytes: input.limitBytes as number,
      types: input.types as readonly AgentEventType[] | undefined
    });
    return success('Agent events', page, page.truncated);
  }

  private async message(ownerId: string, workspaceId: string, input: Record<string, unknown>): Promise<RunnerResponse> {
    if (!this.accepting) throw new HarnessError('UNAVAILABLE', 'agent mutation admission is closed', 503, true);
    const record = this.requireAgent(ownerId, workspaceId, input.agentId as string);
    const text = input.message as string;
    if (Buffer.byteLength(text, 'utf8') > this.config.limits.maxMessageBytes) {
      throw new HarnessError('LIMIT_EXCEEDED', 'agent message exceeds the configured byte limit', 413, false);
    }
    if (this.epoch !== this.repository.currentEpoch(this.store.instanceId())) {
      throw new HarnessError('CONFLICT', 'agent message lost its runtime epoch fence', 409, true);
    }
    const requestId = this.lifecycle.requestId();
    const reserved = this.repository.reserveMessage({
      ownerId, workspaceId, agentId: record.id, generation: record.generation,
      runtimeEpoch: this.epoch,
      idempotencyKey: input.idempotencyKey as string,
      payloadHash: digest({ mode: input.mode, message: text }),
      mode: input.mode as 'steer' | 'followUp', requestId, now: this.now()
    });
    if (reserved.replayed) return success('Agent message replayed', messageData(reserved.message, true));
    const runtime = this.runtimes.get(record.id);
    if (!runtime || runtime.record.generation !== record.generation) {
      const unknown = this.repository.transitionMessage({
        ownerId, workspaceId, agentId: record.id, generation: record.generation,
        idempotencyKey: input.idempotencyKey as string, expectedState: 'RESERVED', state: 'UNKNOWN',
        now: this.now(), error: 'agent runtime channel is unavailable'
      });
      return success('Agent message outcome unknown', messageData(unknown ?? reserved.message, false));
    }
    const messageBytes = Buffer.byteLength(text, 'utf8');
    if (runtime.pendingMessages >= 64 || runtime.pendingMessageBytes + messageBytes > 512 * 1_024) {
      const rejected = this.repository.transitionMessage({
        ownerId, workspaceId, agentId: record.id, generation: record.generation,
        idempotencyKey: input.idempotencyKey as string, expectedState: 'RESERVED', state: 'REJECTED',
        now: this.now(), error: 'agent message queue capacity is exhausted'
      });
      return success('Agent message rejected', messageData(rejected ?? reserved.message, false));
    }
    runtime.pendingMessages += 1;
    runtime.pendingMessageBytes += messageBytes;
    let delivered = reserved.message;
    const receipt = { ownerId, workspaceId, agentId: record.id, generation: record.generation, idempotencyKey: input.idempotencyKey as string, requestId };
    runtime.sentCommands.add(requestId);
    runtime.messageChain = runtime.messageChain.then(async () => {
      delivered = await this.lifecycle.deliver({ session: runtime.session, transport: runtime.channel },
        { type: 'message', behavior: input.mode as 'steer' | 'followUp', text }, receipt, { now: () => this.now(), redact: (value) => redactLease(value, runtime.lease) }) ?? delivered;
    }).catch(() => {
      // The broker recorded the failed delivery as UNKNOWN; the response reports the receipt as it stands.
      delivered = this.repository.findMessage(ownerId, workspaceId, record.id, input.idempotencyKey as string) ?? delivered;
    }).finally(() => {
      runtime.pendingMessages -= 1;
      runtime.pendingMessageBytes -= messageBytes;
    });
    await runtime.messageChain;
    return success('Agent message accepted', messageData(delivered, false));
  }

  private async cancel(ownerId: string, workspaceId: string, agentId: string, reason: string): Promise<RunnerResponse> {
    const root = this.requireAgent(ownerId, workspaceId, agentId);
    const park = terminalStatuses.has(root.status) ? this.parks.get(agentId) : undefined;
    if (park && (park.state === 'PARKED' || park.state === 'RESUMING')) {
      // A parked agent has no runtime left: cancelling it ends the wait, its approval and its run.
      if (this.parks.cancel(agentId, this.now())) {
        const port = this.dependencies.approvalPark;
        port?.expireApproval(park.approvalId, 'AGENT_CANCELLED');
        port?.failRun(ownerId, workspaceId, agentId, root.generation, 'CODING_AGENT_CANCELLED');
      }
      // Nothing is left to answer for a parked agent, so its cancel takes effect as it is recorded.
      const receipt = this.repository.reserveCancelReceipt({
        ownerId, workspaceId, agentId: root.id, generation: root.generation, runtimeEpoch: this.epoch,
        requestId: this.lifecycle.requestId(), now: this.now(), state: 'APPLIED'
      });
      return success('Agent cancellation complete', {
        agentId: root.id, status: 'CANCELLED', affectedAgentIds: [root.id], receipts: receipt ? [{ agentId: root.id, state: receipt.state }] : []
      });
    }
    const descendants = this.repository.descendants(ownerId, workspaceId, agentId)
      .filter((record) => !terminalStatuses.has(record.status));
    const affected = [...descendants, root];
    // Each agent with a live run gets one cancel receipt per generation; a repeated cancel finds it again.
    const live = affected.filter((record) => !terminalStatuses.has(record.status));
    for (const record of live) {
      this.repository.reserveCancelReceipt({
        ownerId, workspaceId, agentId: record.id, generation: record.generation, runtimeEpoch: this.epoch,
        requestId: this.lifecycle.requestId(), now: this.now()
      });
    }
    if (this.missions.member(root.id)?.isRoot) {
      // A mission root that already succeeded still owns its running members: cancelling it ends the
      // mission and cancels them, children before parents.
      this.missions.closeMission(root.id, 'CANCELLED', this.now());
      if (terminalStatuses.has(root.status)) await this.cancelDescendants(root, reason);
    }
    await this.cancelOne(root, reason, 'CANCELLED');
    const current = this.requireAgent(ownerId, workspaceId, agentId);
    return success('Agent cancellation complete', {
      agentId: root.id,
      status: current.status,
      affectedAgentIds: affected.map((record) => record.id),
      receipts: affected.flatMap((record) => {
        const receipt = this.repository.cancelReceipt(ownerId, workspaceId, record.id, record.generation);
        return receipt ? [{ agentId: record.id, state: receipt.state }] : [];
      })
    });
  }

  private list(ownerId: string, workspaceId: string, input: Record<string, unknown>): RunnerResponse {
    const wanted = input.status as AgentStatus | undefined;
    // A parked agent is stored CANCELLED and projected from its park record, so those statuses are
    // looked up among the cancelled agents and every page is filtered on the projected status.
    const stored = wanted === 'WAITING_FOR_HUMAN' || wanted === 'CONTINUED' ? 'CANCELLED' : wanted;
    const page = this.repository.listAgentPage(ownerId, workspaceId, {
      limit: input.limit as number,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor as string }),
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId as string }),
      ...(stored === undefined ? {} : { status: stored })
    });
    const runRecords = this.runRecordPage(ownerId, workspaceId, page.records.map((record) => record.id));
    const agents = page.records.map((record) => this.publicStatus(record, runRecords));
    return success('Agents listed', {
      agents: wanted === undefined ? agents : agents.filter((agent) => agent.status === wanted),
      nextCursor: page.nextCursor
    });
  }

  private async onRecord(context: RuntimeContext, emitted: AgentOutputRecord): Promise<void> {
    const output = context.session.observe(emitted);
    if (output.type === 'event') {
      this.appendLogOrLimit(context.record, 'event', JSON.stringify(output.event));
      this.traced(context.record, (traces) => traces.observeEvent(traceKey(context.record), output.event, this.now()));
      this.observeAccountHealth(context.record, output.event);
      return;
    }
    if (output.type === 'usage') {
      // Each usage record is its own write against the state database, so an executor that streams
      // them without bound can hold the write lock and slow every other runner write. The per-agent
      // record budget that already caps log events caps these too; past it the run ends
      // LIMIT_EXCEEDED and further records are dropped. The terminal record still reconciles
      // cumulative usage once, so the ledger keeps the run's real totals.
      context.usageRecords += 1;
      if (context.usageRecords > this.config.limits.maxLogEventsPerAgent) {
        if (!context.usageRecordsExceeded) {
          context.usageRecordsExceeded = true;
          this.traced(context.record, (traces) => traces.budget(traceKey(context.record), { phase: 'limit', limit: 'usage_records', at: this.now() }));
          void this.cancelOne(context.record, 'agent usage record budget exhausted', 'LIMIT_EXCEEDED').catch(() => undefined);
        }
        return;
      }
      this.reconcileUsage(context, output.usage);
      return;
    }
    if (output.type === 'session_message') {
      this.persistSessionMessage(context, output.seq, output.message);
      return;
    }
    if (output.type === 'command_receipt') {
      const record = context.record;
      // Only an id the runner sent this run is looked up, so an engine cannot drive unbounded state writes.
      if (!context.sentCommands.delete(output.requestId)) return;
      if (output.state === 'acknowledged') context.sentCommands.add(output.requestId);
      this.lifecycle.observe({ ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id, generation: record.generation },
        output, { now: this.now(), redact: (value) => redactLease(value, context.lease) });
      return;
    }
    if (output.type === 'tool_cancel') {
      const pending = context.proxy.get(output.requestId);
      if (pending) {
        pending.controller.abort(output.reason);
        await pending.completion;
      }
      return;
    }
    if (output.type === 'tool_request') {
      await this.proxyTool(context, output);
      return;
    }
    context.terminalSeen = true;
    this.reconcileUsage(context, output.usage);
    await this.finishTerminal(context, output.state, output.error ?? null);
  }

  /**
   * Persisting a message never fails the run: a fenced writer is ignored, and a gap, an invalid
   * message, an exceeded bound, or a store failure only leaves the session not continuable.
   */
  private persistSessionMessage(context: RuntimeContext, seq: number, message: unknown): void {
    const record = context.record;
    try {
      this.repository.appendSessionMessage({
        ownerId: record.ownerId,
        workspaceId: record.workspaceId,
        agentId: record.id,
        generation: record.generation,
        runnerEpoch: this.epoch,
        seq,
        message,
        now: this.now()
      });
    } catch {
      try {
        this.repository.discontinueSession(record.id, this.now());
      } catch {
        // The session stays as it is; the run matters more than its persisted history.
      }
    }
  }

  private async proxyTool(context: RuntimeContext, output: Extract<AgentOutputRecord, { type: 'tool_request' }>): Promise<void> {
    const record = this.requireRunnable(context.record);
    if (context.parking) {
      await context.channel.send(toolError(output.requestId, 'the agent is stopping to wait for an owner approval'));
      return;
    }
    if (!record.proxyOperations.includes(output.operation)) {
      await context.channel.send(toolError(output.requestId, 'proxy operation is not granted'));
      return;
    }
    if (context.proxy.has(output.requestId)) {
      await context.channel.send(toolError(output.requestId, 'duplicate proxy request ID'));
      return;
    }
    const startedAt = this.now();
    this.traced(record, (traces) => traces.toolRequested(traceKey(record), {
      requestId: output.requestId, toolCallId: output.toolCallId, operation: output.operation, input: output.input
    }, startedAt));
    const controller = new AbortController();
    let settle!: () => void;
    const completion = new Promise<void>((resolve) => { settle = resolve; });
    // Registered before any await, so a cancel or cleanup finds the request while it is in flight.
    context.proxy.set(output.requestId, { controller, completion });
    let isOk = false;
    try {
      isOk = await this.runProxyTool(context, record, output, controller.signal);
    } finally {
      context.proxy.delete(output.requestId);
      settle();
      // Parking cleans the runtime up, and cleanup awaits every proxy call, so it starts once this one settled.
      if (parksAfter(context, output.requestId)) void this.park(context).catch(() => undefined);
      this.repository.addUsage(record.ownerId, record.workspaceId, record.id, record.generation, {
        toolTimeMs: Math.max(0, this.now() - startedAt)
      }, { runnerEpoch: this.epoch });
      this.traced(record, (traces) => traces.toolCompleted(traceKey(record), output.requestId, { ok: isOk }, this.now()));
    }
  }

  /**
   * Runs one proxied tool call against the effect ledger. A request ID the lineage has already
   * completed returns the stored result, never a second execution; a mutation whose outcome was
   * lost is reconciled from workspace state rather than issued again. A first-time call is
   * recorded as dispatched before it reaches the executor and completed, with its receipt,
   * before the model sees the result. Resolves whether the model received a successful result.
   */
  private async runProxyTool(
    context: RuntimeContext,
    record: AgentRecord,
    output: Extract<AgentOutputRecord, { type: 'tool_request' }>,
    signal: AbortSignal
  ): Promise<boolean> {
    const raw = typeof output.input === 'object' && output.input !== null && !Array.isArray(output.input)
      ? output.input as Record<string, unknown>
      : {};
    const payloadHash = effectPayloadHash(output.operation, raw);
    const replayClass = AGENT_PROXY_REPLAY_CLASS[output.operation];
    const fence: AgentEffectFence = {
      ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id,
      agentGeneration: record.generation, runnerEpoch: this.epoch
    };
    let effect: AgentEffectRecord;
    try {
      effect = this.repository.reserveEffect({
        ownerId: record.ownerId,
        workspaceId: record.workspaceId,
        agentId: record.id,
        agentGeneration: record.generation,
        runnerEpoch: this.epoch,
        requestId: output.requestId,
        kind: output.operation,
        payloadHash,
        replayClass,
        fenced: true,
        now: this.now()
      }).effect;
    } catch (error) {
      if (error instanceof HarnessError && error.code === 'CONFLICT') {
        await context.channel.send(toolError(output.requestId, error.message, 'CONFLICT'));
        return false;
      }
      throw error;
    }
    const key: AgentEffectKey = { rootAgentId: effect.rootAgentId, requestId: output.requestId, kind: output.operation };
    const call: ProxyCall = { context, record, output, raw, fence, key, signal };
    if (effect.state === 'APPLIED' || effect.state === 'REJECTED') {
      if (effect.resultJson !== null) {
        await this.sendToolText(context, output.requestId, effect.resultJson, effect.state === 'REJECTED');
        return effect.state === 'APPLIED';
      }
      if (replayClass === 'read-safe') {
        return await this.executeEffect(call, [effect.state], true);
      }
      const message = `${output.operation} with this request ID already completed, but its result is no longer retained; `
        + 'it was not issued again. Inspect the workspace to see its effect.';
      await this.sendToolText(context, output.requestId, effectErrorText('EFFECT_RECEIPT_UNAVAILABLE', message, false), true);
      return false;
    }
    if (effect.state === 'INTENT' || replayClass === 'read-safe') {
      // An intent never reached the executor, and a read is safe to run again.
      return await this.executeEffect(call, [effect.state], false);
    }
    return await this.reconcileLostEffect(call, effect);
  }

  private async executeEffect(call: ProxyCall, expectedStates: AgentEffectState[], reExecuted: boolean): Promise<boolean> {
    const { context, record, output, fence, key } = call;
    let toolInput: Record<string, unknown>;
    let worktree: string | undefined;
    try {
      toolInput = this.parseToolInput(call);
      worktree = this.confinedWorktree(record);
    } catch (error) {
      const text = toolErrorText(error instanceof Error ? error.message : 'invalid tool input');
      this.repository.completeEffect({
        ...key, fence, expectedStates, state: 'REJECTED', receipt: { text: redactLease(text, context.lease) }, now: this.now()
      });
      await this.sendToolText(context, output.requestId, text, true);
      return false;
    }
    let images: EffectDispatchState = { preImageSha256: null, intendedSha256: null };
    const reader = this.stateReader(record, output.requestId, call.signal);
    if (output.operation === 'files_write') images = writeImages(toolInput);
    // The target's state before a patch, delete, mkdir, or move only settles a lost outcome, which
    // only a continuation reconciles, so an agent that records no session skips that executor read.
    if (OBSERVES_TARGET_BEFORE_DISPATCH.has(output.operation) && this.repository.recordsSession(record.id)) {
      if (output.operation === 'files_apply_patch') images = await capturePatchImages(reader, toolInput);
      else images = { ...images, preEntry: await capturePreEntry(reader, output.operation, toolInput) };
    }
    if (!this.repository.dispatchEffect({ ...key, fence, expectedStates, ...images, now: this.now() })) {
      await this.sendFenceLost(context, output.requestId);
      return false;
    }
    let result: RunnerResponse;
    try {
      result = await this.dependencies.toolExecutor({
        ownerId: record.ownerId, workspaceId: record.workspaceId, workspaceGeneration: record.workspaceGeneration,
        agentId: record.id, agentGeneration: record.generation, requestId: output.requestId,
        operation: output.operation, toolInput, usage: this.executorUsage(record),
        ...(worktree === undefined ? {} : { worktree }), signal: call.signal, rootAgentId: key.rootAgentId,
        ...(isMissionProxyOperation(output.operation) ? { runInRunner: async (request: AgentMissionToolRequest) => await this.runMissionOperation(request) } : {})
      });
    } catch (error) {
      // The executor may have applied the effect before failing, so its outcome is unknown.
      this.repository.completeEffect({ ...key, fence, expectedStates: ['DISPATCHED'], state: 'UNKNOWN', now: this.now() });
      this.superviseToolCall(context, output.operation, toolInput, undefined);
      if (!context.channel.isClosed) {
        const message = error instanceof Error ? error.message : 'proxy tool execution failed';
        // A plain failure would read as "not applied" and invite a retry of a mutation that may have landed.
        if (AGENT_PROXY_REPLAY_CLASS[output.operation] === 'read-safe') await context.channel.send(toolError(output.requestId, message));
        else await this.sendToolText(context, output.requestId, redactLease(unknownEffectText(output.operation, message), context.lease), true);
      }
      return false;
    }
    const serialized = JSON.stringify(reExecuted ? { ...result, replayed: 're-executed' } : result);
    const text = Buffer.byteLength(serialized, 'utf8') <= MAX_TOOL_RESULT_TEXT_BYTES ? serialized : JSON.stringify({
      ok: false, message: 'tool result exceeded the agent protocol bound',
      error: { code: 'LIMIT_EXCEEDED', message: 'tool result exceeded the agent protocol bound', retryable: false }, truncated: true
    });
    // The receipt is durable before the model sees the result, so a crash in between replays it.
    this.repository.completeEffect({
      ...key, fence, expectedStates: ['DISPATCHED'], state: result.ok ? 'APPLIED' : 'REJECTED',
      receipt: { text: redactLease(text, context.lease) }, now: this.now()
    });
    if (!result.ok) this.noteParking(context, record, output.requestId, result);
    if (!this.stillRunnable(record)) {
      await this.sendFenceLost(context, output.requestId);
      return false;
    }
    await this.sendToolText(context, output.requestId, text, !result.ok);
    this.superviseToolCall(context, output.operation, toolInput, result);
    return result.ok;
  }

  /**
   * Settles a mutation whose dispatch was recorded but whose outcome was lost. It is never issued
   * again: workspace state decides whether it applied, and an undecidable outcome stays unknown.
   */
  private async reconcileLostEffect(call: ProxyCall, effect: AgentEffectRecord): Promise<boolean> {
    const { context, output } = call;
    let toolInput: Record<string, unknown>;
    try {
      toolInput = this.parseToolInput(call);
    } catch {
      toolInput = {};
    }
    const settled = await this.settleLostEffect(call.record, call.key, call.fence, toolInput, effect, call.signal);
    if (!settled) {
      await this.sendFenceLost(context, output.requestId);
      return false;
    }
    await this.sendToolText(context, output.requestId, settled.text, settled.isError);
    return !settled.isError;
  }

  /**
   * Decides a lost mutation's outcome from workspace state and records it: an applied effect gets a
   * reconciled receipt, an effect that never landed is rejected with a retryable error, and an
   * undecidable one stays unknown. Returns the result text the model receives for it, or undefined
   * when the agent lost its fence while the workspace was observed.
   */
  private async settleLostEffect(
    record: AgentRecord,
    key: AgentEffectKey,
    fence: AgentEffectFence,
    toolInput: Record<string, unknown>,
    effect: AgentEffectRecord,
    signal: AbortSignal
  ): Promise<{ outcome: 'APPLIED' | 'NOT_APPLIED' | 'UNKNOWN'; text: string; isError: boolean } | undefined> {
    const operation = key.kind as AgentProxyOperation;
    const reconciliation = await reconcileEffect(this.stateReader(record, key.requestId, signal), operation, toolInput, {
      preImageSha256: effect.preImageSha256, intendedSha256: effect.intendedSha256, preEntry: effect.preEntry
    });
    if (!this.stillRunnable(record)) return undefined;
    const expectedStates = [effect.state];
    if (reconciliation.outcome === 'APPLIED') {
      const text = reconciledResultText(operation, reconciliation.observed);
      this.repository.completeEffect({ ...key, fence, expectedStates, state: 'APPLIED', receipt: { text, reconciled: true }, now: this.now() });
      return { outcome: 'APPLIED', text, isError: false };
    }
    if (reconciliation.outcome === 'NOT_APPLIED') {
      const text = effectErrorText('EFFECT_NOT_APPLIED',
        `${operation} was interrupted and did not take effect: ${reconciliation.reason}. Issue it again as a new tool call if it is still needed.`, true);
      this.repository.completeEffect({ ...key, fence, expectedStates, state: 'REJECTED', receipt: { text }, now: this.now() });
      return { outcome: 'NOT_APPLIED', text, isError: true };
    }
    this.repository.completeEffect({ ...key, fence, expectedStates, state: 'UNKNOWN', now: this.now() });
    return { outcome: 'UNKNOWN', text: unknownEffectText(operation, reconciliation.reason), isError: true };
  }

  /**
   * The outcomes of the tool calls a continued transcript left unanswered, which the runtime uses
   * to close those calls instead of a generic interruption. Each call is found in the lineage's
   * effect ledger by the request ID the runtime proxied it under; a mutation whose outcome was lost
   * is reconciled from workspace state first, so the model learns that an applied write landed and
   * does not issue it again under a new tool call ID. A call that never reached the executor, or a
   * read that is safe to repeat, gets no entry and keeps the generic interruption.
   */
  private async danglingToolOutcomes(context: RuntimeContext, messages: readonly unknown[]): Promise<AgentToolOutcome[]> {
    const record = context.record;
    const calls = danglingToolCalls(messages);
    if (calls.length === 0) return [];
    const rootAgentId = this.repository.lineageRoot(record.id);
    const fence: AgentEffectFence = {
      ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id,
      agentGeneration: record.generation, runnerEpoch: this.epoch
    };
    const controller = new AbortController();
    let settle!: () => void;
    const completion = new Promise<void>((resolve) => { settle = resolve; });
    // Registered like a proxied call, so a cancel during reconciliation aborts its reads.
    const registration = `reconcile:${randomUUID()}`;
    context.proxy.set(registration, { controller, completion });
    const outcomes: AgentToolOutcome[] = [];
    // The runtime matches outcomes by tool call ID, so an ID left unanswered more than once cannot
    // name one call's outcome; those calls keep the generic interruption.
    const unanswered = new Map<string, number>();
    for (const call of calls) unanswered.set(call.toolCallId, (unanswered.get(call.toolCallId) ?? 0) + 1);
    try {
      for (const call of calls) {
        if (outcomes.length >= MAX_AGENT_TOOL_OUTCOMES || controller.signal.aborted) break;
        // A cancel that waits for this launch must not wait for further workspace reads.
        if (this.repository.findAgent(record.ownerId, record.workspaceId, record.id)?.status !== 'RUNNING') break;
        if (call.toolCallId.length > MAX_AGENT_TOOL_OUTCOME_ID_LENGTH || unanswered.get(call.toolCallId) !== 1) continue;
        const parsed = AgentProxyOperationSchema.safeParse(call.name);
        if (!parsed.success) continue;
        const operation = parsed.data;
        const key: AgentEffectKey = { rootAgentId, requestId: call.requestId, kind: operation };
        const effect = this.repository.findEffect(key);
        if (!effect || effect.ownerId !== record.ownerId || effect.workspaceId !== record.workspaceId) continue;
        const outcome = await this.danglingOutcome(record, key, fence, call, effect, controller.signal);
        if (outcome) outcomes.push({ toolCallId: call.toolCallId, ...outcome, text: redactLease(outcome.text, context.lease) });
      }
    } finally {
      context.proxy.delete(registration);
      settle();
    }
    return outcomes;
  }

  private async danglingOutcome(
    record: AgentRecord,
    key: AgentEffectKey,
    fence: AgentEffectFence,
    call: DanglingToolCall,
    effect: AgentEffectRecord,
    signal: AbortSignal
  ): Promise<Omit<AgentToolOutcome, 'toolCallId'> | undefined> {
    const operation = key.kind as AgentProxyOperation;
    const readSafe = AGENT_PROXY_REPLAY_CLASS[operation] === 'read-safe';
    const raw = typeof call.arguments === 'object' && call.arguments !== null && !Array.isArray(call.arguments)
      ? call.arguments as Record<string, unknown>
      : {};
    // A recorded payload that differs from this call's arguments may belong to another call (a
    // provider reused the tool call ID) or to this call after a coercion the digest does not model,
    // so nothing recorded is returned for it, in any state, and it is never reported as not run:
    // an intent never reached the executor and a read is safe to repeat, so both keep the generic
    // interruption, and any other outcome is unknown.
    if (effectPayloadHash(operation, raw) !== effect.payloadHash) {
      if (effect.state === 'INTENT' || readSafe) return undefined;
      return { outcome: 'UNKNOWN', isError: true, text: unknownEffectText(operation, 'the recorded arguments do not match the dispatched request') };
    }
    if (effect.state === 'APPLIED' || effect.state === 'REJECTED') {
      if (effect.resultJson !== null) {
        return { outcome: effect.state, isError: effect.state === 'REJECTED', text: boundedOutcomeText(operation, effect.state, effect.resultJson) };
      }
      if (readSafe) return undefined;
      return {
        outcome: effect.state, isError: true,
        text: effectErrorText('EFFECT_RECEIPT_UNAVAILABLE', `${operation} completed before the previous run ended, but its result is no longer `
          + 'retained. It may have taken effect: inspect the target with a read before any retry.', false)
      };
    }
    // An intent never reached the executor, and a read is safe to issue again.
    if (effect.state === 'INTENT' || readSafe) return undefined;
    const toolInput = observableToolInput(operation, raw, record.workspaceId);
    // Arguments the executor would not accept cannot be used to observe the dispatched target.
    if (!toolInput) {
      return { outcome: 'UNKNOWN', isError: true, text: unknownEffectText(operation, 'the recorded arguments cannot be used to observe its target') };
    }
    try {
      return await this.settleLostEffect(record, key, fence, toolInput, effect, signal);
    } catch {
      return { outcome: 'UNKNOWN', isError: true, text: unknownEffectText(operation, 'the workspace could not be observed') };
    }
  }

  private parseToolInput(call: ProxyCall): Record<string, unknown> {
    const operation = call.output.operation;
    // A mission operation names no workspace: the runner scopes it to the calling agent.
    if (isMissionProxyOperation(operation)) return MISSION_PROXY_INPUT_SCHEMAS[operation].parse(call.raw) as Record<string, unknown>;
    return TOOL_SCHEMA_BY_NAME[operation].parse({ ...call.raw, workspaceId: call.record.workspaceId }) as Record<string, unknown>;
  }

  /** Reads workspace state for reconciliation through the same fenced executor path as the agent's own reads. */
  private stateReader(record: AgentRecord, requestId: string, signal: AbortSignal): EffectStateReader {
    return async (operation, input) => {
      const worktree = this.confinedWorktree(record);
      return await this.dependencies.toolExecutor({
        ownerId: record.ownerId, workspaceId: record.workspaceId, workspaceGeneration: record.workspaceGeneration,
        agentId: record.id, agentGeneration: record.generation, requestId,
        operation, toolInput: TOOL_SCHEMA_BY_NAME[operation].parse({ ...input, workspaceId: record.workspaceId }) as Record<string, unknown>,
        usage: this.executorUsage(record),
        ...(worktree === undefined ? {} : { worktree }),
        signal
      });
    };
  }

  /**
   * The mission worktree an agent's tool calls are confined to: its own, or its nearest worktree
   * ancestor's. A worktree that is not READY fails the call closed instead of falling back to the
   * shared checkout.
   */
  private confinedWorktree(record: AgentRecord): string | undefined {
    let agentId: string | null = record.id;
    for (let depth = 0; agentId !== null && depth < MAX_WORKTREE_ANCESTRY; depth += 1) {
      const member = this.missions.member(agentId);
      if (!member) return undefined;
      if (member.worktree) {
        if (member.worktree.state !== 'READY') {
          throw new HarnessError('CONFLICT', 'the agent mission worktree is not ready; the tool call was not run', 409, false);
        }
        return member.worktree.name;
      }
      if (member.isRoot) return undefined;
      agentId = this.repository.findAgent(record.ownerId, record.workspaceId, agentId)?.parentAgentId ?? null;
    }
    if (agentId !== null) throw new HarnessError('CONFLICT', 'the agent mission worktree could not be resolved', 409, false);
    return undefined;
  }

  private async prepareMissionWorktree(record: AgentRecord): Promise<void> {
    const worktree = this.missions.member(record.id)?.worktree;
    if (!worktree) return;
    const git = this.dependencies.missionGit;
    try {
      if (!git) throw new Error('mission worktrees are not available on this instance');
      const prepared = await git.prepareWorktree(
        { ownerId: record.ownerId, workspaceId: record.workspaceId, workspaceGeneration: record.workspaceGeneration },
        worktree.name,
        // A member reserved with a start commit (a remediation child) branches from it; others from the head.
        worktree.state === 'PENDING' ? worktree.baseSha ?? undefined : undefined
      );
      this.missions.setWorktree(record.id, 'READY', prepared.baseSha);
    } catch (error) {
      this.missions.setWorktree(record.id, 'FAILED', null);
      throw new HarnessError('UNAVAILABLE', `mission worktree could not be prepared: ${safeError(error)}`, 503, false);
    }
  }

  /**
   * Feeds one finished tool call to the stuck-loop guard. A steer is one fixed message on the run's
   * message chain; a stop ends the run LIMIT_EXCEEDED. Neither is awaited here, so the tool path
   * never waits on its own cancellation.
   */
  private superviseToolCall(context: RuntimeContext, operation: AgentProxyOperation, toolInput: Record<string, unknown>, result: RunnerResponse | undefined): void {
    const guard = context.stuckLoop;
    const advisor = this.dependencies.supervisionAdvice;
    if (!guard.enabled && !advisor) return;
    const data = result?.ok === true && result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : undefined;
    const exitCode = typeof data?.exitCode === 'number' ? data.exitCode : null;
    const failed = result === undefined || !result.ok || (exitCode !== null && exitCode !== 0);
    // The workspace id is the same for every call of one agent, so it is left out of the fingerprint.
    const callInput = Object.fromEntries(Object.entries(toolInput).filter(([key]) => key !== 'workspaceId'));
    const output = result === undefined ? 'executor failed'
      : !result.ok ? `${result.error?.message ?? result.message}`
        : typeof data?.output === 'string' ? data.output : '';
    const inputDigest = digest(callInput);
    const errorCode = result?.ok === false ? result.error?.code ?? null : null;
    const mutation = AGENT_PROXY_REPLAY_CLASS[operation] !== 'read-safe';
    const decision = guard.observe({ operation, inputDigest, ok: !failed, errorCode, exitCode, output, mutation });
    if (advisor) this.adviseSupervision(context, advisor, { operation, inputDigest, ok: !failed, errorCode, mutation });
    if (decision === 'steer' && !context.channel.isClosed) {
      context.messageChain = context.messageChain.then(async () => {
        await this.lifecycle.deliver({ session: context.session, transport: context.channel }, { type: 'message', behavior: 'steer', text: STUCK_LOOP_STEER_MESSAGE }, undefined, { now: () => this.now(), redact: (value) => redactLease(value, context.lease) });
      }).catch(() => undefined);
      this.appendLogOrLimit(context.record, 'event', JSON.stringify({ type: 'supervision', action: 'steer', repeatedFailures: guard.state().repeatedFailures }));
    } else if (decision === 'stop') {
      void this.cancelOne(context.record, STUCK_LOOP_TERMINAL_REASON, 'LIMIT_EXCEEDED').catch(() => undefined);
    }
  }

  /**
   * Feeds the run's bounded progress counters and, when they show a stall pattern, asks the Decision
   * Plane for an advisory suggestion in the background. The suggestion is only stored for
   * `agent_status`: it never steers or cancels the run, and the tool path never waits on it.
   */
  private adviseSupervision(
    context: RuntimeContext,
    advisor: NonNullable<AgentManagerDependencies['supervisionAdvice']>,
    observation: Parameters<SupervisionTracker['observe']>[0]
  ): void {
    const tracker = context.supervision;
    tracker.observe(observation);
    const now = this.now();
    const guardState = context.stuckLoop.state();
    if (!tracker.claimEvaluation(now, guardState.repeatedFailures)) return;
    const startedAt = context.record.startedAt ?? context.record.createdAt;
    const signals = tracker.signals(now - startedAt, guardState);
    void advisor({ ownerId: context.record.ownerId, signals })
      .catch(() => undefined)
      .then((advice) => { tracker.settle(advice); });
  }

  /** The run's ledger usage handed to the executor, for budget re-checks at execution. */
  private executorUsage(record: AgentRecord): { inputTokens: number; outputTokens: number; costMicros: number } {
    const usage = this.repository.usage(record.ownerId, record.workspaceId, record.id, record.generation);
    return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costMicros: usage.costMicros };
  }

  private stillRunnable(record: AgentRecord): boolean {
    try {
      this.requireRunnable(record);
      return true;
    } catch {
      return false;
    }
  }

  private async sendFenceLost(context: RuntimeContext, requestId: string): Promise<void> {
    if (!context.channel.isClosed) await context.channel.send(toolError(requestId, 'agent tool execution lost its lifecycle fence'));
  }

  private async sendToolText(context: RuntimeContext, requestId: string, text: string, isError: boolean): Promise<void> {
    await context.channel.send({ type: 'tool_result', requestId, final: true, isError, content: [{ type: 'text', text }] });
  }

  /**
   * Records the first terminal decision for a runtime and returns it. A later decision — including the
   * worker's own terminal record — reuses the first one, so a runner-imposed limit is never overwritten
   * by a state the worker reported while the runner's cancellation was still in flight.
   */
  private decideTerminal(context: RuntimeContext | undefined, terminal: TerminalAgentStatus): TerminalAgentStatus {
    if (!context) return terminal;
    context.cleanupTerminal ??= terminal;
    return context.cleanupTerminal;
  }

  /**
   * Claims the right to settle one agent and returns that settlement. The claim is published on the
   * runtime context before `settle` runs, so a second settler — a worker terminal record landing while
   * a cancellation is still awaiting the launch or the descendant cascade — awaits the same settlement
   * instead of starting a second cleanup that would settle the run with its own state.
   *
   * `claim()` is idempotent and safe to call again after an await, which matters when the runtime only
   * appears once the launch has settled.
   */
  private claimSettlement(
    agentId: string,
    terminal: TerminalAgentStatus,
    settle: (claim: () => { decided: TerminalAgentStatus; runtime: RuntimeContext | undefined }) => Promise<void>
  ): Promise<void> {
    const claimed = this.runtimes.get(agentId);
    if (claimed?.cleanup) return claimed.cleanup;
    let resolveSettlement!: () => void;
    let rejectSettlement!: (error: unknown) => void;
    const settlement = new Promise<void>((resolve, reject) => {
      resolveSettlement = resolve;
      rejectSettlement = reject;
    });
    const claim = (): { decided: TerminalAgentStatus; runtime: RuntimeContext | undefined } => {
      const runtime = this.runtimes.get(agentId);
      if (runtime) {
        this.decideTerminal(runtime, terminal);
        if (!runtime.cleanup) runtime.cleanup = settlement;
      }
      return { decided: this.decideTerminal(runtime, terminal), runtime };
    };
    claim();
    void settle(claim).then(() => resolveSettlement(), (error: unknown) => { rejectSettlement(error); });
    return settlement;
  }

  /**
   * Cancels, terminates and cleans up every unfinished agent of one principal bound to a connection:
   * its native-login runs and, with account admission on, every run admitted on it. With `scope`
   * (a revoked grant), only the runs admitted in that project end; native runs are never granted.
   */
  async cancelForConnection(ownerId: string, connectionId: string, scope?: { projectId: string }): Promise<void> {
    if (scope === undefined) {
      for (const record of this.repository.listActiveNativeRuns(ownerId, connectionId)) {
        await this.cancelOne(record, NATIVE_LOGIN_REVOKED_REASON, 'CANCELLED');
      }
    }
    for (const run of this.dependencies.accountAdmission?.admission.activeRuns(ownerId, connectionId, scope) ?? []) {
      const record = this.repository.findAgent(run.ownerId, run.workspaceId, run.agentId);
      if (record && !terminalStatuses.has(record.status)) await this.cancelOne(record, ACCOUNT_REVOKED_REASON, 'CANCELLED');
    }
  }

  /** The stored credential an owner's dashboard model profile revision pays with; null for a static profile. */
  private profileCredentialId(ownerId: string, profileId: string): string | null {
    const matched = this.modelProfiles?.listProfiles(ownerId)
      .find((candidate) => (candidate.id === profileId || candidate.activeRevisionId === profileId) && candidate.status === 'ACTIVE');
    return matched?.activeRevision?.credentialId ?? null;
  }

  private async cancelOne(
    record: AgentRecord,
    reason: string,
    terminal: 'CANCELLED' | 'TIMED_OUT' | 'LIMIT_EXCEEDED' | 'FAILED',
    cascade = true
  ): Promise<void> {
    const current = this.repository.findAgent(record.ownerId, record.workspaceId, record.id);
    if (!current || terminalStatuses.has(current.status)) return;
    const cancelling = current.status === 'CANCELLING' ? current : this.repository.transitionStatus({
      ownerId: current.ownerId, workspaceId: current.workspaceId, agentId: current.id, generation: current.generation,
      expectedStatuses: current.status === 'SPAWNING' ? ['SPAWNING'] : ['RUNNING'], status: 'CANCELLING',
      now: this.now(), cleanupReason: truncateUtf8(reason, AGENT_REASON_MAX_BYTES)
    });
    if (!cancelling) return;
    // Cancelling a mission root ends its mission first, so no member can join while the cascade runs.
    if (cascade && this.missions.member(current.id)?.isRoot) this.missions.closeMission(current.id, 'CANCELLED', this.now());
    this.launchAborts.get(current.id)?.abort();
    await this.claimSettlement(current.id, terminal, async (claim) => {
      await this.launches.get(current.id);
      // The runtime may only exist once the launch has settled, so the claim is retaken here.
      const { decided, runtime } = claim();
      if (cascade) await this.cancelDescendants(cancelling, reason);
      return await this.cleanup(cancelling, runtime, reason, decided);
    });
  }
  private async cancelDescendants(record: AgentRecord, reason: string): Promise<void> {
    const descendants = this.repository.descendants(record.ownerId, record.workspaceId, record.id)
      .filter((candidate) => !terminalStatuses.has(candidate.status));
    for (const descendant of descendants) await this.cancelOne(descendant, reason, 'CANCELLED', false);
  }

  /**
   * Sends a run its cancel. An owner cancel reserved a receipt for the generation, which the cancel
   * goes out under and records as sent; a runner-initiated cancel (deadline, limit) has none.
   */
  private async sendCancel(record: AgentRecord, runtime: RuntimeContext, reason: string): Promise<void> {
    const reserved = this.repository.cancelReceipt(record.ownerId, record.workspaceId, record.id, record.generation);
    const receipt = reserved?.state === 'RESERVED' && reserved.requestId !== null
      ? { ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id, generation: record.generation, idempotencyKey: reserved.idempotencyKey, requestId: reserved.requestId }
      : undefined;
    const requestId = receipt?.requestId ?? this.lifecycle.requestId();
    runtime.sentCommands.add(requestId);
    try {
      await this.lifecycle.deliver({ session: runtime.session, transport: runtime.channel }, { type: 'cancel', reason: reason.slice(0, 1_024) }, receipt,
        { now: () => this.now(), redact: (value) => redactLease(value, runtime.lease), requestId });
    } catch {
      // The run is cleaned up whether or not the cancel reached it; its receipt settles with the run.
    }
  }

  private async cleanup(
    record: AgentRecord,
    runtime: RuntimeContext | undefined,
    reason: string,
    terminal: TerminalAgentStatus
  ): Promise<void> {
    clearTimeout(runtime?.deadline);
    if (runtime) runtime.cleanupTerminal = terminal;
    this.cleanupTargets.set(record.id, terminal);
    try {
      const drainErrors: unknown[] = [];
      try {
        const revocation = revocationOf(await this.gateway.revokeAndDrain(record.gatewayLeaseId));
        this.traced(record, (traces) => traces.settled(traceKey(record), revocation?.settlement, this.now()));
        this.spendLedger.settle(record.gatewayLeaseId, revocation, this.now());
      } catch (error) {
        // The ledger row stays open, so the cleanup retry or the spend sweep settles it later.
        drainErrors.push(error);
      }
      if (runtime) {
        for (const pending of runtime.proxy.values()) pending.controller.abort(reason);
        await Promise.allSettled([...runtime.proxy.values()].map((pending) => pending.completion));
        if (!runtime.terminalSeen) await this.sendCancel(record, runtime, reason);
        await runtime.messageChain;
      }
      try {
        await this.launcher.cleanup(this.launchSpec(record), this.config.limits.cancellationGraceMs);
      } catch (error) {
        drainErrors.push(error);
      }
      try {
        runtime?.channel.closeInput();
        await runtime?.channel.drainWrites();
      } catch (error) {
        drainErrors.push(error);
      }
      if (drainErrors.length !== 0) {
        throw new Error(drainErrors.map((error) => safeError(error)).join('; '));
      }
      // The engine session ends only once the runtime is gone, so nothing writes to it afterwards.
      const runResumable = await this.sealRun(record, runtime, terminal);
      this.runtimes.delete(record.id);
      this.repository.clearCleanupRetry(record.ownerId, record.workspaceId, record.id, record.generation);
      const storedReason = this.storedTerminalReason(record, reason);
      const transitioned = this.repository.transitionStatus({
        ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id, generation: record.generation,
        expectedStatuses: record.status === 'CANCELLING' ? ['CANCELLING'] : [record.status],
        status: terminal, now: this.now(), terminalReason: storedReason,
        ...(terminal === 'INTERRUPTED' ? { outcomeUnknown: true } : {}),
        ...(runResumable ? { runResumable } : {})
      });
      if (!transitioned && !terminalStatuses.has(this.requireAgent(record.ownerId, record.workspaceId, record.id).status)) {
        throw new HarnessError('CONFLICT', 'agent terminal transition lost its lifecycle fence', 409, true);
      }
      // Nothing can answer for this run any more: its open receipts settle now, never resent.
      this.repository.settleRunReceipts({
        ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id, generation: record.generation,
        cancelled: terminal === 'CANCELLED', now: this.now()
      });
      if (transitioned) {
        this.traced(record, (traces) => traces.finish(traceKey(record), {
          terminal, reason, ledger: this.ledgerTotals(record), at: this.now()
        }));
        try {
          this.dependencies.onAgentTerminal?.({ ...record, status: terminal, terminalReason: storedReason });
        } catch {
          // A knowledge suggestion is advisory; failing to record one never affects the agent.
        }
        this.releaseIdleSandbox(record);
        // A mission whose root did not succeed admits no further member.
        if (terminal !== 'SUCCEEDED' && this.missions.member(record.id)?.isRoot) this.missions.closeMission(record.id, 'CLOSED', this.now());
      }
      this.settleMissionMember(record);
      this.cleanupTargets.delete(record.id);
    } catch (error) {
      const existing = this.repository.cleanupRetry(record.ownerId, record.workspaceId, record.id, record.generation);
      const { cleanupRetryLimit, cleanupRetryMaxDelayMs } = this.config.limits;
      // Past the limit the backoff stops growing, not the retries: the container may still exist.
      const exhausted = (existing?.attempts ?? 0) >= cleanupRetryLimit;
      const attempts = Math.min((existing?.attempts ?? 0) + 1, cleanupRetryLimit);
      const delay = exhausted
        ? cleanupRetryMaxDelayMs
        : Math.min(cleanupRetryMaxDelayMs, 1_000 * (2 ** Math.min(attempts - 1, 20)));
      this.repository.scheduleCleanupRetry({
        ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id, agentGeneration: record.generation,
        attempts, nextAttemptAt: this.now() + delay,
        lastError: truncateUtf8(safeError(error), AGENT_REASON_MAX_BYTES), updatedAt: this.now()
      });
      throw error;
    }
  }

  /**
   * Releases a durable run's session store and reports whether it still holds unfinished work. A
   * cancelled run is never resumable: a continuation cancels its leftover tasks instead. A failure
   * to read the store only reports nothing to resume; it never keeps the agent from ending.
   *
   * A store still over its size cap once closed leaves the session not continuable, since a
   * continuation would fail at its first commit to it. This is decided here, against the cap
   * configured now and the size after the close checkpointed the write-ahead log, rather than
   * when a mid-run commit saw the cap passed. It runs before the terminal transition seals the
   * session row, while the row is still active, and only after the runtime is gone and its
   * message chain drained, so no storage request of the run is still in flight.
   */
  private async sealRun(record: AgentRecord, runtime: RuntimeContext | undefined, terminal: TerminalAgentStatus): Promise<boolean> {
    // A runtime this release does not know has no session store it could seal.
    const engine = this.engines.find(record.runtime);
    if (engine?.capabilities.sessionHost !== 'runtime-store') return false;
    let sealed: { resumable: boolean; overCap: boolean };
    try {
      sealed = runtime
        ? await runtime.session.seal()
        : await engine.inspect(this.repository.lineageRoot(record.id));
    } catch {
      return false;
    }
    if (sealed.overCap) {
      try {
        this.repository.discontinueSession(record.id, this.now());
      } catch (error) {
        // A continuation then fails at its first commit instead; the run still ends.
        reportDurableWarning('durable session over its size cap could not be marked not continuable', record.id, error);
      }
    }
    return sealed.resumable && terminal !== 'CANCELLED';
  }

  private async finishTerminal(context: RuntimeContext, state: AgentStatus, reason: string | null): Promise<void> {
    const reported: TerminalAgentStatus = state === 'SPAWNING' || state === 'RUNNING' || state === 'CANCELLING' || state === 'WAITING_FOR_HUMAN' || state === 'CONTINUED' ? 'FAILED' : state;
    await this.claimSettlement(context.record.id, reported, async (claim) => {
      const { decided } = claim();
      const current = this.repository.findAgent(context.record.ownerId, context.record.workspaceId, context.record.id);
      if (!current || terminalStatuses.has(current.status)) return;
      if (current.status !== 'CANCELLING') {
        const cancelling = this.repository.transitionStatus({
          ownerId: current.ownerId, workspaceId: current.workspaceId, agentId: current.id, generation: current.generation,
          expectedStatuses: [current.status], status: 'CANCELLING', now: this.now(), cleanupReason: truncateUtf8(reason ?? 'agent settled', AGENT_REASON_MAX_BYTES)
        });
        if (!cancelling) return;
        context.record = cancelling;
      } else context.record = current;
      // A mission root that succeeds leaves its members running: the mission ends when they do, and
      // agent_verify reconciles their work. Any other ending still cascades.
      if (!(decided === 'SUCCEEDED' && this.missions.member(context.record.id)?.isRoot)) {
        await this.cancelDescendants(context.record, reason ?? `parent agent ${state.toLowerCase()}`);
      }
      return await this.cleanup(context.record, context, reason ?? `agent ${decided.toLowerCase()}`, decided);
    });
  }

  private async interrupt(record: AgentRecord, reason: string): Promise<void> {
    const current = this.repository.findAgent(record.ownerId, record.workspaceId, record.id);
    if (!current || terminalStatuses.has(current.status)) return;
    if (current.status !== 'CANCELLING') {
      const cancelling = this.repository.transitionStatus({
        ownerId: current.ownerId, workspaceId: current.workspaceId, agentId: current.id, generation: current.generation,
        expectedStatuses: [current.status], status: 'CANCELLING', now: this.now(), cleanupReason: truncateUtf8(reason, AGENT_REASON_MAX_BYTES)
      });
      if (!cancelling) return;
      await this.claimSettlement(record.id, 'INTERRUPTED', async (claim) => {
        await this.cancelDescendants(cancelling, reason);
        const { decided, runtime } = claim();
        return await this.cleanup(cancelling, runtime, reason, decided);
      }).catch(() => undefined);
    }
  }

  private async reconcileInterrupted(record: AgentRecord): Promise<void> {
    const current = record.status === 'CANCELLING' ? record : this.repository.transitionStatus({
      ownerId: record.ownerId, workspaceId: record.workspaceId, agentId: record.id, generation: record.generation,
      expectedStatuses: [record.status], status: 'CANCELLING', now: this.now(), cleanupReason: 'runner restart reconciliation'
    });
    if (!current) return;
    this.traced(current, (traces) => traces.markIncomplete(traceKey(current), 'runner_restart', this.now()));
    await this.cleanup(current, undefined, 'runner restart interrupted agent execution', 'INTERRUPTED');
  }

  /**
   * Notes that a held tool call named a PENDING owner approval, so the agent parks once that call settled.
   * Only a top-level preset agent whose session is recorded (so a continuation can take its work over),
   * with no live sub-agents and enough time left for a continuation, parks; any other agent only gets
   * the refusal and may retry the identical call after the owner decided.
   */
  private noteParking(context: RuntimeContext, record: AgentRecord, requestId: string, result: RunnerResponse): void {
    const approvalId = heldApprovalId(result);
    if (approvalId === null || context.parking || !this.parkEligible(record)) return;
    context.parking = { approvalId, requestId };
  }

  private parkEligible(record: AgentRecord): boolean {
    const port = this.dependencies.approvalPark;
    if (!port || !this.config.approvalParkEnabled || record.parentAgentId) return false;
    if (!this.repository.recordsSession(record.id)) return false;
    if (record.expiresAt - this.now() < this.config.limits.minTtlSeconds * 1_000) return false;
    if (this.repository.descendants(record.ownerId, record.workspaceId, record.id).some((child) => !terminalStatuses.has(child.status))) return false;
    return port.parkable(record.ownerId, record.workspaceId, record.id, record.generation);
  }

  /**
   * Parks an agent on the approval its held call named: its interactive run waits for a human, the park is
   * recorded, and the agent is cleaned up like a cancel (model lease revoked, container removed, session
   * sealed) while its workspace stays. The checks and the three writes run in one synchronous step, so no
   * other settlement of the agent interleaves with them.
   */
  private async park(context: RuntimeContext): Promise<void> {
    const parking = context.parking;
    const port = this.dependencies.approvalPark;
    if (!parking || !port) return;
    const { ownerId, workspaceId, id, generation } = context.record;
    const current = this.repository.findAgent(ownerId, workspaceId, id);
    const approval = port.approval(parking.approvalId);
    const now = this.now();
    if (!current || current.status !== 'RUNNING' || current.generation !== generation || context.cleanup
      || approval?.state !== 'PENDING' || approval.expiresAt <= now) {
      context.parking = undefined;
      return;
    }
    if (!port.holdRun(ownerId, workspaceId, id, generation, parking.approvalId)) {
      context.parking = undefined;
      return;
    }
    this.parks.park({
      agentId: id, ownerId, workspaceId, workspaceGeneration: current.workspaceGeneration,
      rootAgentId: this.repository.lineageRoot(id), approvalId: parking.approvalId,
      remainingTtlMs: current.expiresAt - now, expiresAt: approval.expiresAt
    }, now);
    const cancelling = this.repository.transitionStatus({
      ownerId, workspaceId, agentId: id, generation, expectedStatuses: ['RUNNING'], status: 'CANCELLING', now, cleanupReason: PARK_REASON
    });
    if (!cancelling) {
      this.parks.cancel(id, now);
      port.failRun(ownerId, workspaceId, id, generation, 'CODING_AGENT_FAILED:LOST');
      context.parking = undefined;
      return;
    }
    await this.claimSettlement(id, 'CANCELLED', async (claim) => {
      const { decided, runtime } = claim();
      return await this.cleanup(cancelling, runtime, PARK_REASON, decided);
    });
  }

  /**
   * Follows the owner's decision on an approval a parked agent waits for: an approve continues it, a deny
   * fails it, and an expiry fails it as expired or, when the action no longer matched, as stale.
   */
  async onApprovalSettled(approvalId: string, state: string, expiry: string | null): Promise<void> {
    const park = this.parks.byApproval(approvalId);
    if (!park || (park.state !== 'PARKED' && park.state !== 'RESUMING')) return;
    // CONSUMED here means Approve & Remember: the remembered rule lets the held call through, so the
    // continuation retries it without the approval.
    if (state === 'APPROVED' || state === 'CONSUMED') return await this.resumeParked(park);
    if (state === 'DENIED') return this.failPark(park, 'APPROVAL_DENIED');
    if (state === 'EXPIRED') this.failPark(park, expiry === 'APPROVAL_STALE' ? 'APPROVAL_STALE' : 'APPROVAL_EXPIRED');
  }

  private failPark(park: AgentParkRecord, code: AgentParkErrorCode): void {
    if (!this.parks.fail(park.agentId, code, this.now())) return;
    const generation = this.repository.findAgent(park.ownerId, park.workspaceId, park.agentId)?.generation ?? 1;
    this.dependencies.approvalPark?.failRun(park.ownerId, park.workspaceId, park.agentId, generation, code);
  }

  /** Fails a park that can no longer be continued and expires its approval if the owner has not decided it yet. */
  private abandonPark(park: AgentParkRecord, code: AgentParkErrorCode): void {
    if (this.dependencies.approvalPark?.approval(park.approvalId)?.state === 'PENDING') {
      this.dependencies.approvalPark.expireApproval(park.approvalId, 'APPROVAL_STALE');
    }
    this.failPark(park, code);
  }

  private resumeParked(park: AgentParkRecord): Promise<void> {
    const inFlight = this.resuming.get(park.agentId);
    if (inFlight) return inFlight;
    const run = this.runResume(park).finally(() => this.resuming.delete(park.agentId));
    this.resuming.set(park.agentId, run);
    return run;
  }

  /**
   * Spawns the continuation of an approved parked agent. The spawn is idempotent by approval, so a
   * crash or a retryable refusal leaves the park RESUMING and the reconciler retries it with the same
   * request. The continuation gets the parked agent's remaining budget and a fixed prompt to retry the
   * held call, which the broker then lifts once, after the gate re-ran it live.
   */
  private async runResume(park: AgentParkRecord): Promise<void> {
    if (park.state === 'PARKED' && !this.parks.claimResume(park.agentId, this.now())) return;
    if (this.parks.get(park.agentId)?.state !== 'RESUMING') return;
    const predecessor = this.repository.findAgent(park.ownerId, park.workspaceId, park.agentId);
    // The parked agent's cleanup is still running; the reconciler retries once it ended.
    if (predecessor && !terminalStatuses.has(predecessor.status)) return;
    const workspace = this.store.byOwnerAndId(park.ownerId, park.workspaceId);
    if (!predecessor || !workspace || workspace.status !== 'ACTIVE' || workspace.generation !== park.workspaceGeneration) {
      return this.failPark(park, 'APPROVAL_STALE');
    }
    const budget = this.resumeBudget(predecessor, park);
    if (!budget) return this.failPark(park, 'APPROVAL_STALE');
    let successorId: string;
    try {
      const response = await this.spawn(park.ownerId, workspace, {
        workspaceId: park.workspaceId,
        idempotencyKey: `approval-resume:${park.approvalId}`,
        continueFrom: predecessor.id,
        proxyOperations: predecessor.proxyOperations,
        prompt: resumePrompt(park.approvalId),
        ...budget
      }, { resume: { predecessor } });
      successorId = (response.data as { agentId: string }).agentId;
    } catch (error) {
      if (error instanceof HarnessError && error.retryable) return;
      return this.failPark(park, 'APPROVAL_STALE');
    }
    if (!this.parks.continued(park.agentId, successorId, this.now())) {
      // The owner cancelled the parked agent while its continuation was being admitted.
      const successor = this.repository.findAgent(park.ownerId, park.workspaceId, successorId);
      if (successor) await this.cancelOne(successor, 'cancelled by owner', 'CANCELLED').catch(() => undefined);
    }
  }

  /** What the parked agent had left: its time when it parked, and its token and cost budget minus its usage. */
  private resumeBudget(predecessor: AgentRecord, park: AgentParkRecord): Record<string, number> | null {
    const used = this.ledgerTotals(predecessor);
    if (!used) return null;
    const ttlSeconds = Math.min(this.config.limits.maxTtlSeconds, Math.floor(park.remainingTtlMs / 1_000));
    const budget = {
      ttlSeconds,
      maxOutputBytes: predecessor.budget.maxOutputBytes,
      maxInputTokens: predecessor.budget.maxInputTokens - used.inputTokens,
      maxOutputTokens: predecessor.budget.maxOutputTokens - used.outputTokens,
      maxCostMicros: predecessor.budget.maxCostMicros - used.costMicros
    };
    if (ttlSeconds < this.config.limits.minTtlSeconds || budget.maxInputTokens < 1 || budget.maxOutputTokens < 1 || budget.maxCostMicros < 1) return null;
    return budget;
  }

  /**
   * Settles parks whose decision or workspace changed while no listener saw it (a runner restart, a
   * resume that was refused for a retryable reason, a workspace that went away). Throttled; bounded per pass.
   */
  private async reconcileParks(now: number): Promise<void> {
    const port = this.dependencies.approvalPark;
    if (!port || now - this.lastParkReconcileAt < PARK_RECONCILE_INTERVAL_MS) return;
    this.lastParkReconcileAt = now;
    for (const park of this.parks.open(PARK_RECONCILE_BATCH)) {
      if (this.resuming.has(park.agentId)) continue;
      const approval = port.approval(park.approvalId);
      const workspace = this.store.byOwnerAndId(park.ownerId, park.workspaceId);
      if (!approval) {
        this.failPark(park, 'APPROVAL_STALE');
      } else if (!workspace || workspace.status !== 'ACTIVE' || workspace.generation !== park.workspaceGeneration) {
        this.abandonPark(park, 'APPROVAL_STALE');
      } else if (park.state === 'RESUMING' || approval.state === 'APPROVED' || approval.state === 'CONSUMED') {
        await this.resumeParked(park).catch(() => undefined);
      } else if (approval.state === 'DENIED') {
        this.failPark(park, 'APPROVAL_DENIED');
      } else if (approval.state !== 'PENDING') {
        this.failPark(park, 'APPROVAL_EXPIRED');
      }
    }
  }

  private async reap(): Promise<void> {
    const now = this.now();
    // Missions first: a member past its mission deadline ends with that reason, not as a TTL expiry.
    await this.reapMissions(now);
    for (const workspace of this.store.active()) {
      const generation = workspace.status === 'REAPING'
        ? Math.max(1, workspace.generation - 1)
        : workspace.generation;
      const records = this.repository.listActiveAgents(workspace.ownerId, workspace.id, generation);
      for (const record of records) {
        if (record.status !== 'CANCELLING' && record.expiresAt <= now) {
          await this.cancelOne(record, 'agent TTL expired', 'TIMED_OUT').catch(() => undefined);
        }
      }
      for (const retry of this.repository.listCleanupRetries(workspace.ownerId, workspace.id, now, 100)) {
        const record = this.repository.findAgent(retry.ownerId, retry.workspaceId, retry.agentId);
        if (record?.status !== 'CANCELLING') continue;
        const runtime = this.runtimes.get(record.id);
        const cleanup = this.cleanup(
          record,
          runtime,
          record.cleanupReason ?? 'cleanup retry',
          runtime?.cleanupTerminal ?? this.cleanupTargets.get(record.id) ?? 'INTERRUPTED'
        );
        if (runtime) runtime.cleanup = cleanup;
        await cleanup.catch(() => undefined);
      }
    }
    await this.reconcileParks(now);
    this.repository.maintainClosedWorkspaces(now);
    const purgedLineages: string[] = [];
    try {
      this.repository.purgeExpiredSessions(now, 100, purgedLineages);
      this.repository.purgeExpiredReceipts(now);
    } catch {
      // A busy store only delays retention to the next tick; it must not skip the spend sweep.
    }
    // A removal that fails stays queued, since its purged sessions are never selected again, and a
    // store that keeps failing must not hold back the removal of the others.
    for (const lineageRootId of purgedLineages) this.purgedLineageStores.add(lineageRootId);
    for (const lineageRootId of [...this.purgedLineageStores]) {
      try {
        await this.durableSessions.delete(lineageRootId);
        this.purgedLineageStores.delete(lineageRootId);
      } catch {
        // Retried on the next tick.
      }
    }
    if (now - this.lastSpendSweepAt >= SPEND_SWEEP_INTERVAL_MS) void this.sweepSpend(SPEND_SWEEP_MIN_AGE_MS);
  }

  /**
   * Ends missions past their deadline, cancelling their active members deepest first, and settles
   * pool reservations whose cleanup could not settle them. Never rejects.
   */
  private async reapMissions(now: number): Promise<void> {
    try {
      for (const mission of this.missions.expiredMissions(now)) {
        const active = this.missions.members(mission.rootAgentId)
          .map((member) => this.repository.findAgent(mission.ownerId, mission.workspaceId, member.agentId))
          .filter((record): record is AgentRecord => record !== undefined && !terminalStatuses.has(record.status));
        this.missions.closeMission(mission.rootAgentId, active.length === 0 ? 'CLOSED' : 'CANCELLED', now);
        if (active.length === 0) continue;
        // Deepest members first (the descendant cascade's post-order), then the root itself.
        const root = this.repository.findAgent(mission.ownerId, mission.workspaceId, mission.rootAgentId);
        if (!root) continue;
        await this.cancelDescendants(root, MISSION_DEADLINE_TERMINAL_REASON).catch(() => undefined);
        await this.cancelOne(root, MISSION_DEADLINE_TERMINAL_REASON, 'CANCELLED', false).catch(() => undefined);
      }
      for (const pending of this.missions.unsettledFinishedMembers(100)) {
        const record = this.repository.findAgent(pending.ownerId, pending.workspaceId, pending.agentId);
        if (record) this.settleMissionMember(record);
        // A member whose agent row is gone is charged its whole reservation.
        else this.missions.settleMember(pending.agentId, { costMicros: Number.MAX_SAFE_INTEGER, inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER }, now);
      }
      for (const mission of this.missions.missionsToSweep()) await this.sweepMissionWorktrees(mission, now);
    } catch {
      // A busy store only delays the mission sweep to the next tick.
    }
  }

  /**
   * Removes a closed mission's worktrees once all its members have settled, scoped to that mission's
   * own worktree names. The worker removes only a clean worktree whose branch the checkout already
   * contains; any other (a failed member's work, an unverified one) stays until the workspace closes.
   * One attempt per mission: whatever it cannot remove is kept, never forced.
   */
  private async sweepMissionWorktrees(mission: NonNullable<ReturnType<AgentMissionStore['mission']>>, now: number): Promise<void> {
    const names = this.missions.members(mission.rootAgentId)
      .flatMap((member) => member.worktree && member.worktree.state !== 'FAILED' ? [member.worktree.name] : []);
    const git = this.dependencies.missionGit;
    const root = this.repository.findAgent(mission.ownerId, mission.workspaceId, mission.rootAgentId);
    let removed = 0;
    if (names.length > 0 && git && root) {
      try {
        const result = await git.removeWorktrees(
          { ownerId: mission.ownerId, workspaceId: mission.workspaceId, workspaceGeneration: root.workspaceGeneration },
          names
        );
        removed = result.removed.length;
      } catch {
        // A closed workspace or a failed Git step keeps the worktrees; the workspace close removes them.
      }
    }
    this.missions.markWorktreesSwept(mission.rootAgentId, removed, now);
  }

  /**
   * Releases a finished member's pool reservation and charges what it used: the gateway's settled
   * charge (never less than the usage the run reported), or its whole cost cap while the lease
   * settlement is unreconciled. A lease that is still open waits for the next sweep.
   */
  private settleMissionMember(record: AgentRecord): void {
    try {
      const member = this.missions.member(record.id);
      if (member?.state !== 'RESERVED') return;
      const current = this.repository.findAgent(record.ownerId, record.workspaceId, record.id);
      if (current && !terminalStatuses.has(current.status)) return;
      const entry = this.spendLedger.find(record.gatewayLeaseId);
      if (entry && (entry.state === 'reserved' || entry.state === 'issuing')) return;
      const usage = this.repository.usage(record.ownerId, record.workspaceId, record.id, record.generation);
      const costMicros = entry && (entry.state === 'settled' || entry.state === 'released')
        ? Math.max(entry.chargedMicros ?? 0, usage.costMicros)
        : record.budget.maxCostMicros;
      this.missions.settleMember(record.id, { costMicros, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }, this.now());
    } catch {
      // The reaper retries an unsettled member.
    }
  }

  /**
   * Settles spend ledger rows whose agent is terminal or gone but whose lease was never
   * settled, for example after a crash between issue and revoke. Revoke is idempotent and
   * the gateway keeps settlements for a day, so retrying it either finds the settlement or
   * closes the row by the conservative rules in ModelSpendLedger.settle. A revoke that fails
   * leaves the row open, still committed at its cap, for the next sweep.
   */
  private async sweepSpend(minAgeMs: number): Promise<void> {
    if (this.stopping) return;
    this.spendSweep ??= this.runSpendSweep(minAgeMs).finally(() => { this.spendSweep = undefined; });
    await this.spendSweep;
  }

  /** Never rejects: a row that cannot be read, revoked, or settled simply stays open, committed at its cap. */
  private async runSpendSweep(minAgeMs: number): Promise<void> {
    const now = this.now();
    this.lastSpendSweepAt = now;
    let open: ReturnType<ModelSpendLedger['listOpen']>;
    try {
      open = this.spendLedger.listOpen(now - minAgeMs, this.config.limits.globalActive + 100);
    } catch (error) {
      reportSpendSweepFailure('list', error);
      return;
    }
    for (const entry of open) {
      try {
        const agent = this.repository.findAgent(entry.principalId, entry.workspaceId, entry.agentId);
        if (agent && !terminalStatuses.has(agent.status)) continue;
        let revocation: AgentLeaseRevocation | undefined;
        try {
          revocation = revocationOf(await this.gateway.revokeAndDrain(entry.leaseId));
        } catch {
          // The gateway is unreachable; the next sweep retries.
          continue;
        }
        this.spendLedger.settle(entry.leaseId, revocation, this.now());
      } catch (error) {
        reportSpendSweepFailure('settle', error);
      }
    }
    try {
      this.spendLedger.prune(now);
    } catch (error) {
      reportSpendSweepFailure('prune', error);
    }
  }

  private reconcileUsage(
    context: RuntimeContext,
    usage: { input: number; output: number; cost: number; cacheRead?: number | undefined; cacheWrite?: number | undefined }
  ): void {
    const current = {
      input: usage.input,
      output: usage.output,
      costMicros: Math.max(0, Math.floor(usage.cost * 1_000_000))
    };
    const delta = {
      inputTokens: Math.max(0, current.input - context.lastUsage.input),
      outputTokens: Math.max(0, current.output - context.lastUsage.output),
      costMicros: Math.max(0, current.costMicros - context.lastUsage.costMicros)
    };
    this.repository.addUsage(context.record.ownerId, context.record.workspaceId, context.record.id, context.record.generation, {
      ...delta,
      wallTimeMs: Math.max(0, this.now() - context.lastUsage.wallAt)
    }, { runnerEpoch: this.epoch });
    context.lastUsage = { ...current, wallAt: this.now() };
    // The trace receives exactly the deltas charged to the usage ledger, so the two reconcile.
    this.traced(context.record, (traces) => traces.observeUsage(traceKey(context.record), {
      ...delta, cacheReadTotal: usage.cacheRead, cacheWriteTotal: usage.cacheWrite
    }, this.now()));
  }

  /**
   * The terminal reason as stored: redacted whole, then cut to the stored byte bound on a code-point
   * boundary, so a cut can neither split a secret nor overrun the bound with non-ASCII text.
   */
  private storedTerminalReason(record: AgentRecord, reason: string): string {
    const redact = this.dependencies.redactTerminalReason;
    if (!redact) return truncateUtf8(reason, AGENT_REASON_MAX_BYTES);
    let redacted: string | undefined;
    try {
      redacted = redact(record, reason);
    } catch {
      redacted = undefined;
    }
    return truncateUtf8(redacted ?? 'terminal reason withheld: its secrets could not be redacted', AGENT_REASON_MAX_BYTES);
  }

  /**
   * Feeds a turn end into the admitted account's health. Like a trace hook, a failure here is
   * contained and never changes the agent's lifecycle.
   */
  private observeAccountHealth(record: AgentRecord, event: unknown): void {
    const observe = this.dependencies.accountAdmission?.observeTurn;
    if (!observe || typeof event !== 'object' || event === null) return;
    const { kind, phase, outcome, errorClass } = event as Record<string, unknown>;
    if (kind !== 'lifecycle' || phase !== 'turn_ended') return;
    // Only these two fields are read: anything else in the event, such as an upstream status the
    // agent claims, is ignored. Provider statuses come from the gateway below.
    const signal = {
      outcome: typeof outcome === 'string' ? outcome : undefined,
      errorClass: typeof errorClass === 'string' ? errorClass : undefined
    };
    try {
      observe(record.ownerId, record.id, record.generation, signal);
    } catch {
      // Health is advisory for later admissions; the run continues.
    }
    // A successful or locally cancelled turn needs no read. Withholding a failed turn only keeps faults
    // out of the agent's own principal's breaker.
    if (signal.outcome === 'aborted') return;
    if (signal.outcome !== undefined && SUCCESSFUL_TURN_OUTCOMES.has(signal.outcome) && signal.errorClass === undefined) return;
    void this.relayUpstreamFaults(record);
  }

  /**
   * Reads the provider 5xx statuses the gateway recorded on the run's lease since the last read
   * and feeds those of the run's own profile into its account's breaker. One read per run at a
   * time; a failed read is dropped, as health is advisory. Re-reading an entry is harmless,
   * because the breaker counts each run at most once.
   */
  private async relayUpstreamFaults(record: AgentRecord): Promise<void> {
    const relay = this.dependencies.accountAdmission?.relayUpstreamStatuses;
    const readFaults = this.gateway.upstreamFaults?.bind(this.gateway);
    if (!relay || !readFaults) return;
    const key = `${record.id}:${record.generation}`;
    const leaseId = record.gatewayLeaseId;
    const cursor = this.upstreamFaultCursors.get(key);
    if (cursor?.reading) return;
    const after = cursor?.leaseId === leaseId ? cursor.after : 0;
    this.upstreamFaultCursors.delete(key);
    this.upstreamFaultCursors.set(key, { leaseId, after, reading: true });
    if (this.upstreamFaultCursors.size > MAX_UPSTREAM_FAULT_CURSORS) {
      const oldest = this.upstreamFaultCursors.keys().next().value;
      if (oldest !== undefined) this.upstreamFaultCursors.delete(oldest);
    }
    let next = after;
    try {
      await relay(record.ownerId, record.id, record.generation, async () => {
        const result = await readFaults(leaseId, after);
        next = Math.max(after, result.sequence);
        // Faults of another profile on the lease (a failover target) belong to another account, and a
        // fault older than a breaker streak would only revive a streak that already lapsed.
        const since = this.now() - DEFAULT_ACCOUNT_HEALTH_POLICY.streakResetMs;
        return result.faults.filter((fault) => fault.profileId === record.profileId && fault.at >= since).map((fault) => fault.status);
      });
    } catch {
      // The gateway may be restarting; the next failed turn reads again.
    } finally {
      if (this.upstreamFaultCursors.has(key)) this.upstreamFaultCursors.set(key, { leaseId, after: next, reading: false });
    }
  }

  /**
   * Runs one trace hook. A trace failure is contained here: it downgrades the trace to partial
   * coverage and is never allowed to change the agent's lifecycle.
   */
  private traced(record: { id: string; generation: number }, hook: (traces: AgentTraceHooks) => void): void {
    const traces = this.dependencies.traceRecorder;
    if (!traces) return;
    try {
      hook(traces);
    } catch (error) {
      try {
        traces.degrade(traceKey(record), error);
      } catch {
        // The recorder itself is unavailable; the agent continues untraced.
      }
    }
  }

  private ledgerTotals(record: AgentRecord): { inputTokens: number; outputTokens: number; costMicros: number } | null {
    try {
      const usage = this.repository.usage(record.ownerId, record.workspaceId, record.id, record.generation);
      return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costMicros: usage.costMicros };
    } catch {
      return null;
    }
  }

  private appendLogOrLimit(record: AgentRecord, type: string, content: string): void {
    try {
      this.repository.appendLog(record.ownerId, record.workspaceId, record.id, record.generation, type, content.slice(0, 65_536), this.now());
    } catch (error) {
      if (error instanceof HarnessError && error.code === 'LIMIT_EXCEEDED') {
        this.traced(record, (traces) => traces.budget(traceKey(record), { phase: 'limit', limit: 'output_bytes', at: this.now() }));
        // `cleanup` rethrows so a durable retry can be scheduled, and this write path has no caller to
        // observe that rejection. Swallow it here; the retry row and the audit trail carry the failure.
        void this.cancelOne(record, error.message, 'LIMIT_EXCEEDED').catch(() => undefined);
        return;
      }
      throw error;
    }
  }

  private requireRunnable(expected: AgentRecord): AgentRecord {
    const workspace = this.store.byId(expected.workspaceId);
    const record = this.repository.findAgent(expected.ownerId, expected.workspaceId, expected.id);
    const now = this.now();
    if (!workspace || workspace.ownerId !== expected.ownerId || workspace.generation !== expected.workspaceGeneration
      || workspace.status !== 'ACTIVE' || !this.hostsAgents(workspace) || workspace.expiresAt <= now
      || !record || record.generation !== expected.generation || record.runtimeEpoch !== this.epoch
      || record.status !== 'RUNNING' || record.expiresAt <= now) {
      throw new HarnessError('EXPIRED', 'agent tool execution lost its lifecycle fence', 410, false);
    }
    return record;
  }

  private lookup(ownerId: string, workspaceId: string, input: Record<string, unknown>): AgentRecord | AgentTombstone {
    const record = input.agentId
      ? this.repository.findAgent(ownerId, workspaceId, input.agentId as string)
      : this.repository.findByIdempotency(ownerId, workspaceId, input.idempotencyKey as string);
    if (record) return record;
    const tombstone = input.agentId
      ? this.repository.findTombstone(ownerId, workspaceId, input.agentId as string, this.now())
      : this.repository.findTombstoneByIdempotency(ownerId, workspaceId, input.idempotencyKey as string, this.now());
    if (!tombstone) throw new HarnessError('NOT_FOUND', 'agent was not found in this workspace', 404, false);
    return tombstone;
  }
  private requireAgent(ownerId: string, workspaceId: string, agentId: string): AgentRecord {
    const record = this.repository.findAgent(ownerId, workspaceId, agentId);
    if (!record) throw new HarnessError('NOT_FOUND', 'agent was not found in this workspace', 404, false);
    return record;
  }

  // Cache prices resolve through the same defaults the gateway snapshot uses, so the
  // agent's self-reported cost never treats cached usage as free. The agent reports
  // base-tier prices only; the gateway charges long-prompt tiers.
  /**
   * A continuation runs on its predecessor's profile: the replayed transcript was produced by that
   * model, and replaying it into another provider or model is not supported. An omitted profileId
   * inherits it; a profileId that resolves to anything else is refused.
   */
  private continuationProfile(ownerId: string, workspaceId: string, continueFrom: string, requested: string | undefined): PricedAgentModelProfile {
    const predecessor = this.repository.findAgent(ownerId, workspaceId, continueFrom);
    if (!predecessor) throw new HarnessError('NOT_FOUND', 'the agent to continue was not found in this workspace', 404, false);
    let inherited: PricedAgentModelProfile;
    try {
      inherited = this.profile(predecessor.profileId, ownerId);
    } catch {
      throw new HarnessError('CONFLICT', 'the model profile of the agent to continue is no longer enabled', 409, false);
    }
    if (requested !== undefined && this.profile(requested, ownerId).id !== inherited.id) {
      throw new HarnessError('INVALID_INPUT', 'a continuation runs on the model profile of the agent it continues; omit profileId or pass that profile');
    }
    return inherited;
  }

  /**
   * The owner's default profile for a spawn that names none. Without a usable default the spawn fails
   * closed and points the caller at the Dashboard Models page; it never falls back to another profile.
   */
  private defaultProfile(ownerId: string): PricedAgentModelProfile {
    const configure = (reason: string) => new HarnessError(
      'INVALID_INPUT',
      `profileId was omitted and ${reason}; pass profileId, or ask the owner to set an active default model profile on the Dashboard Models page`,
      400,
      false,
      { resumeAction: 'dashboard:models' }
    );
    const defaultProfileId = this.modelProfiles?.getDefaultProfile(ownerId).profileId ?? null;
    if (defaultProfileId === null) throw configure('no default model profile is set');
    const saved = this.modelProfiles?.listProfiles(ownerId).find((candidate) => candidate.id === defaultProfileId);
    if (!saved || saved.status !== 'ACTIVE' || !saved.activeRevision) throw configure('the default model profile is not active');
    return this.profile(defaultProfileId, ownerId);
  }

  private profile(id: string, ownerId?: string): PricedAgentModelProfile {
    if (ownerId && this.modelProfiles) {
      const activeProfiles = this.modelProfiles.listProfiles(ownerId);
      const matched = activeProfiles.find((p: AgentModelProfileMetadata) => (p.id === id || p.activeRevisionId === id) && p.status === 'ACTIVE');
      if (matched && matched.activeRevision) {
        const rev = matched.activeRevision;
        // A missing credential resolves as `custom`, the most conservative defaults.
        const provider = this.modelProfiles.getCredentialProvider(ownerId, rev.credentialId) ?? 'custom';
        const pricing = resolveEffectivePricing(rev.pricing, routePriceBasis(provider, rev.apiMode));
        return {
          id: rev.id,
          spendProfileKey: savedProfileSpendKey(matched.id),
          revisionId: rev.id,
          displayName: matched.displayName,
          provider: rev.model,
          model: rev.model,
          apiMode: rev.apiMode,
          inputMicrosPerMillionTokens: pricing.inputMicrosPerMillionTokens,
          outputMicrosPerMillionTokens: pricing.outputMicrosPerMillionTokens,
          cacheReadMicrosPerMillionTokens: pricing.cacheReadMicrosPerMillionTokens,
          cacheWriteMicrosPerMillionTokens: pricing.cacheWriteMicrosPerMillionTokens,
          maxInputTokens: rev.limits.maxInputTokens,
          maxOutputTokens: rev.limits.maxOutputTokens,
          maxCostMicros: rev.limits.maxCostMicros,
          maxProxyOperations: rev.maxProxyOperations,
          ...(rev.thinkingLevel ? { thinkingLevel: rev.thinkingLevel } : {}),
          imageInput: rev.imageInput === true,
          catalog: this.catalogCapabilities(provider, rev.model)
        };
      }
    }
    const staticProfile = this.config.profiles.find((candidate) => candidate.id === id);
    if (!staticProfile) throw new HarnessError('INVALID_INPUT', 'unknown agent model profile');
    // The gateway charges a static profile's unknown cache prices at its input
    // price, whatever the provider or API mode, so the agent reports the same prices.
    const pricing = resolveEffectivePricing(staticProfile, { billsCacheWrites: false });
    return {
      ...staticProfile,
      cacheReadMicrosPerMillionTokens: pricing.cacheReadMicrosPerMillionTokens,
      cacheWriteMicrosPerMillionTokens: pricing.cacheWriteMicrosPerMillionTokens,
      spendProfileKey: staticProfileSpendKey(staticProfile.id),
      revisionId: null
    };
  }

  private catalogCapabilities(provider: ModelProviderKind, model: string): CachedModelCapabilities | undefined {
    try {
      return this.dependencies.modelCapabilities?.(provider, model);
    } catch {
      // The catalog only narrows the window; without it the profile and budget still bound it.
      return undefined;
    }
  }

  /** The run records and admitted accounts of a listed page: one query each, whatever the page size. */
  private runRecordPage(ownerId: string, workspaceId: string, agentIds: readonly string[]): RunRecordPage {
    const records = this.repository.findRunRecords(ownerId, workspaceId, agentIds);
    let admitted = new Map<string, string>();
    if (records.size > 0) {
      const withRecord = [...new Set([...records.keys()].map((key) => key.slice(0, key.lastIndexOf(':'))))];
      try {
        admitted = this.dependencies.accountAdmission?.admittedConnectionIds?.(ownerId, withRecord) ?? admitted;
      } catch {
        admitted = new Map();
      }
    }
    return { records, admitted };
  }

  private publicStatus(record: AgentRecord, runRecords?: RunRecordPage) {
    const park = record.status === 'CANCELLED' ? this.parks.get(record.id) : undefined;
    const projection = park ? parkProjection(park) : undefined;
    return {
      agentId: record.id,
      workspaceId: record.workspaceId,
      parentAgentId: record.parentAgentId,
      profileId: record.profileId,
      proxyOperations: record.proxyOperations,
      status: projection?.status ?? record.status,
      generation: record.generation,
      createdAt: new Date(record.createdAt).toISOString(),
      startedAt: record.startedAt === null ? null : new Date(record.startedAt).toISOString(),
      terminalAt: record.terminalAt === null || projection?.status === 'WAITING_FOR_HUMAN' ? null : new Date(record.terminalAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
      budget: record.budget,
      usage: this.repository.usage(record.ownerId, record.workspaceId, record.id, record.generation),
      lease: this.leaseAccounting(record),
      lineageSpend: this.lineageSpend(record),
      terminalReason: record.terminalReason,
      terminalReasonCode: projection ? projection.terminalReasonCode : classifyTerminalReason(record),
      outcomeUnknown: record.outcomeUnknown,
      ...this.sessionFields(record),
      // Only a non-default engine is named, so the status of a coding-runtime agent is unchanged.
      ...(this.engines.isDefault(record.runtime) ? {} : { runtime: record.runtime }),
      ...this.runRecordField(record, runRecords),
      ...this.governedRun(record),
      ...(projection?.status === 'WAITING_FOR_HUMAN' ? { pendingApprovalId: park!.approvalId } : {}),
      ...(projection?.status === 'CONTINUED' ? { continuedBy: park!.continuedBy } : {}),
      ...this.missionStatus(record)
    };
  }

  /** Mission fields appear only for a mission member; supervision once the guard saw a failure or the Decision Plane advised. */
  private missionStatus(record: AgentRecord) {
    const member = this.missions.member(record.id);
    const summary = member ? this.missions.summary(member.rootAgentId) : undefined;
    const runtime = this.runtimes.get(record.id);
    const supervision = runtime?.stuckLoop.state();
    const advice = runtime?.supervision.advice;
    return {
      ...(summary ? { mission: summary } : {}),
      ...(member?.worktree ? { worktree: member.worktree } : {}),
      ...(supervision && (supervision.repeatedFailures > 0 || supervision.steered || advice)
        ? { supervision: { ...supervision, ...(advice ? { advice } : {}) } }
        : {})
    };
  }

  /** Only an agent spawned with a capability preset carries its governed run. */
  private governedRun(record: AgentRecord): { governedRun?: AgentGovernedRun } {
    const run = this.dependencies.governedRunFor?.(record.ownerId, record.workspaceId, record.id, record.generation);
    return run ? { governedRun: run } : {};
  }

  /** Session fields appear only for an agent spawned with session persistence. */
  /**
   * The enforced gateway lease accounting for one agent. `usage` reports what the provider billed;
   * this reports the reservation the runner admitted and what the gateway's frozen settlement
   * charged, so a caller can tell an exhausted lease bound from an exhausted provider credit.
   * Null when the ledger holds no row for the lease.
   */
  private leaseAccounting(record: AgentRecord): AgentLeaseAccounting | null {
    const entry = this.spendLedger.find(record.gatewayLeaseId);
    if (!entry) return null;
    return {
      state: entry.state,
      reservedMicros: entry.reservedMicros,
      chargedMicros: entry.chargedMicros,
      tokens: entry.tokens,
      settledAt: entry.settledAt === null ? null : new Date(entry.settledAt).toISOString()
    };
  }

  private lineageSpend(record: AgentRecord): AgentLineageSpend | null {
    const entry = this.spendLedger.find(record.gatewayLeaseId);
    if (!entry) return null;
    const lineageRootId = entry.lineageRootId ?? this.repository.spendLineageRoot(
      record.ownerId,
      record.workspaceId,
      record.id,
      (leaseId) => this.spendLedger.find(leaseId)?.lineageRootId ?? null
    );
    const totals = this.spendLedger.lineageTotals(record.ownerId, lineageRootId);
    const limitMicros = this.config.limits.maxCostMicrosPerLineage ?? null;
    return {
      lineageRootId: AgentIdSchema.parse(lineageRootId),
      settledMicros: totals.settledMicros,
      reservedMicros: totals.reservedMicros,
      unreconciledMicros: totals.unreconciledMicros,
      committedMicros: totals.committedMicros,
      limitMicros,
      remainingMicros: limitMicros === null ? null : Math.max(0, limitMicros - totals.committedMicros)
    };
  }

  private sessionStatus(record: AgentRecord) {
    const session = this.repository.findSession(record.id);
    if (!session) return {};
    // A durable lineage the previous engine wrote is sealed on this release, though its row is kept
    // as it was, so that a rollback to that engine can still continue it.
    // A runtime this release does not know is projected neutrally: not sealed, nothing to resume.
    const engine = this.engines.find(record.runtime);
    const sealed = engine?.sealedLineage(this.repository.lineageRoot(record.id)) ?? false;
    return {
      session: {
        persisted: session.state !== 'PURGED',
        continuable: session.state === 'SEALED' && session.continuable && !sealed,
        messages: session.messageCount,
        bytes: session.bytes
      },
      // A run is never resumed in place; a sealed session is continued by a new agent. Only a
      // durable agent can leave unfinished work that the continuation resumes, and only while the
      // session can still be continued.
      run: { resumable: (engine?.capabilities.resumesUnfinishedWork ?? false) && session.runResumable && session.continuable && !sealed },
      continuedFrom: session.continuedFrom
    };
  }


  /**
   * The canonical session of an agent and its four separate continuity claims (ADR 0017). The
   * claims restate `session.persisted`, `session.continuable` and `run.resumable`, which stay as
   * they were, and are false where those fields are absent. No engine restores an interrupted
   * attempt in place, so `attemptRecoverable` is always false. Returned with the session fields.
   */
  private sessionFields(record: AgentRecord) {
    const projected = this.sessionStatus(record);
    const identity: { sessionId: AgentSessionId | null; continuity: AgentContinuity } = {
      sessionId: record.sessionId,
      continuity: {
        sessionPersisted: projected.session?.persisted ?? false,
        sessionContinuable: projected.session?.continuable ?? false,
        runResumable: projected.run?.resumable ?? false,
        attemptRecoverable: false
      }
    };
    return { ...identity, ...projected };
  }

  private compactedStatus(record: AgentTombstone) {
    return {
      agentId: record.agentId,
      workspaceId: record.workspaceId,
      status: record.status,
      generation: record.generation,
      compactedAt: new Date(record.createdAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
      sessionId: record.sessionId,
      compacted: true as const
    };
  }
  private launchSpec(record: AgentRecord): AgentLaunchSpec {
    return {
      ownerId: record.ownerId, workspaceId: record.workspaceId, workspaceGeneration: record.workspaceGeneration,
      agentId: record.id, agentGeneration: record.generation, containerName: record.containerName,
      networkName: record.networkName, image: this.config.image, gatewayUrl: this.config.gatewayUrl
    };
  }

  private startRecord(
    record: AgentRecord,
    prompt: string,
    profile: PricedAgentModelProfile,
    lease: string,
    session: AgentRuntimeSession,
    toolOutcomes: readonly AgentToolOutcome[]
  ): AgentStartRecord {
    const { contextWindow, maxTokens } = agentModelWindow({
      profileMaxInputTokens: profile.maxInputTokens,
      profileMaxOutputTokens: profile.maxOutputTokens,
      budgetMaxInputTokens: record.budget.maxInputTokens,
      budgetMaxOutputTokens: record.budget.maxOutputTokens,
      catalog: profile.catalog
    });
    const thinkingLevel = profile.thinkingLevel ?? 'off';
    // Images only when the owner opted in and the catalog reports that the model accepts them.
    const imageInput = profile.imageInput === true && profile.catalog?.vision === true;
    const base: AgentStartRecord = {
      type: 'start', requestId: randomUUID(), agentId: record.id, prompt, tools: record.proxyOperations,
      gateway: { profile: profile.id, lease },
      model: {
        id: profile.model, name: profile.displayName, api: modelApiForMode(profile.apiMode),
        // A model marked reasoning is sent an explicit effort even when thinking is off, which
        // some providers refuse, so it is marked only when the profile opted in.
        reasoning: thinkingLevel !== 'off',
        ...(thinkingLevel === 'off' ? {} : { thinkingLevel }),
        ...(imageInput ? { input: ['text', 'image'] as const } : {}),
        contextWindow, maxTokens,
        cost: {
          input: profile.inputMicrosPerMillionTokens / 1_000_000,
          output: profile.outputMicrosPerMillionTokens / 1_000_000,
          cacheRead: profile.cacheReadMicrosPerMillionTokens / 1_000_000,
          cacheWrite: profile.cacheWriteMicrosPerMillionTokens / 1_000_000
        }
      },
      limits: {
        deadlineMs: Math.max(1_000, record.expiresAt - this.now()),
        maxEvents: this.config.limits.maxLogEventsPerAgent,
        maxOutputBytes: record.budget.maxOutputBytes,
        maxEventBytes: this.config.limits.maxLogEventBytes,
        maxToolResultBytes: MAX_TOOL_RESULT_RECORD_BYTES
      }
    };
    const start = session.startRecord(base);
    if (toolOutcomes.length === 0 || !start.session) return start;
    // Outcomes are added only while the record stays within the protocol bound; one that does not
    // fit is left out, and the runtime closes that call with the generic interruption.
    let remaining = MAX_PROTOCOL_RECORD_BYTES - Buffer.byteLength(JSON.stringify(start), 'utf8') - 1_024;
    const fitting: AgentToolOutcome[] = [];
    for (const outcome of toolOutcomes) {
      const bytes = Buffer.byteLength(JSON.stringify(outcome), 'utf8') + 1;
      if (bytes > remaining) continue;
      remaining -= bytes;
      fitting.push(outcome);
    }
    if (fitting.length > 0) start.session = { ...start.session, toolOutcomes: fitting };
    return start;
  }
}

function traceKey(record: { id: string; generation: number }): { agentId: string; generation: number } {
  return { agentId: record.id, generation: record.generation };
}

/** Parses a mission tool input again at the runner boundary; the agent manager parsed it once already. */
function missionToolInput<T extends MissionProxyOperation>(operation: T, toolInput: Record<string, unknown>): z.output<typeof MISSION_PROXY_INPUT_SCHEMAS[T]> {
  const parsed = MISSION_PROXY_INPUT_SCHEMAS[operation].safeParse(toolInput);
  if (!parsed.success) throw new HarnessError('INVALID_INPUT', `${operation} input is invalid`, 400, false);
  return parsed.data as z.output<typeof MISSION_PROXY_INPUT_SCHEMAS[T]>;
}

function success(message: string, data: unknown, truncated = false): RunnerResponse {
  return { ok: true, message, data, truncated };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const PARK_REASON = 'waiting for owner approval';
const PARK_RECONCILE_INTERVAL_MS = 5_000;
const PARK_RECONCILE_BATCH = 20;
const APPROVAL_ID = /^apv_[a-f0-9]{32}$/u;

/** Whether the agent parks once this proxy call settled (read through a call, so it is not narrowed away). */
function parksAfter(context: RuntimeContext, requestId: string): boolean {
  return context.parking?.requestId === requestId;
}

/** A continuation chain longer than this is reported at its last followed agent instead of followed further. */
const AGENT_WAIT_MAX_HOPS = 16;

export type AgentWaitView = {
  agentId: string;
  workspaceId: string;
  status: AgentStatus;
  settled: boolean;
  /** The agents whose `continuedBy` was followed to reach this one, oldest first. */
  followed: string[];
  pendingApprovalId?: string;
  continuedBy?: string;
  terminalReasonCode?: AgentTerminalReasonCode | null;
};

/** The PENDING approval a held agent tool call names, read from the broker refusal's alternative hint. */
function heldApprovalId(result: RunnerResponse): string | null {
  const data = result.data as { alternativeHint?: { code?: unknown; approvalId?: unknown } } | undefined;
  const hint = data?.alternativeHint;
  return hint?.code === 'wait_for_approval' && typeof hint.approvalId === 'string' && APPROVAL_ID.test(hint.approvalId) ? hint.approvalId : null;
}

/** The status a parked agent shows instead of its stored CANCELLED; none for a park the owner cancelled. */
function parkProjection(park: AgentParkRecord): { status: AgentStatus; terminalReasonCode: AgentTerminalReasonCode | null } | undefined {
  switch (park.state) {
    case 'PARKED':
    case 'RESUMING': return { status: 'WAITING_FOR_HUMAN', terminalReasonCode: null };
    case 'CONTINUED': return { status: 'CONTINUED', terminalReasonCode: null };
    case 'FAILED': return { status: 'FAILED', terminalReasonCode: park.errorCode ?? 'APPROVAL_STALE' };
    default: return undefined;
  }
}

function resumePrompt(approvalId: string): string {
  return `The owner approved your pending action (approval ${approvalId}). Retry exactly the same tool call now with the same input; `
    + 'it runs once. Then continue the task.';
}

function spawnData(record: AgentRecord, replayed: boolean) {
  return { agentId: record.id, status: record.status, generation: record.generation, replayed };
}

function messageData(message: { agentId: string; idempotencyKey: string; state: string }, replayed: boolean) {
  return { agentId: message.agentId, idempotencyKey: message.idempotencyKey, state: message.state, replayed };
}

/**
 * A transcript call's raw arguments as the executor input the runtime dispatched for it. The
 * runtime drops optional nulls and coerces a string the schema types as a boolean or number; the
 * caller has already matched the recorded payload digest, so redoing those steps recovers the
 * dispatched input. Arguments still not accepted give undefined.
 */
function observableToolInput(operation: AgentProxyOperation, raw: Record<string, unknown>, workspaceId: string): Record<string, unknown> | undefined {
  // A spawned child is not workspace state, so a lost mission operation is never observed from it.
  if (isMissionProxyOperation(operation)) return undefined;
  const schema = TOOL_SCHEMA_BY_NAME[operation];
  const input: Record<string, unknown> = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== null));
  const first = schema.safeParse({ ...input, workspaceId });
  if (first.success) return first.data as Record<string, unknown>;
  for (const issue of first.error.issues) {
    const key = issue.path[0];
    const value = typeof key === 'string' && issue.path.length === 1 && issue.code === 'invalid_type' ? input[key] : undefined;
    if (typeof key !== 'string' || typeof value !== 'string') continue;
    const expected = (issue as { expected?: unknown }).expected;
    if (expected === 'boolean' && (value === 'true' || value === 'false')) input[key] = value === 'true';
    else if ((expected === 'number' || expected === 'int' || expected === 'integer') && value.trim() !== '' && Number.isFinite(Number(value))) {
      input[key] = Number(value);
    }
  }
  const second = schema.safeParse({ ...input, workspaceId });
  return second.success ? second.data as Record<string, unknown> : undefined;
}

function toolErrorText(message: string, code = 'TOOL_ERROR'): string {
  return JSON.stringify({ ok: false, message, error: { code, message, retryable: false }, truncated: false });
}

function toolError(requestId: string, message: string, code?: string): AgentInputRecord {
  return { type: 'tool_result', requestId, final: true, isError: true, content: [{ type: 'text', text: toolErrorText(message, code) }] };
}

/** Receipts outlive the run, so the run's gateway lease never reaches them even if a result echoed it. */
/**
 * A stored result to close an unanswered call with, kept within the outcome bound. A result too
 * large to repeat is summarized rather than cut, since a cut JSON result would not parse.
 */
function boundedOutcomeText(operation: AgentProxyOperation, state: 'APPLIED' | 'REJECTED', text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_AGENT_TOOL_OUTCOME_TEXT_BYTES) return text;
  const message = state === 'APPLIED'
    ? `${operation} completed before the previous run ended; its result is too large to repeat here. Inspect the target with a read instead of issuing it again.`
    : `${operation} failed before the previous run ended; its error is too large to repeat here.`;
  return JSON.stringify({ ok: state === 'APPLIED', message, truncated: true });
}

function redactLease(text: string, lease: string): string {
  return lease.length >= 16 && text.includes(lease) ? text.split(lease).join('[REDACTED]') : text;
}

function reportDurableWarning(msg: string, agentId: string, error: unknown): void {
  process.stderr.write(`${JSON.stringify({ level: 'warn', time: Date.now(), msg, agentId, error: safeError(error).slice(0, 500) })}\n`);
}

function reportSpendSweepFailure(stage: 'list' | 'settle' | 'prune', error: unknown): void {
  process.stderr.write(`${JSON.stringify({ level: 'warn', time: Date.now(), msg: 'model spend sweep failed', stage, error: safeError(error).slice(0, 500) })}\n`);
}

/** An older gateway, or a test double, returns nothing from a revoke. */
function revocationOf(value: AgentLeaseRevocation | void): AgentLeaseRevocation | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

function safeError(error: unknown): string {
  if (error instanceof HarnessError) return error.message;
  return error instanceof Error ? error.message : 'agent operation failed';
}


function agentDepth(record: AgentRecord, records: AgentRecord[]): number {
  const byId = new Map(records.map((candidate) => [candidate.id, candidate]));
  let depth = 0;
  let parentId = record.parentAgentId;
  while (parentId) {
    depth += 1;
    parentId = byId.get(parentId)?.parentAgentId ?? null;
  }
  return depth;
}