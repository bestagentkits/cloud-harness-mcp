import { createHash } from 'node:crypto';
import { SUPERVISION_ACTIONS, type DecisionAnswer, type DecisionRequest, type SupervisionAction, type SupervisionAdvice } from '@cloud-harness/contracts';
import { LOW_CONFIDENCE } from './decision-metrics.js';
import type { DecisionPlane } from './decision-plane.js';

/**
 * The `supervision` Decision Plane purpose (#333): from bounded progress counters of one agent run, it
 * suggests continue, steer or cancel with a confidence. It is advisory only. The runner shows the
 * suggestion in `agent_status.supervision.advice` and never cancels or steers on it; the deterministic
 * stuck-loop guard keeps its own thresholds whatever the plane says.
 *
 * The provider sees counters, a fixed operation name and a runner error code per recent call. No tool
 * output, argument, path, prompt or model text is ever part of the state.
 */

const PURPOSE = 'supervision' as const;
const RECENT_CALLS = 12;
/** A run is judged only after this many tool calls, so a fresh run is never second-guessed. */
export const SUPERVISION_MIN_TOOL_CALLS = 8;
/** At least this many tool calls and this much time between two evaluations of one run. */
export const SUPERVISION_MIN_CALLS_BETWEEN = 10;
export const SUPERVISION_MIN_INTERVAL_MS = 60_000;
/** At most this many evaluations per run, whatever its length. */
export const SUPERVISION_MAX_EVALUATIONS = 10;

const ACTION_CRITERIA: Record<SupervisionAction, string> = {
  continue: 'the run is making progress or failing in ways it is plausibly working through',
  steer: 'the run is looping or drifting and one corrective message to the agent would likely get it moving',
  cancel: 'the run is stuck and further steps are unlikely to achieve anything'
};

/** Runner error codes are fixed upper-case identifiers; anything else is reported as `OTHER`. */
const errorCodeLabel = (code: string | null): string => (code === null ? 'none' : /^[A-Z][A-Z0-9_:]{0,63}$/u.test(code) ? code : 'OTHER');
const operationLabel = (operation: string): string => (/^[a-z][a-z0-9_]{0,63}$/u.test(operation) ? operation : 'other');

export type SupervisionObservation = {
  operation: string;
  /** Digest of the tool input; only its equality with other calls is used. */
  inputDigest: string;
  ok: boolean;
  errorCode: string | null;
  mutation: boolean;
};

export type SupervisionSignals = {
  elapsedMs: number;
  toolCalls: number;
  failedCalls: number;
  consecutiveFailures: number;
  mutationsSucceeded: number;
  /** Distinct (operation, input) pairs among the recent calls; a low share means repetition. */
  distinctRecentCalls: number;
  recent: Array<{ operation: string; ok: boolean; errorCode: string | null }>;
  repeatedFailures: number;
  steered: boolean;
};

/**
 * Bounded per-run progress counters and the deterministic rule that decides when a run is worth
 * judging. It holds a fixed-size window of recent calls and never any output text.
 */
export class SupervisionTracker {
  private toolCalls = 0;
  private failedCalls = 0;
  private consecutiveFailures = 0;
  private mutationsSucceeded = 0;
  private readonly recent: Array<{ operation: string; key: string; ok: boolean; errorCode: string | null }> = [];
  private evaluations = 0;
  private lastEvaluationCalls = 0;
  private lastEvaluationAt = Number.NEGATIVE_INFINITY;
  private inFlight = false;
  advice: SupervisionAdvice | undefined;

  observe(observation: SupervisionObservation): void {
    this.toolCalls += 1;
    if (observation.ok) {
      this.consecutiveFailures = 0;
      if (observation.mutation) this.mutationsSucceeded += 1;
    } else {
      this.failedCalls += 1;
      this.consecutiveFailures += 1;
    }
    const key = createHash('sha256').update(`${observation.operation}\u0000${observation.inputDigest}`).digest('hex').slice(0, 16);
    this.recent.push({ operation: operationLabel(observation.operation), key, ok: observation.ok, errorCode: observation.ok ? null : errorCodeLabel(observation.errorCode) });
    if (this.recent.length > RECENT_CALLS) this.recent.shift();
  }

  signals(elapsedMs: number, guard: { repeatedFailures: number; steered: boolean }): SupervisionSignals {
    return {
      elapsedMs: Math.max(0, Math.trunc(elapsedMs)),
      toolCalls: this.toolCalls,
      failedCalls: this.failedCalls,
      consecutiveFailures: this.consecutiveFailures,
      mutationsSucceeded: this.mutationsSucceeded,
      distinctRecentCalls: new Set(this.recent.map((call) => call.key)).size,
      recent: this.recent.map(({ operation, ok, errorCode }) => ({ operation, ok, errorCode })),
      repeatedFailures: guard.repeatedFailures,
      steered: guard.steered
    };
  }

  /**
   * True when the run shows a stall pattern and the evaluation bounds allow another call: enough calls,
   * a failure streak or repetition in the recent window, no call in flight, spacing in calls and time,
   * and a per-run cap. Marks the evaluation as started; `settle` must follow.
   */
  claimEvaluation(now: number, repeatedFailures: number): boolean {
    if (this.inFlight || this.evaluations >= SUPERVISION_MAX_EVALUATIONS) return false;
    if (this.toolCalls < SUPERVISION_MIN_TOOL_CALLS) return false;
    if (this.toolCalls - this.lastEvaluationCalls < SUPERVISION_MIN_CALLS_BETWEEN && this.evaluations > 0) return false;
    if (now - this.lastEvaluationAt < SUPERVISION_MIN_INTERVAL_MS) return false;
    const repetitive = this.recent.length >= RECENT_CALLS && new Set(this.recent.map((call) => call.key)).size <= RECENT_CALLS / 2;
    if (this.consecutiveFailures < 3 && repeatedFailures < 2 && !repetitive) return false;
    this.inFlight = true;
    this.evaluations += 1;
    this.lastEvaluationCalls = this.toolCalls;
    this.lastEvaluationAt = now;
    return true;
  }

  settle(advice: SupervisionAdvice | undefined): void {
    this.inFlight = false;
    // A later evaluation that abstains clears the earlier advice: the run has moved on since, so the old
    // suggestion would describe a state that no longer holds.
    this.advice = advice;
  }
}

/** The provider-facing state: counters and fixed labels only. Exported so tests can assert exactly what leaves the runner. */
export function supervisionState(signals: SupervisionSignals): string {
  const recent = signals.recent.length === 0
    ? '(none)'
    : signals.recent.map((call, index) => `${index + 1}. ${call.operation} ${call.ok ? 'ok' : `failed (${call.errorCode ?? 'none'})`}`).join('\n');
  return [
    'Cloud Harness agent run progress summary. Every field is computed by the runner; none is agent or tool output.',
    `elapsed seconds: ${Math.round(signals.elapsedMs / 1_000)}`,
    `tool calls: ${signals.toolCalls}`,
    `failed tool calls: ${signals.failedCalls}`,
    `consecutive failed tool calls at the end: ${signals.consecutiveFailures}`,
    `successful workspace mutations: ${signals.mutationsSucceeded}`,
    `identical failing call repeated (same tool, input and error): ${signals.repeatedFailures} time(s)`,
    `distinct tool calls among the last ${signals.recent.length}: ${signals.distinctRecentCalls}`,
    `runner already sent its fixed stuck-loop steer: ${signals.steered ? 'yes' : 'no'}`,
    `last tool calls, oldest first:\n${recent}`
  ].join('\n');
}

export function supervisionDecisionRequest(state: string): DecisionRequest {
  return {
    purpose: PURPOSE,
    state,
    questions: [
      { kind: 'choice', key: 'action', question: 'What should a supervisor do with this coding agent run now?', options: { ...ACTION_CRITERIA } },
      { kind: 'boolean', key: 'looping', question: 'Is the agent repeating the same actions without making progress?' }
    ]
  };
}

/** The advice from validated answers. Throws when an answer is missing, which the plane reports as `invalid_answer`. */
export function adviceFromAnswers(answers: Record<string, DecisionAnswer>, decisionId: string, toolCalls: number, evaluatedAt: Date): SupervisionAdvice {
  const action = answers.action;
  if (!action || action.kind !== 'choice' || !(SUPERVISION_ACTIONS as readonly string[]).includes(action.value)) throw new Error('action answer is missing');
  const looping = answers.looping;
  if (!looping || looping.kind !== 'boolean') throw new Error('looping answer is missing');
  return {
    advisory: true,
    source: 'decision-plane',
    decisionId,
    action: action.value as SupervisionAction,
    confidence: Math.round(action.confidence * 1_000) / 1_000,
    looping: Math.round(looping.probability * 1_000) / 1_000,
    toolCalls,
    evaluatedAt: evaluatedAt.toISOString()
  };
}

export type SupervisionAdviceRequest = { ownerId: string; signals: SupervisionSignals; signal?: AbortSignal };

export class SupervisionAdvisor {
  constructor(private readonly plane: DecisionPlane, private readonly now: () => number = () => Date.now()) {}

  available(ownerId: string): boolean {
    return this.plane.available(ownerId, PURPOSE);
  }

  /**
   * One advisory judgment, or undefined on any fallback: disabled, unconfigured, redaction failure,
   * timeout, malformed or low-confidence answer. It never throws.
   */
  async advise(request: SupervisionAdviceRequest): Promise<SupervisionAdvice | undefined> {
    try {
      if (!this.available(request.ownerId)) return undefined;
      // The summary holds no free text, but it is redacted whole before anything is sent; when redaction
      // cannot complete nothing is sent at all.
      const redacted = this.plane.redact(request.ownerId, [supervisionState(request.signals)]);
      const state = redacted?.texts[0];
      if (!redacted || state === undefined) return undefined;
      let advice: SupervisionAdvice | undefined;
      const outcome = await this.plane.evaluate(request.ownerId, supervisionDecisionRequest(state), (answers) => {
        advice = adviceFromAnswers(answers, '', request.signals.toolCalls, new Date(this.now()));
        if (advice.confidence < LOW_CONFIDENCE) {
          const confidence = advice.confidence;
          advice = undefined;
          return { selected: '', confidence, policyEffect: 'abstain' };
        }
        return { selected: advice.action, confidence: advice.confidence, policyEffect: 'advisory' };
      }, { ...(request.signal ? { signal: request.signal } : {}), redactionCount: redacted.count });
      if (!outcome.ok || !advice) return undefined;
      return { ...advice, decisionId: outcome.decisionId };
    } catch {
      return undefined;
    }
  }
}
