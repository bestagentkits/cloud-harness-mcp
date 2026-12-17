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
 * Where an admitted operation runs: in the workspace executor (or its network-disabled tool sandbox),
 * or in the runner itself. Exhaustive over the proxy operations, so adding one without routing it
 * fails to compile, and a name outside it is refused.
 */
export const AGENT_COMMAND_ROUTES: Readonly<Record<AgentProxyOperation, 'executor' | 'runner'>> = Object.freeze({
  files_list: 'executor',
  files_read: 'executor',
  files_write: 'executor',
  files_apply_patch: 'executor',
  files_delete: 'executor',
  files_move: 'executor',
  files_mkdir: 'executor',
  grep_search: 'executor',
  symbols_search: 'executor',
  symbols_references: 'executor',
  exec_run: 'executor',
  git_status: 'executor',
  git_diff: 'executor',
  files_write_batch: 'executor',
  git_log: 'executor',
  github_read: 'executor',
  mission_spawn: 'runner',
  mission_status: 'runner'
});

/** The policy gate's agent entry point: decides, records the receipt and trace, then runs `inner` when allowed. */
export type AgentCommandGate = {
  executeAgentTool(request: AgentToolRequest, inner: (request: AgentToolRequest) => Promise<RunnerResponse>): Promise<RunnerResponse>;
};

export type AgentCommandBrokerOptions = {
  /** The coding broker when one is attached; read on every call because it is attached after startup. */
  gate: () => AgentCommandGate | undefined;
  /** Runs an admitted executor operation in the agent's workspace, with the workspace fence. */
  executor: (request: AgentCommandRequest) => Promise<RunnerResponse>;
};

const BROKERED_ONLY: ReadonlySet<string> = new Set<string>(BROKERED_ONLY_PROXY_OPERATIONS);

/**
 * The one broker every engine's proxied operations pass, after the agent manager's grant check and
 * effect ledger. It holds no engine knowledge: Pi, Pi Durable, the managed CLIs and any engine on the
 * runtime port reach it with the same request, so the policy gate, owner approvals, receipts, traces
 * and receipt redaction apply to each one identically.
 *
 * An operation it does not route is refused before anything is decided or run. With a coding broker
 * attached, every operation goes through its gate; without one, the brokered-only operations are
 * refused, because nothing could decide or record them.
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
      // The gate passes the request it admitted; a runner operation runs only through the manager's
      // runner hook, which is set for mission operations alone.
      return await gate.executeAgentTool(request, async (admitted) => request.runInRunner && AGENT_COMMAND_ROUTES[admitted.operation] === 'runner'
        ? await request.runInRunner(admitted)
        : await this.options.executor(admitted));
    }
    if (BROKERED_ONLY.has(operation)) {
      throw new HarnessError('FORBIDDEN', `${operation} is available only to a coding workflow agent`, 403, false);
    }
    return await this.options.executor(request);
  }
}
