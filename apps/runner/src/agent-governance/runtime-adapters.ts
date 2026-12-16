import {
  AgentProxyOperationSchema,
  CODING_PROXY_OPERATIONS,
  HarnessError,
  type AgentProxyOperation,
  type TraceCoverage
} from '@cloud-harness/contracts';

/**
 * What a coding runtime can do and how the harness sees it. Brokered actions go through the runner's
 * proxy, so each one is decided by the gate and recorded as a receipt and a trace span. Native actions
 * are ones the runtime performs inside its own process (a built-in shell, its own file writes); the
 * harness cannot decide or observe them, so a runtime that declares any yields partial trace coverage.
 */
export type RuntimeActionManifest = {
  readonly runtimeId: string;
  readonly brokered: readonly AgentProxyOperation[];
  readonly native: readonly string[];
};

/**
 * The Pi runtime: every tool it has is a proxy tool, so every action is brokered and the trace is
 * complete. Its tool set for a coding workflow is exactly the coding proxy operations.
 */
export const PI_RUNTIME_MANIFEST: RuntimeActionManifest = Object.freeze({
  runtimeId: 'pi',
  brokered: Object.freeze([...CODING_PROXY_OPERATIONS]),
  native: Object.freeze([])
});

export type RuntimeConformance =
  | { ok: true; coverage: TraceCoverage; operations: AgentProxyOperation[] }
  | { ok: false; unsupported: string[] };

/**
 * Checks a runtime manifest against the actions a run asks for. An action the manifest does not broker
 * is refused, never silently dropped or run natively: the run fails closed. A manifest that names an
 * operation the proxy does not know is itself invalid.
 */
export function conformRuntime(manifest: RuntimeActionManifest, requested: readonly string[]): RuntimeConformance {
  const known = manifest.brokered.filter((operation) => AgentProxyOperationSchema.safeParse(operation).success);
  const invalid = manifest.brokered.filter((operation) => !known.includes(operation));
  const unsupported = [...invalid, ...requested.filter((operation) => !(known as readonly string[]).includes(operation))];
  if (unsupported.length > 0) return { ok: false, unsupported: [...new Set(unsupported)].sort() };
  return { ok: true, coverage: manifest.native.length === 0 ? 'full' : 'partial', operations: [...new Set(requested)] as AgentProxyOperation[] };
}

/**
 * The manifest of an engine whose every tool is a runner proxy tool: it brokers each operation the
 * proxy knows and performs nothing natively. The Pi engines and the managed CLIs (whose own tools
 * are off and whose only tool server is the harness bridge over the same proxy) all declare it.
 */
export function proxyBrokeredActions(runtimeId: string): RuntimeActionManifest {
  return Object.freeze({
    runtimeId,
    brokered: Object.freeze([...AgentProxyOperationSchema.options]),
    native: Object.freeze([])
  });
}

/**
 * Why a spawn was refused because its engine cannot broker what the spawn grants. Callers see it as
 * the prefix of the `NOT_SUPPORTED` message (the result envelope carries no reason field); the
 * runner also sets it as the error's `details.reason`.
 */
export const RUNTIME_UNSUPPORTED_REASON = 'RUNTIME_UNSUPPORTED';

/**
 * The spawn-admission conformance check every engine passes through, so the policy gate applies to
 * each one identically. Before anything is reserved it refuses an engine that cannot broker an
 * operation the spawn grants, and an engine that declares any native action, because the gate can
 * neither decide nor trace an action a runtime performs inside its own process.
 */
export function assertRuntimeConforms(engine: { readonly kind: string; readonly actions: RuntimeActionManifest }, requested: readonly string[]): void {
  const conformance = conformRuntime(engine.actions, requested);
  if (!conformance.ok) {
    throw new HarnessError('NOT_SUPPORTED', `${RUNTIME_UNSUPPORTED_REASON}: the ${engine.kind} agent runtime cannot broker ${conformance.unsupported.join(', ')}`, 400, false, { reason: RUNTIME_UNSUPPORTED_REASON });
  }
  if (conformance.coverage !== 'full') {
    throw new HarnessError('NOT_SUPPORTED', `${RUNTIME_UNSUPPORTED_REASON}: the ${engine.kind} agent runtime performs native actions (${[...engine.actions.native].sort().join(', ')}) the policy gate cannot decide`, 400, false, { reason: RUNTIME_UNSUPPORTED_REASON });
  }
}

/** Whether a manifest is well-formed for an engine: it names that engine and brokers only operations the proxy knows. */
export function manifestProblem(kind: string, manifest: RuntimeActionManifest): string | undefined {
  if (manifest.runtimeId !== kind) return `declares actions for ${manifest.runtimeId}`;
  const conformance = conformRuntime(manifest, []);
  return conformance.ok ? undefined : `brokers unknown operations ${conformance.unsupported.join(', ')}`;
}
