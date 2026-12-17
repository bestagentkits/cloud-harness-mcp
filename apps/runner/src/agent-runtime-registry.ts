import { AgentRuntimeKindSchema, HarnessError, type AgentRuntimeKind } from '@cloud-harness/contracts';
import {
  AGENT_RUNTIME_ADAPTER_VERSION,
  PI_DEFAULT_RUNTIME,
  piCodingAdapter,
  piDurableAdapter,
  type AgentRuntimeAdapter,
  type AgentRuntimeCapabilities,
  type AgentRuntimeProbe,
  type PiRuntimeOptions
} from './agent-runtime-adapter.js';
import type { DurableSessionStore } from './durable-session-store.js';
import { assertRuntimeConforms, manifestProblem } from './agent-governance/runtime-adapters.js';
import { agentImageVersionReader, MANAGED_CLI_RUNTIMES_OFF, managedCliAdapters, type ManagedCliRuntimeOptions } from './managed-cli-runtime-adapter.js';

/**
 * The engines this runner can start agents on, keyed by runtime kind. The agent manager resolves
 * every engine-specific decision through the registry and the adapter's capabilities, so adding an
 * engine means registering an adapter rather than branching on its name in the manager.
 *
 * Construction fails closed: every kind the public contract accepts must have exactly one adapter,
 * each built against this port version, and the default must be one of them and enabled.
 */
export class AgentRuntimeRegistry {
  readonly defaultKind: AgentRuntimeKind;
  readonly #adapters: ReadonlyMap<AgentRuntimeKind, AgentRuntimeAdapter>;
  readonly #log: (entry: Record<string, unknown>) => void;

  constructor(
    adapters: readonly AgentRuntimeAdapter[],
    defaultKind: AgentRuntimeKind,
    options: { readonly log?: (entry: Record<string, unknown>) => void } = {}
  ) {
    this.#log = options.log ?? ((entry) => { process.stderr.write(`${JSON.stringify(entry)}\n`); });
    const byKind = new Map<AgentRuntimeKind, AgentRuntimeAdapter>();
    for (const adapter of adapters) {
      if (adapter.contractVersion !== AGENT_RUNTIME_ADAPTER_VERSION) {
        throw new Error(`agent runtime adapter ${String(adapter.kind)} implements port version ${String(adapter.contractVersion)}; this runner supports ${AGENT_RUNTIME_ADAPTER_VERSION}`);
      }
      if (!AgentRuntimeKindSchema.safeParse(adapter.kind).success) {
        throw new Error(`agent runtime adapter kind ${String(adapter.kind)} is not a known agent runtime`);
      }
      const problem = manifestProblem(adapter.kind, adapter.actions);
      if (problem !== undefined) throw new Error(`agent runtime adapter ${adapter.kind} ${problem}`);
      if (byKind.has(adapter.kind)) throw new Error(`agent runtime ${adapter.kind} is registered twice`);
      byKind.set(adapter.kind, adapter);
    }
    const missing = AgentRuntimeKindSchema.options.filter((kind) => !byKind.has(kind));
    if (missing.length > 0) throw new Error(`agent runtimes without an adapter: ${missing.join(', ')}`);
    const fallback = byKind.get(defaultKind);
    if (!fallback?.capabilities.enabled) throw new Error(`the default agent runtime ${defaultKind} must be registered and enabled`);
    this.defaultKind = defaultKind;
    this.#adapters = byKind;
  }

  /** The adapter of a kind. A kind with no adapter (for example a record written by a newer release) is a runner fault. */
  get(kind: AgentRuntimeKind): AgentRuntimeAdapter {
    const adapter = this.#adapters.get(kind);
    if (!adapter) throw new HarnessError('INTERNAL_ERROR', `agent runtime ${String(kind)} has no adapter on this runner`, 500, false);
    return adapter;
  }

  /**
   * The adapter of a kind, or undefined for a kind this release does not know, such as a row a
   * newer release wrote before a rollback. Read paths use it to treat such a record neutrally.
   */
  find(kind: AgentRuntimeKind): AgentRuntimeAdapter | undefined {
    return this.#adapters.get(kind);
  }

  /** The adapter a new agent starts on, refusing an engine this instance has turned off. */
  admit(kind: AgentRuntimeKind): AgentRuntimeAdapter {
    const adapter = this.get(kind);
    if (!adapter.capabilities.enabled) {
      throw new HarnessError('NOT_SUPPORTED', `the ${kind} agent runtime is off on this instance`, 400, false);
    }
    return adapter;
  }

  /**
   * As `admit`, and then probes the engine, refusing one that cannot start a run now: an
   * installed version outside its supported range, or an engine that is not reachable. Spawn
   * admission uses it so an unusable engine is refused before any lease or container exists.
   */
  async admitReady(kind: AgentRuntimeKind): Promise<AgentRuntimeAdapter> {
    return (await this.admitReadyProbe(kind)).adapter;
  }

  /** As `admitReady`, also returning the accepting probe, which names the version it found. */
  async admitReadyProbe(kind: AgentRuntimeKind): Promise<{ adapter: AgentRuntimeAdapter; probe: AgentRuntimeProbe }> {
    const adapter = this.admit(kind);
    let probe: AgentRuntimeProbe;
    try {
      probe = await adapter.probe();
    } catch (error) {
      // Only a transient failure (a system error such as a refused or timed-out call) becomes a
      // retryable UNAVAILABLE; anything else, such as an unexpected version-check fault, surfaces as it is.
      if (!isTransientProbeFailure(error)) throw error;
      this.#log({ level: 'warn', time: Date.now(), msg: 'agent runtime probe failed', runtime: kind, error: transientCode(error) });
      throw new HarnessError('UNAVAILABLE', `the ${kind} agent runtime could not be checked right now; retry shortly`, 503, true);
    }
    if (!probe.available) {
      throw new HarnessError('NOT_SUPPORTED', probe.reason ?? `the ${kind} agent runtime is unavailable on this instance`, 400, false);
    }
    return { adapter, probe };
  }

  /**
   * The conformance half of spawn admission, after `admitReadyProbe`: refuses, with the stable
   * reason `RUNTIME_UNSUPPORTED`, an engine that cannot broker every operation the spawn grants or
   * that performs native actions the policy gate cannot decide. Every engine passes the same check.
   */
  conform(adapter: AgentRuntimeAdapter, operations: readonly string[]): void {
    assertRuntimeConforms(adapter, operations);
  }

  /** Whether a kind is the default; projections name only a non-default engine, so default output is unchanged. */
  isDefault(kind: AgentRuntimeKind): boolean {
    return kind === this.defaultKind;
  }

  kinds(): AgentRuntimeKind[] {
    return [...this.#adapters.keys()];
  }

  /** The kinds whose sessions live in the given host, so storage can scope by capability rather than by name. */
  kindsWithSessionHost(host: AgentRuntimeCapabilities['sessionHost']): AgentRuntimeKind[] {
    return [...this.#adapters.values()].filter((adapter) => adapter.capabilities.sessionHost === host).map((adapter) => adapter.kind);
  }
}

const TRANSIENT_ERROR_NAMES = new Set(['AbortError', 'TimeoutError']);

/** A system error code such as `ECONNREFUSED` or `ETIMEDOUT`, the only failure detail ever logged. */
function transientCode(error: unknown): string {
  if (error instanceof Error && TRANSIENT_ERROR_NAMES.has(error.name)) return error.name;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

/** Whether a probe failure is a transient system or timeout error rather than a fault in the probe itself. */
function isTransientProbeFailure(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof HarnessError) return false;
  return TRANSIENT_ERROR_NAMES.has(error.name) || /^E[A-Z0-9_]+$/u.test(transientCode(error));
}

/**
 * The production registry:the Pi coding runtime as the default, the opt-in Pi durable engine,
 * and the opt-in managed official CLI engines, which stay off unless the instance enables them.
 */
export function piRuntimeRegistry(
  durableSessions: DurableSessionStore,
  options: PiRuntimeOptions,
  managedCli: ManagedCliRuntimeOptions = MANAGED_CLI_RUNTIMES_OFF
): AgentRuntimeRegistry {
  return new AgentRuntimeRegistry([
    piCodingAdapter(options),
    piDurableAdapter(durableSessions, options),
    ...managedCliAdapters(managedCli)
  ], PI_DEFAULT_RUNTIME);
}

/** The registry an instance runs with, from its agent configuration: switches, and the agent image the CLIs are probed in. */
export function productionRuntimeRegistry(
  durableSessions: DurableSessionStore,
  config: PiRuntimeOptions & { readonly image: string; readonly codexRuntimeEnabled: boolean; readonly claudeCodeRuntimeEnabled: boolean }
): AgentRuntimeRegistry {
  return piRuntimeRegistry(durableSessions, config, {
    enabled: { codex: config.codexRuntimeEnabled, 'claude-code': config.claudeCodeRuntimeEnabled },
    readVersion: agentImageVersionReader(config.image)
  });
}
