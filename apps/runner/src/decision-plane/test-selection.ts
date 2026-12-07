import {
  DecisionSelectTestsInputSchema,
  type DecisionAnswer,
  type DecisionRequest,
  type DecisionSelectTestsInput,
  type DecisionSelectTestsResult
} from '@cloud-harness/contracts';
import type { DecisionPlane } from './decision-plane.js';

/**
 * The `test-selection` Decision Plane purpose (#333): rank candidate tests by how likely a diff
 * affects them. It only orders and marks tests the caller already named; it never adds one, never
 * drops one from the ordering, and never replaces the full test gate. Every fallback keeps the
 * caller's own order.
 */

const PURPOSE = 'test-selection' as const;
/** Characters of the state reserved for changed paths and for hunks; the state cap is 8 KiB. */
const PATHS_BUDGET = 2_400;
const HUNKS_BUDGET = 4_800;
const HUNK_CHARS = 1_200;
const CANDIDATE_CHARS = 300;
/** A candidate at or above this probability is reported as likely affected. */
export const LIKELY_AFFECTED = 0.5;
/** When no candidate reaches this relevance the plane abstains and the caller's order stands. */
export const MIN_TOP_RELEVANCE = 0.2;

type ParsedInput = { changedPaths: string[]; hunks: string[]; candidates: string[] };

/** Joins lines until the budget is spent and says how many were left out. */
function withinBudget(lines: readonly string[], budget: number): string {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = lines.length - kept.length;
  return `${kept.join('\n')}${omitted > 0 ? `\n(+${omitted} more)` : ''}`;
}

/**
 * Builds the request from paths, hunks and candidates the caller has already redacted in full.
 * Candidates are addressed by position (`affected_c0`, ...) so a test name never becomes a key.
 */
export function testSelectionDecisionRequest(input: ParsedInput): DecisionRequest {
  const hunks = input.hunks.map((hunk) => (hunk.length <= HUNK_CHARS ? hunk : `${hunk.slice(0, HUNK_CHARS)}\n[...]`));
  const state = [
    'A code change is about to be tested. Rank the candidate tests by how likely the change affects them.',
    `changed paths (${input.changedPaths.length}):\n${withinBudget(input.changedPaths, PATHS_BUDGET)}`,
    hunks.length === 0 ? 'diff hunks: none provided' : `diff hunks (redacted, shortened):\n${withinBudget(hunks, HUNKS_BUDGET)}`
  ].join('\n');
  return {
    purpose: PURPOSE,
    state,
    questions: input.candidates.map((candidate, index) => ({
      kind: 'boolean' as const,
      key: `affected_c${index}`,
      question: `Is the test ${candidate.slice(0, CANDIDATE_CHARS)} likely to exercise code this change touched?`
    }))
  };
}

/**
 * Orders the candidates by probability, breaking ties by the caller's order, and checks that the
 * result is an exact permutation with a subset marked likely affected. Throws otherwise, which the
 * plane reports as `invalid_answer`.
 */
export function selectionFromAnswers(candidates: readonly string[], answers: Record<string, DecisionAnswer>): { ordering: string[]; likelyAffected: string[]; relevance: Record<string, number> } {
  const scored = candidates.map((test, index) => {
    const answer = answers[`affected_c${index}`];
    if (!answer || answer.kind !== 'boolean') throw new Error(`affected_c${index} answer is missing`);
    return { test, index, relevance: Math.round(answer.probability * 1_000) / 1_000 };
  });
  scored.sort((left, right) => right.relevance - left.relevance || left.index - right.index);
  const ordering = scored.map((entry) => entry.test);
  const likelyAffected = scored.filter((entry) => entry.relevance >= LIKELY_AFFECTED).map((entry) => entry.test);
  const offered = new Set(candidates);
  if (ordering.length !== candidates.length || new Set(ordering).size !== candidates.length || !ordering.every((test) => offered.has(test))) {
    throw new Error('ordering is not a permutation of the candidates');
  }
  if (!likelyAffected.every((test) => offered.has(test))) throw new Error('likely affected tests are not a subset of the candidates');
  return { ordering, likelyAffected, relevance: Object.fromEntries(scored.map((entry) => [entry.test, entry.relevance])) };
}

/** Ranks the tests, or returns the caller's order with a fallback reason. It never throws. */
export async function selectTests(plane: DecisionPlane, ownerId: string, rawInput: DecisionSelectTestsInput, options: { signal?: AbortSignal } = {}): Promise<DecisionSelectTestsResult> {
  const callerOrder = Array.isArray(rawInput?.candidates) ? rawInput.candidates.filter((test): test is string => typeof test === 'string') : [];
  const notApplied = (reason: DecisionSelectTestsResult['reason'], decisionId: string | null = null): DecisionSelectTestsResult =>
    ({ applied: false, decisionId, ordering: [...callerOrder], likelyAffected: [], relevance: {}, ...(reason ? { reason } : {}) });
  try {
    if (!plane.enabled(PURPOSE)) return notApplied('purpose_disabled');
    const parsed = DecisionSelectTestsInputSchema.safeParse(rawInput);
    if (!parsed.success) return notApplied('invalid_request');
    const input = parsed.data;
    // Like tool routing, an owner without a key is answered without an evaluation or audit row.
    if (!plane.available(ownerId, PURPOSE)) return notApplied('not_configured');
    // Every text is redacted whole before any of it is shortened, so a cut cannot split a secret.
    const texts = [...input.changedPaths, ...input.hunks, ...input.candidates];
    const redacted = plane.redact(ownerId, texts);
    if (!redacted) return notApplied('redaction_failed');
    const paths = redacted.texts.slice(0, input.changedPaths.length);
    const hunks = redacted.texts.slice(input.changedPaths.length, input.changedPaths.length + input.hunks.length);
    const candidates = redacted.texts.slice(input.changedPaths.length + input.hunks.length);
    const request = testSelectionDecisionRequest({ changedPaths: paths, hunks, candidates });

    let selection: ReturnType<typeof selectionFromAnswers> | undefined;
    const outcome = await plane.evaluate(ownerId, request, (answers) => {
      // The ranking is over the caller's own identifiers; the redacted copies were only for the provider.
      selection = selectionFromAnswers(input.candidates, answers);
      const top = selection.ordering[0] ?? '';
      const confidence = selection.relevance[top] ?? 0;
      if (confidence < MIN_TOP_RELEVANCE) {
        selection = undefined;
        return { selected: '', confidence, policyEffect: 'abstain' };
      }
      return { selected: `likely_affected:${selection.likelyAffected.length}`, confidence, policyEffect: 'rank' };
    }, { ...(options.signal ? { signal: options.signal } : {}), redactionCount: redacted.count });
    if (!outcome.ok) return notApplied(outcome.reason, outcome.reason === 'purpose_disabled' ? null : outcome.decisionId);
    if (!selection) return notApplied('low_confidence', outcome.decisionId);
    return { applied: true, decisionId: outcome.decisionId, ...selection };
  } catch {
    return notApplied('unexpected_response');
  }
}
