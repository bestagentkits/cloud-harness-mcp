import type { DecisionAnswer, DecisionFallbackReason, DecisionRequest } from '@cloud-harness/contracts';
import type { DecisionPlane } from './decision-plane.js';

/**
 * The `context-selection` Decision Plane purpose (ADR 0004, #333): rank a bounded list of candidate
 * context items (knowledge notes, memories, files, skills) against a task, so a caller that can fit
 * only some of them into a bounded context window keeps the most relevant first.
 *
 * It only reorders what the caller offered. The answer is typed per candidate, the ordering is built
 * from it in the runner, and anything that is not an exact permutation of the offered ids is thrown
 * away. Every failure returns the caller's own deterministic order, so the caller's bound, redaction
 * and provenance never depend on the provider.
 */

const PURPOSE = 'context-selection' as const;
/** Candidates ranked in one decision. Later candidates keep their deterministic order after the ranked head. */
export const CONTEXT_SELECTION_MAX_CANDIDATES = 24;
/**
 * Byte budgets, counted as UTF-8 bytes after JSON escaping. Each candidate text is sent once, as its
 * option of the choice question (under the provider's 400-byte criterion cut); the yes/no questions
 * name a candidate only by its wire key, and the task stays under the provider's 4,096-byte state cut.
 * At 24 candidates the whole body stays under the provider's 16,384-byte limit for any text.
 */
export const CONTEXT_SELECTION_TASK_BYTES = 2_000;
export const CONTEXT_SELECTION_CANDIDATE_BYTES = 300;
/** When no candidate reaches this relevance, the plane abstains and the deterministic order stands. */
export const MIN_TOP_RELEVANCE = 0.2;
const FIT_WEIGHT = 0.7;
const CHOICE_WEIGHT = 0.3;

export type ContextCandidate = {
  /** The caller's stable id. It never leaves the runner: candidates are addressed by position on the wire. */
  id: string;
  /** Short text describing the candidate, such as a title and the start of a note. Redacted whole before it is cut. */
  text: string;
};

export type ContextSelectionInput = {
  ownerId: string;
  /** What the context is for, such as the agent's task prompt. Redacted whole before it is cut. */
  task: string;
  /** The candidates in the caller's deterministic order, which is also the fallback order. */
  candidates: readonly ContextCandidate[];
  /** Extra values to redact for this call, such as the workspace's secrets. */
  secrets?: () => Record<string, string>;
  /** The caller's cancellation. */
  signal?: AbortSignal;
};

/**
 * `ordering` is always a permutation of the offered ids: the ranked order when `applied` is true,
 * and the caller's deterministic order otherwise.
 */
export type ContextSelectionResult = {
  applied: boolean;
  decisionId: string | null;
  ordering: string[];
  reason?: DecisionFallbackReason;
};

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();
const CUT_MARKER = '[...]';
/** UTF-8 bytes of `value` once JSON-escaped, without the surrounding quotes. */
const escapedBytes = (value: string): number => Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
/** Cuts on a code point boundary so the JSON-escaped UTF-8 size, marker included, is at most `bytes`. */
const cutBytes = (value: string, bytes: number): string => {
  if (escapedBytes(value) <= bytes) return value;
  const budget = bytes - CUT_MARKER.length;
  let kept = '';
  let used = 0;
  for (const point of value) {
    const size = escapedBytes(point);
    if (used + size > budget) break;
    kept += point;
    used += size;
  }
  return `${kept}${CUT_MARKER}`;
};

/** True when `ordering` holds every id of `ids` exactly once and nothing else. */
export function isPermutationOf(ordering: readonly string[], ids: readonly string[]): boolean {
  if (ordering.length !== ids.length) return false;
  const offered = new Set(ids);
  if (offered.size !== ids.length) return false;
  const seen = new Set<string>();
  for (const id of ordering) {
    if (!offered.has(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/**
 * Reorders `items` by `ordering`, or returns them unchanged when `ordering` is not an exact
 * permutation of their ids. Callers apply a selection result only through this check.
 */
export function applyContextOrdering<T>(items: readonly T[], idOf: (item: T) => string, ordering: readonly string[]): T[] {
  const ids = items.map(idOf);
  if (!isPermutationOf(ordering, ids)) return [...items];
  const byId = new Map(items.map((item, index) => [ids[index]!, item]));
  return ordering.map((id) => byId.get(id)!);
}

/** `texts` are the task and the candidate texts, already redacted in full, in that order. */
export function contextSelectionDecisionRequest(task: string, texts: readonly string[]): DecisionRequest {
  const options: Record<string, string> = {};
  const fits: DecisionRequest['questions'] = [];
  for (const [index, raw] of texts.entries()) {
    options[`c${index}`] = cutBytes(oneLine(raw), CONTEXT_SELECTION_CANDIDATE_BYTES) || '(no text)';
    fits.push({ kind: 'boolean', key: `fits_c${index}`, question: `Would candidate c${index} help with the task?` });
  }
  return {
    purpose: PURPOSE,
    state: [
      'A coding agent is about to start this task and can read only a few of the candidate notes.',
      'The candidates are the options c0, c1, ... of the most_relevant question; each yes/no question names one of them by its key.',
      `Task: ${cutBytes(task.trim(), CONTEXT_SELECTION_TASK_BYTES) || '(no task text)'}`
    ].join('\n'),
    questions: [{ kind: 'choice', key: 'most_relevant', question: 'Which candidate is most relevant to the task?', options }, ...fits]
  };
}

/**
 * Orders the offered candidates by relevance, breaking ties by their deterministic position. Throws
 * when an answer is missing, which the plane reports as `invalid_answer`.
 */
export function relevanceFromAnswers(count: number, answers: Record<string, DecisionAnswer>): Array<{ index: number; relevance: number }> {
  const choice = answers.most_relevant;
  if (!choice || choice.kind !== 'choice') throw new Error('most_relevant answer is missing');
  const scored = Array.from({ length: count }, (_, index) => {
    const fit = answers[`fits_c${index}`];
    if (!fit || fit.kind !== 'boolean') throw new Error(`fits_c${index} answer is missing`);
    const chosen = choice.probabilities[`c${index}`] ?? (choice.value === `c${index}` ? choice.confidence : 0);
    return { index, relevance: Math.round((FIT_WEIGHT * fit.probability + CHOICE_WEIGHT * chosen) * 1_000) / 1_000 };
  });
  return scored.sort((left, right) => right.relevance - left.relevance || left.index - right.index);
}

/**
 * Ranks context candidates through the Decision Plane. Never throws and never adds, drops or invents
 * a candidate: every non-decision returns the deterministic order with a fallback reason.
 */
export async function selectContext(plane: DecisionPlane, input: ContextSelectionInput): Promise<ContextSelectionResult> {
  let deterministic: string[] = [];
  const notApplied = (reason?: DecisionFallbackReason, decisionId: string | null = null): ContextSelectionResult =>
    ({ applied: false, decisionId, ordering: [...deterministic], ...(reason ? { reason } : {}) });
  try {
    deterministic = input.candidates.map((candidate) => candidate.id);
    if (!plane.enabled(PURPOSE)) return notApplied('purpose_disabled');
    // An owner with no provider key is answered without an evaluation: no audit row, no fallback metric.
    if (!plane.available(input.ownerId, PURPOSE)) return notApplied('not_configured');
    if (new Set(deterministic).size !== deterministic.length || deterministic.some((id) => typeof id !== 'string' || id.length === 0)) return notApplied('invalid_request');
    // Nothing to reorder: no call.
    if (deterministic.length < 2) return notApplied();
    const head = input.candidates.slice(0, CONTEXT_SELECTION_MAX_CANDIDATES);
    // The task and every candidate are redacted whole before anything is cut; nothing is sent when that fails.
    const redacted = plane.redact(input.ownerId, [input.task, ...head.map((candidate) => candidate.text)], input.secrets);
    if (!redacted) return notApplied('redaction_failed');
    const [task = '', ...texts] = redacted.texts;
    const request = contextSelectionDecisionRequest(task, texts);

    let ordering: string[] | undefined;
    const outcome = await plane.evaluate(input.ownerId, request, (answers) => {
      const ranked = relevanceFromAnswers(head.length, answers);
      const top = ranked[0];
      if (!top || top.relevance < MIN_TOP_RELEVANCE) return { selected: '', confidence: top?.relevance ?? 0, policyEffect: 'abstain' };
      const candidate = [...ranked.map((entry) => head[entry.index]!.id), ...deterministic.slice(head.length)];
      if (!isPermutationOf(candidate, deterministic)) throw new Error('the ranking is not a permutation of the offered candidates');
      ordering = candidate;
      // Only the wire key of the top candidate is recorded: never its id or text.
      return { selected: `c${top.index}`, confidence: top.relevance, policyEffect: 'rerank' };
    }, { ...(input.secrets ? { secrets: input.secrets } : {}), ...(input.signal ? { signal: input.signal } : {}), redactionCount: redacted.count });
    if (!outcome.ok) return notApplied(outcome.reason, outcome.reason === 'purpose_disabled' ? null : outcome.decisionId);
    if (!ordering) return notApplied('low_confidence', outcome.decisionId);
    return { applied: true, decisionId: outcome.decisionId, ordering };
  } catch {
    // The selector never throws into admission: an unexpected failure is the deterministic order.
    return notApplied('unexpected_response');
  }
}
