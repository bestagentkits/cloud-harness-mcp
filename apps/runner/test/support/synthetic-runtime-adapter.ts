import { randomUUID } from 'node:crypto';
import { AgentProxyOperationSchema, type AgentProxyOperation, type AgentRuntimeKind } from '@cloud-harness/contracts';
import { AGENT_RUNTIME_ADAPTER_VERSION, piCodingAdapter, piDurableAdapter, type AgentRuntimeAdapter, type AgentRuntimeCapabilities, type AgentRuntimeProbe } from '../../src/agent-runtime-adapter.js';
import { AgentRuntimeRegistry } from '../../src/agent-runtime-registry.js';
import { DurableSessionStore } from '../../src/durable-session-store.js';
import { MANAGED_CLI_RUNTIMES_OFF, managedCliAdapters } from '../../src/managed-cli-runtime-adapter.js';
import type { RuntimeActionManifest } from '../../src/agent-governance/runtime-adapters.js';

export type SyntheticRuntimeOptions = {
  /** The registry slot it fills. The public kind list is closed, so a fourth engine borrows a known kind's slot. */
  readonly slot: AgentRuntimeKind;
  /** Whether the probe reports the engine available; a refusal names `unavailable`. Defaults to true. */
  readonly available?: boolean;
  /** The operations it brokers; defaults to every proxy operation. */
  readonly brokered?: readonly string[];
  /** Actions it performs inside its own process, which the gate cannot decide. Defaults to none. */
  readonly native?: readonly string[];
  /** Makes the probe reject with this error, as a broken or unreachable adapter would. */
  readonly probeError?: Error;
};

/**
 * The production engines with the Pi coding runtime's action manifest swappable, so a test can
 * admit a run under the full manifest and then narrow it before a derived spawn (a remediation,
 * a mission child, an approval resume) to see that spawn refused by the same conformance check.
 */
export function narrowableRegistry(sessionPersistenceEnabled: boolean): { runtimes: AgentRuntimeRegistry; narrow(brokered: readonly AgentProxyOperation[]): void } {
  const coding = piCodingAdapter({ sessionPersistenceEnabled });
  const runtimes = new AgentRuntimeRegistry([
    coding,
    piDurableAdapter(new DurableSessionStore({ stateDir: undefined, enabled: false }), { durableRuntimeEnabled: false }),
    ...managedCliAdapters(MANAGED_CLI_RUNTIMES_OFF)
  ], 'pi-coding');
  return {
    runtimes,
    narrow(brokered) {
      Object.assign(coding, { actions: Object.freeze({ runtimeId: 'pi-coding', brokered: Object.freeze([...brokered]), native: Object.freeze([]) }) });
    }
  };
}

/**
 * A fourth engine written against the runtime port alone: it uses none of the Pi or managed CLI
 * helpers, so anything the runner does with it proves the port, not a shipped engine, is what the
 * agent manager and the policy gate depend on. It speaks the runner protocol with its own code.
 */
export function syntheticRuntimeAdapter(options: SyntheticRuntimeOptions): AgentRuntimeAdapter {
  const kind = options.slot;
  const capabilities: AgentRuntimeCapabilities = Object.freeze({
    enabled: true,
    continuable: false,
    sessionHost: 'runner-log',
    resumesUnfinishedWork: false
  });
  const actions: RuntimeActionManifest = Object.freeze({
    runtimeId: kind,
    // The cast lets a test declare an operation the proxy does not know, which the registry must refuse.
    brokered: Object.freeze([...(options.brokered ?? AgentProxyOperationSchema.options)]) as RuntimeActionManifest['brokered'],
    native: Object.freeze([...(options.native ?? [])])
  });
  const probe = async (lineageRootId?: string): Promise<AgentRuntimeProbe> => {
    if (options.probeError !== undefined) throw options.probeError;
    return probed(lineageRootId);
  };
  const probed = (lineageRootId?: string): AgentRuntimeProbe => ({
    kind,
    available: options.available ?? true,
    ...(options.available === false ? { reasonCode: 'unavailable' as const, reason: 'the synthetic engine is not reachable' } : {}),
    ...(lineageRootId === undefined ? {} : { nativeSession: { host: capabilities.sessionHost, lineageRootId } })
  });
  return {
    contractVersion: AGENT_RUNTIME_ADAPTER_VERSION,
    kind,
    capabilities,
    actions,
    probe,
    async open() {
      return {
        kind,
        startRecord: (base) => ({ ...base, runtime: kind }),
        startRun: (transport, start) => transport.send(start),
        observe: (output) => output,
        command: (transport, command) => transport.send(command.type === 'message'
          ? { type: 'message', requestId: command.requestId ?? randomUUID(), behavior: command.behavior, text: command.text }
          : { type: 'cancel', requestId: command.requestId ?? randomUUID(), ...(command.reason === undefined ? {} : { reason: command.reason }) }),
        handleStorage: async (request) => ({
          response: { type: 'storage_response', id: request.id, ok: false, error: { code: 'unavailable', message: 'the synthetic engine has no session store', retryable: false } },
          limitExceeded: false
        }),
        seal: async () => ({ resumable: false, overCap: false })
      };
    },
    inspect: async () => ({ resumable: false, overCap: false }),
    sealedLineage: () => false,
    isLineageSealed: async () => false
  };
}
