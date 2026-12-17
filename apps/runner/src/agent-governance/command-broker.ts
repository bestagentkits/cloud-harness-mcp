import {
  BROKERED_ONLY_PROXY_OPERATIONS,
  HarnessError,
  type AgentProxyOperation,
  type RunnerResponse
} from '@cloud-harness/contracts';
import type { AgentToolExecutor } from '../agent-manager.js';
import type { AgentToolRequest } from './action-broker.js';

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
