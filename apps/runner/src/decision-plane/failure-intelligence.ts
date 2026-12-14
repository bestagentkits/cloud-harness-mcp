import { FAILURE_TYPES, type DecisionAnswer, type DecisionFallbackReason, type DecisionRequest, type FailureDiagnosis, type FailureType } from '@cloud-harness/contracts';
import { LOW_CONFIDENCE } from './decision-metrics.js';
import type { DecisionPlane } from './decision-plane.js';

const STDERR_TAIL_CHARS = 1_500;
const STDOUT_TAIL_CHARS = 600;
const REPEAT_WINDOW_MS = 15 * 60_000;
const REPEAT_KEYS_MAX = 1_000;

const FAILURE_TYPE_CRITERIA: Record<FailureType, string> = {
  auth: 'credentials were missing, expired, or rejected',
  permission: 'the credential is valid but lacks permission for this action',
  rate_limit: 'a rate limit, quota, or abuse throttle was hit',
  transient_network: 'a temporary network, DNS, TLS, or upstream availability problem',
  dependency: 'a package, tool, or dependency is missing, incompatible, or failed to install',
  test_failure: 'tests or checks ran and reported failures',
  flaky_test: 'a test that fails intermittently for reasons unrelated to the change',
  code_error: 'a bug, syntax, type, or usage error in the code or command',
  resource_exhaustion: 'memory, disk, process, file handle, or time limits were exhausted',
  unknown: 'none of the other kinds clearly applies'
};

const SIGNALS = [
  { key: 'retry_succeeds', question: 'Would retrying exactly the same operation, unchanged, likely succeed?' },
  { key: 'credential_refresh', question: 'Would refreshing or re-issuing the credential likely fix this failure?' },
  { key: 'workspace_recreate', question: 'Is the workspace itself broken so that it must be recreated to continue?' },
  { key: 'agent_needed', question: 'Does fixing this need code or configuration changes by a coding agent?' },
  { key: 'human_needed', question: 'Does fixing this need a human decision, approval, or account change?' }
] as const;

/**
 * `failure-classification` diagnoses generic GitHub failures; `failure-diagnosis` is the separate opt-in
 * that sends a failed command's output or an agent run's terminal reason.
 */
export type FailurePurpose = 'failure-classification' | 'failure-diagnosis';

export type FailureContext = {
  ownerId: string;
  workspaceId: string;
  /** Defaults to `failure-classification`. */
  purpose?: FailurePurpose;
  /** A stable operation label such as `github pr_create`. */
  operation: string;
  /**
   * What makes two failures "the same" for the repeat count, when the operation label alone is too
   * coarse (such as a digest of a command). Defaults to the operation label.
   */
  repeatKey?: string;
  /**
   * Identifies one failure when the same failure may be evaluated more than once (an agent run re-read
   * after a transient fallback). A later evaluation with the same attempt is not counted as a repeat.
   */
  attemptKey?: string;
  deterministicCode: string;
  exitCode: number | null;
  stderr: string;
  stdout: string;
  networkProfile?: string;
  secrets?: () => Record<string, string>;
  /** The caller's cancellation, so an abandoned operation does not keep a provider call running. */
  signal?: AbortSignal;
};

function tail(text: string, chars: number): string {
  return text.length <= chars ? text : `[...]${text.slice(text.length - chars)}`;
}

/**
 * Semantic enrichment for failures the deterministic classifier could only call generic.
 *
 * Known errors stay authoritative: callers invoke this only for the classifier's generic fallback,
 * and the result is an advisory diagnosis beside the deterministic `code` and `retryable`, never a
 * replacement for them. Repeated failures of the same operation are counted into the state so a
 * persistent failure reads differently from a first transient one.
 */
export class FailureIntelligence {
  private readonly recent = new Map<string, Array<{ at: number; attempt?: string }>>();

  constructor(private readonly plane: DecisionPlane, private readonly now: () => number = () => Date.now()) {}

  async diagnose(context: FailureContext): Promise<FailureDiagnosis | undefined> {
    return (await this.evaluate(context)).diagnosis;
  }

  /**
   * The diagnosis, or the reason there is none. Callers that cache results use the reason to keep only
   * definitive outcomes: a transient one (`TRANSIENT_FALLBACK_REASONS`) may succeed when asked again.
   */
  async evaluate(context: FailureContext): Promise<{ diagnosis?: FailureDiagnosis; reason?: DecisionFallbackReason }> {
    const purpose = context.purpose ?? 'failure-classification';
    if (!this.plane.enabled(purpose)) return { reason: 'purpose_disabled' };
    if (!this.plane.available(context.ownerId, purpose)) return { reason: 'not_configured' };
    const priorFailures = this.notePriorFailures(`${purpose}\u0000${context.workspaceId}\u0000${context.repeatKey ?? context.operation}`, context.attemptKey);
    // The whole output is redacted before the tail is cut (it is already bounded by the runner's output
    // cap): any earlier cut could split a secret into a fragment that no rule recognises.
    const redacted = this.plane.redact(context.ownerId, [context.stderr, context.stdout], context.secrets);
    if (!redacted) return { reason: 'redaction_failed' };
    const [stderr = '', stdout = ''] = redacted.texts;
    const request = failureDecisionRequest({ ...context, purpose, stderr, stdout }, priorFailures);
    let diagnosis: FailureDiagnosis | undefined;
    const outcome = await this.plane.evaluate(context.ownerId, request, (answers) => {
      diagnosis = diagnosisFromAnswers(answers, priorFailures, '');
      return { selected: diagnosis.failureType, confidence: diagnosis.confidence, policyEffect: 'advisory' };
    }, { ...(context.secrets ? { secrets: context.secrets } : {}), ...(context.signal ? { signal: context.signal } : {}), redactionCount: redacted.count });
    if (!outcome.ok) return { reason: outcome.reason };
    if (!diagnosis) return { reason: 'invalid_answer' };
    return { diagnosis: { ...diagnosis, decisionId: outcome.decisionId } };
  }

  /**
   * Returns how many other failures of this key happened inside the window. A failure already recorded
   * under the same attempt is evaluated again, not repeated, so it is neither counted nor recorded twice.
   */
  private notePriorFailures(key: string, attempt?: string): number {
    const now = this.now();
    const stamps = (this.recent.get(key) ?? []).filter((stamp) => now - stamp.at < REPEAT_WINDOW_MS);
    const known = attempt !== undefined && stamps.some((stamp) => stamp.attempt === attempt);
    const prior = known ? stamps.filter((stamp) => stamp.attempt !== attempt).length : stamps.length;
    if (!known) stamps.push({ at: now, ...(attempt !== undefined ? { attempt } : {}) });
    this.recent.delete(key);
    this.recent.set(key, stamps);
    while (this.recent.size > REPEAT_KEYS_MAX) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
    return prior;
  }
}

/** Builds the request from output the caller has already redacted in full. */
export function failureDecisionRequest(context: Omit<FailureContext, 'ownerId' | 'workspaceId' | 'secrets' | 'signal' | 'repeatKey' | 'attemptKey'>, priorFailures: number): DecisionRequest {
  const state = [
    `operation: ${context.operation}`,
    `deterministic classification: ${context.deterministicCode} (no known rule matched)`,
    `exit code: ${context.exitCode ?? 'none'}`,
    `prior failures of this operation in the last 15 minutes: ${priorFailures}`,
    ...(context.networkProfile ? [`network profile: ${context.networkProfile}`] : []),
    `stderr (tail):\n${tail(context.stderr.trim(), STDERR_TAIL_CHARS) || '(empty)'}`,
    `stdout (tail):\n${tail(context.stdout.trim(), STDOUT_TAIL_CHARS) || '(empty)'}`
  ].join('\n');
  return {
    purpose: context.purpose ?? 'failure-classification',
    state,
    questions: [
      { kind: 'choice', key: 'failure_type', question: 'What kind of failure is this?', options: { ...FAILURE_TYPE_CRITERIA } },
      ...SIGNALS.map((signal) => ({ kind: 'boolean' as const, key: signal.key, question: signal.question }))
    ]
  };
}

/**
 * The diagnosis from validated answers. A failure type below the low-confidence bar is reported as
 * `unknown` with its real confidence, so a guess is never presented as a classification.
 */
export function diagnosisFromAnswers(answers: Record<string, DecisionAnswer>, priorFailures: number, decisionId: string): FailureDiagnosis {
  const choice = answers.failure_type;
  if (!choice || choice.kind !== 'choice' || !(FAILURE_TYPES as readonly string[]).includes(choice.value)) {
    throw new Error('failure_type answer is missing');
  }
  const probability = (key: string): number => {
    const answer = answers[key];
    if (!answer || answer.kind !== 'boolean') throw new Error(`${key} answer is missing`);
    return answer.probability;
  };
  const confidence = choice.confidence;
  return {
    advisory: true,
    source: 'decision-plane',
    decisionId,
    failureType: confidence >= LOW_CONFIDENCE ? choice.value as FailureType : 'unknown',
    confidence: Math.round(confidence * 1_000) / 1_000,
    retryLikelyToSucceed: Math.round(probability('retry_succeeds') * 1_000) / 1_000,
    credentialRefreshNeeded: probability('credential_refresh') >= 0.5,
    workspaceRecreateNeeded: probability('workspace_recreate') >= 0.5,
    agentNeeded: probability('agent_needed') >= 0.5,
    humanNeeded: probability('human_needed') >= 0.5,
    priorFailures
  };
}

/** The deterministic label of a generic non-zero exit: the only exec failure the plane is asked about. */
export const EXEC_GENERIC_EXIT = 'EXEC_NONZERO_EXIT';

/**
 * The deterministic classification of a command's non-zero exit status. Statuses with a conventional
 * meaning (timeout, not executable, not found, killed by a signal) are named; every other non-zero
 * status is the generic `EXEC_NONZERO_EXIT`. Zero is not a failure.
 */
export function classifyExecExit(exitCode: number): string | null {
  if (exitCode === 0) return null;
  if (exitCode === 124) return 'EXEC_TIMEOUT';
  if (exitCode === 126) return 'EXEC_NOT_EXECUTABLE';
  if (exitCode === 127) return 'EXEC_COMMAND_NOT_FOUND';
  if (exitCode > 128 && exitCode <= 128 + 64) return 'EXEC_KILLED_BY_SIGNAL';
  return EXEC_GENERIC_EXIT;
}

/**
 * Fallbacks that may not repeat when asked again: a slow, refused, throttled or unreachable provider, a
 * cancelled call, a secret store that could not be read, or a provider setting the owner can fix (a
 * rejected key, a bad endpoint, a malformed response). A cache keeps none of them, so a run can be
 * diagnosed again once the cause is gone.
 */
export const TRANSIENT_FALLBACK_REASONS: ReadonlySet<DecisionFallbackReason> = new Set<DecisionFallbackReason>([
  'timeout', 'cancelled', 'rate_limited', 'connection_error', 'upstream_unavailable', 'redaction_failed', 'purpose_disabled', 'not_configured',
  'unauthorized', 'invalid_endpoint', 'unexpected_response'
]);

/**
 * Advisory diagnoses of agent runs the deterministic terminal classifier called `UNCLASSIFIED`, under the
 * `failure-diagnosis` purpose, made on the first `agent_result` read and kept per agent generation in a
 * bounded process-local cache. Only a definitive outcome is cached (a diagnosis, or an answer the plane
 * refused), so a polling client causes one evaluation per run, while a transient fallback such as a
 * timeout is asked again on a later read. Concurrent reads share one call in flight.
 */
export class AgentFailureDiagnoses {
  private readonly entries = new Map<string, FailureDiagnosis | undefined>();
  private readonly pending = new Map<string, Promise<FailureDiagnosis | undefined>>();

  constructor(private readonly intelligence: FailureIntelligence, private readonly limit = 500) {}

  diagnose(input: {
    ownerId: string;
    workspaceId: string;
    agentId: string;
    generation: number;
    runtime: string;
    status: string;
    terminalReason: string;
    secrets?: () => Record<string, string>;
  }): Promise<FailureDiagnosis | undefined> {
    const key = `${input.ownerId}\u0000${input.agentId}\u0000${input.generation}`;
    if (this.entries.has(key)) return Promise.resolve(this.entries.get(key));
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;
    const call = this.intelligence.evaluate({
      ownerId: input.ownerId,
      workspaceId: input.workspaceId,
      purpose: 'failure-diagnosis',
      attemptKey: `${input.agentId}\u0000${input.generation}`,
      operation: `agent ${/^[a-z][a-z0-9-]{0,40}$/u.test(input.runtime) ? input.runtime : 'runtime'} ${/^[A-Z_]{1,40}$/u.test(input.status) ? input.status : 'FAILED'}`,
      deterministicCode: 'UNCLASSIFIED',
      exitCode: null,
      stderr: input.terminalReason,
      stdout: '',
      ...(input.secrets ? { secrets: input.secrets } : {})
    }).catch((): { diagnosis?: FailureDiagnosis; reason?: DecisionFallbackReason } => ({ reason: 'unexpected_response' })).then((result) => {
      this.pending.delete(key);
      if (result.diagnosis || !result.reason || !TRANSIENT_FALLBACK_REASONS.has(result.reason)) this.remember(key, result.diagnosis);
      return result.diagnosis;
    });
    this.pending.set(key, call);
    return call;
  }

  private remember(key: string, diagnosis: FailureDiagnosis | undefined): void {
    this.entries.set(key, diagnosis);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
