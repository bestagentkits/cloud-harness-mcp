import { randomUUID } from 'node:crypto';
import {
  BROKERED_ONLY_PROXY_OPERATIONS,
  type AgentMessageDeliveryState,
  HarnessError,
  type AgentProxyOperation,
  type RunnerResponse
} from '@cloud-harness/contracts';
import type { AgentToolExecutor } from '../agent-manager.js';
import type { AgentToolRequest } from './action-broker.js';
import type { AgentRuntimeSession, AgentRuntimeTransport } from '../agent-runtime-adapter.js';

/** One proxied operation as the agent manager hands it over, whichever engine asked for it. */
export type AgentCommandRequest = Parameters<AgentToolExecutor>[0];

/**
 * Which path runs an admitted operation. `workspace` is the workspace service's fenced agent proxy:
 * the executor or the network-disabled tool sandbox, except `github_read`, which it runs in the runner
 * with the brokered GitHub credential. `manager` is the agent manager's runner hook, which only
 * mission operations carry. Exhaustive over the proxy operations, so adding one without routing it
 * fails to compile, and a name outside it is refused.
 */
export const AGENT_COMMAND_ROUTES: Readonly<Record<AgentProxyOperation, 'workspace' | 'manager'>> = Object.freeze({
  files_list: 'workspace',
  files_read: 'workspace',
  files_write: 'workspace',
  files_apply_patch: 'workspace',
  files_delete: 'workspace',
  files_move: 'workspace',
  files_mkdir: 'workspace',
  grep_search: 'workspace',
  symbols_search: 'workspace',
  symbols_references: 'workspace',
  exec_run: 'workspace',
  git_status: 'workspace',
  git_diff: 'workspace',
  files_write_batch: 'workspace',
  git_log: 'workspace',
  github_read: 'workspace',
  mission_spawn: 'manager',
  mission_status: 'manager'
});

/** The policy gate's agent entry point: decides, records the receipt and trace, then runs `inner` when allowed. */
export type AgentCommandGate = {
  executeAgentTool(request: AgentToolRequest, inner: (request: AgentToolRequest) => Promise<RunnerResponse>): Promise<RunnerResponse>;
};

export type AgentCommandBrokerOptions = {
  /** The coding broker when one is attached; read on every call because it is attached after startup. */
  gate: () => AgentCommandGate | undefined;
  /** The workspace service's fenced agent proxy, which runs every `workspace`-routed operation. */
  executor: (request: AgentCommandRequest) => Promise<RunnerResponse>;
};

const BROKERED_ONLY: ReadonlySet<string> = new Set<string>(BROKERED_ONLY_PROXY_OPERATIONS);

/**
 * The one broker every engine's proxied operations pass, after the agent manager's grant check and
 * effect ledger (which also redacts the stored receipt). It holds no engine knowledge: Pi, Pi Durable,
 * the managed CLIs and any engine on the runtime port reach it with the same request, so whatever the
 * coding broker decides, records or holds for approval applies to each one identically.
 *
 * An operation it does not route is refused before anything is decided or run. With a coding broker
 * attached, every call is handed to it, and it gates what it governs (edits, commands, Git and GitHub
 * reads, mission operations of a bound agent) and passes plain reads through. Without one, the
 * brokered-only operations are refused, because nothing could decide or record them.
 */
export class AgentCommandBroker {
  constructor(private readonly options: AgentCommandBrokerOptions) {}

  async execute(request: AgentCommandRequest): Promise<RunnerResponse> {
    const operation: string = request.operation;
    if (!Object.hasOwn(AGENT_COMMAND_ROUTES, operation)) {
      throw new HarnessError('FORBIDDEN', `${operation} is not an agent proxy operation`, 403, false);
    }
    const gate = this.options.gate();
    if (gate) {
      // The gate passes the request it admitted. A `manager` operation runs only through the manager's hook.
      return await gate.executeAgentTool(request, async (admitted) => {
        if (AGENT_COMMAND_ROUTES[admitted.operation] === 'workspace') return await this.options.executor(admitted);
        if (!request.runInRunner) return refusal(`${admitted.operation} runs in the runner and never reaches the executor`);
        return await request.runInRunner(admitted);
      });
    }
    // Nothing has run, so the effect ledger settles the call as rejected, not as an unknown effect.
    if (BROKERED_ONLY.has(operation)) return refusal(`${operation} is available only to a coding workflow agent`);
    return await this.options.executor(request);
  }
}

/** A refusal of a call that never ran: the agent sees FORBIDDEN and the effect ledger records it as rejected. */
function refusal(message: string): RunnerResponse {
  return { ok: false, message, error: { code: 'FORBIDDEN', message, retryable: false }, truncated: false };
}

/**
 * The receipt states each state may move to. `RESERVED` is written at admission and `SENT` once the
 * runner wrote the command to the agent channel; `ACKNOWLEDGED`, and `APPLIED` or `REJECTED` after it,
 * come only from the engine, which may answer before the runner recorded `SENT`. `APPLIED`, `REJECTED`
 * and `UNKNOWN` are final: a late engine answer never reopens a settled receipt.
 */
export const RECEIPT_TRANSITIONS: Readonly<Record<AgentMessageDeliveryState, readonly AgentMessageDeliveryState[]>> = Object.freeze({
  RESERVED: ['SENT', 'ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'UNKNOWN'],
  SENT: ['ACKNOWLEDGED', 'APPLIED', 'REJECTED', 'UNKNOWN'],
  ACKNOWLEDGED: ['APPLIED', 'REJECTED', 'UNKNOWN'],
  APPLIED: [],
  REJECTED: [],
  UNKNOWN: []
});

/** The states a receipt may be in for it to move to `state`. */
export function receiptPredecessors(state: AgentMessageDeliveryState): AgentMessageDeliveryState[] {
  return (Object.keys(RECEIPT_TRANSITIONS) as AgentMessageDeliveryState[]).filter((from) => RECEIPT_TRANSITIONS[from].includes(state));
}

/** What an engine reports about a command, in receipt terms. */
export const ENGINE_RECEIPT_STATES = Object.freeze({ acknowledged: 'ACKNOWLEDGED', applied: 'APPLIED', rejected: 'REJECTED' } as const);
export type EngineReceiptState = keyof typeof ENGINE_RECEIPT_STATES;

/** The runner's side of a run's agent channel and its engine session, as lifecycle delivery needs them. */
export type LifecycleTarget = {
  readonly session: Pick<AgentRuntimeSession, 'command'>;
  readonly transport: AgentRuntimeTransport;
};

/** A lifecycle command as the broker sends it: the engine-neutral command without its request id. */
export type LifecycleCommand =
  | { readonly type: 'message'; readonly behavior: 'steer' | 'followUp'; readonly text: string }
  | { readonly type: 'cancel'; readonly reason?: string | undefined };

/**
 * The lifecycle half of the command broker: every engine's message and cancel go out through `send`,
 * with a runner-minted request id the engine's `command_receipt` answers by, so receipts follow one
 * state machine whatever the engine.
 */
export class AgentLifecycleCommands {
  constructor(private readonly mintRequestId: () => string = () => `cmd-${randomUUID()}`) {}

  /** A fresh request id for a command whose receipt is reserved before it is sent. */
  requestId(): string {
    return this.mintRequestId();
  }

  /** Sends one command under `requestId`; rejects when the channel write fails. */
  async send(target: LifecycleTarget, command: LifecycleCommand, requestId: string): Promise<void> {
    await target.session.command(target.transport, { ...command, requestId });
  }

  /** The receipt state an engine answer moves a receipt to. */
  engineState(state: EngineReceiptState): AgentMessageDeliveryState {
    return ENGINE_RECEIPT_STATES[state];
  }
}
