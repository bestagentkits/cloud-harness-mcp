import { describe, expect, it } from 'vitest';
import type { DecisionAnswer } from '@cloud-harness/contracts';
import { DecisionPlane, type DecisionProvider, type DecisionTrace, type ProviderEvaluation } from '../src/decision-plane/decision-plane.js';
import { JEV_MAX_BODY_BYTES, JevDecisionProvider } from '../src/decision-plane/jev-provider.js';
import { TEST_SELECTION_CANDIDATE_BYTES, selectTests, selectionFromAnswers, testSelectionDecisionRequest } from '../src/decision-plane/test-selection.js';

const SECRET = 'Q7wZr2Lp9XvK4mTn8BcY1dHs6JfG3aEu';

function provider(evaluation: ProviderEvaluation | (() => Promise<ProviderEvaluation>)) {
  const seen: string[] = [];
  const instance: DecisionProvider & { calls: number } = {
    name: 'static',
    calls: 0,
    async evaluate(request) {
      instance.calls += 1;
      seen.push(JSON.stringify(request));
      return typeof evaluation === 'function' ? await evaluation() : evaluation;
    }
  };
  return { instance, seen };
}

const probabilities = (...values: number[]): Record<string, DecisionAnswer> =>
  Object.fromEntries(values.map((probability, index) => [`affected_c${index}`, { kind: 'boolean', probability } satisfies DecisionAnswer]));
const decided = (answers: Record<string, DecisionAnswer>): ProviderEvaluation =>
  ({ ok: true, model: 'jev-test', answers, inputTokens: 10, outputTokens: 2, inputBytes: 100, redactionCount: 0 });

function plane(decisionProvider: DecisionProvider | undefined, options: Partial<ConstructorParameters<typeof DecisionPlane>[0]> = {}) {
  const traces: DecisionTrace[] = [];
  const instance = new DecisionPlane({ purposes: ['test-selection'], providerFor: () => decisionProvider, record: (_owner, trace) => traces.push(trace), ...options });
  return { instance, traces };
}

const candidates = ['test/api.test.ts', 'test/runner.test.ts', 'test/dashboard.test.ts'];
const input = { changedPaths: ['apps/runner/src/workspace-service.ts'], hunks: ['@@ -1 +1 @@\n-old\n+new'], candidates };

describe('test-selection request', () => {
  const escapedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;

  it('addresses candidates by position and bounds every text in escaped UTF-8 bytes', () => {
    const request = testSelectionDecisionRequest({
      changedPaths: Array.from({ length: 500 }, (_, index) => `src/\u00e9\u{1F600}"\\-${index}.ts`),
      hunks: Array.from({ length: 100 }, () => '\u{1F600}"\\'.repeat(4_000)),
      candidates: ['\u{1F600}'.repeat(512), 'b']
    });
    expect(request.questions.map((question) => question.key)).toEqual(['affected_c0', 'affected_c1']);
    expect(escapedBytes(request.state)).toBeLessThanOrEqual(4_096);
    expect(request.state).toContain('more)');
    // The cut never splits a surrogate pair.
    expect(request.state).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    const first = request.questions[0]!.question;
    expect(first).toContain('[...]');
    expect(escapedBytes(first)).toBeLessThanOrEqual(TEST_SELECTION_CANDIDATE_BYTES + 80);
  });

  it('sends the largest request through the real provider under its body limit', async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(JSON.stringify({ model: 'jev-test', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const jev = new JevDecisionProvider({ apiKey: () => 'ts_key', fetchImpl });
    const { instance } = plane(jev);
    const many = Array.from({ length: 40 }, (_, index) => `${index}-${'\u00e9"\\\u{1F600}'.repeat(127)}`.slice(0, 512));
    await selectTests(instance, 'owner', {
      changedPaths: Array.from({ length: 500 }, (_, index) => `src/${'\u00e9"\\'.repeat(160)}-${index}.ts`.slice(0, 512)),
      hunks: Array.from({ length: 100 }, () => '\u{1F600}"\\\u0001'.repeat(3_000)),
      candidates: many
    });
    expect(bodies).toHaveLength(1);
    expect(Buffer.byteLength(bodies[0]!, 'utf8')).toBeLessThanOrEqual(JEV_MAX_BODY_BYTES);
    const sent = JSON.parse(bodies[0]!) as { questions: Record<string, unknown> };
    expect(Object.keys(sent.questions)).toHaveLength(40);
  });
});

describe('selectionFromAnswers', () => {
  it('orders by probability, ties by the caller order, and marks a subset', () => {
    const selection = selectionFromAnswers(candidates, probabilities(0.3, 0.9, 0.3));
    expect(selection.ordering).toEqual(['test/runner.test.ts', 'test/api.test.ts', 'test/dashboard.test.ts']);
    expect(selection.likelyAffected).toEqual(['test/runner.test.ts']);
    expect(selection.relevance).toEqual({ 'test/runner.test.ts': 0.9, 'test/api.test.ts': 0.3, 'test/dashboard.test.ts': 0.3 });
  });

  it('refuses a missing or wrongly typed answer', () => {
    expect(() => selectionFromAnswers(candidates, probabilities(0.3, 0.9))).toThrow();
    expect(() => selectionFromAnswers(candidates, { ...probabilities(0.3, 0.9), affected_c2: { kind: 'choice', value: 'x', confidence: 1, probabilities: {} } })).toThrow();
  });

  it('refuses an ordering that is not a permutation', () => {
    expect(() => selectionFromAnswers(['same', 'same'], probabilities(0.5, 0.5))).toThrow(/permutation/u);
  });
});

describe('selectTests', () => {
  it('ranks the caller tests and writes no test name into the audit row', async () => {
    const decisionProvider = provider(decided(probabilities(0.1, 0.95, 0.6)));
    const { instance, traces } = plane(decisionProvider.instance);
    const result = await selectTests(instance, 'owner', input);
    expect(result).toMatchObject({
      applied: true, ordering: ['test/runner.test.ts', 'test/dashboard.test.ts', 'test/api.test.ts'], likelyAffected: ['test/runner.test.ts', 'test/dashboard.test.ts']
    });
    expect(result.decisionId).toBe(traces[0]!.decisionId);
    expect(traces[0]).toMatchObject({ purpose: 'test-selection', selected: 'likely_affected:2', policyEffect: 'rank', confidence: 0.95 });
    for (const value of Object.values(traces[0]!)) expect(['string', 'number']).toContain(typeof value);
    expect(JSON.stringify(traces)).not.toContain('runner.test');
  });

  it('keeps the caller order when the purpose is off, without a call', async () => {
    const decisionProvider = provider(decided(probabilities(0.1, 0.95, 0.6)));
    const { instance, traces } = plane(decisionProvider.instance, { purposes: ['mcp-routing'] });
    expect(await selectTests(instance, 'owner', input)).toEqual({ applied: false, decisionId: null, ordering: candidates, likelyAffected: [], relevance: {}, reason: 'purpose_disabled' });
    expect(decisionProvider.instance.calls).toBe(0);
    expect(traces).toHaveLength(0);
  });

  it('keeps the caller order for an owner without a key', async () => {
    const { instance, traces } = plane(undefined);
    expect(await selectTests(instance, 'owner', input)).toMatchObject({ applied: false, ordering: candidates, reason: 'not_configured' });
    expect(traces).toHaveLength(0);
  });

  it('rejects an invalid request and keeps what order it can', async () => {
    const { instance } = plane(provider(decided(probabilities(0.9))).instance);
    expect(await selectTests(instance, 'owner', { ...input, candidates: ['only-one'] })).toMatchObject({ applied: false, ordering: ['only-one'], reason: 'invalid_request' });
    expect(await selectTests(instance, 'owner', { ...input, candidates: ['a', 'a'] })).toMatchObject({ applied: false, reason: 'invalid_request' });
    expect(await selectTests(instance, 'owner', { ...input, candidates: Array.from({ length: 41 }, (_, index) => `t${index}`) })).toMatchObject({ applied: false, reason: 'invalid_request' });
    expect(await selectTests(instance, 'owner', undefined as never)).toMatchObject({ applied: false, ordering: [], reason: 'invalid_request' });
  });

  it('keeps the caller order on a malformed answer', async () => {
    const { instance, traces } = plane(provider(decided(probabilities(0.9, 0.2))).instance);
    expect(await selectTests(instance, 'owner', input)).toMatchObject({ applied: false, ordering: candidates, likelyAffected: [], reason: 'invalid_answer' });
    expect(traces[0]).toMatchObject({ outcome: 'fallback', fallbackReason: 'invalid_answer' });
  });

  it('keeps the caller order on a timeout', async () => {
    const { instance } = plane(provider(() => new Promise<ProviderEvaluation>(() => undefined)).instance, { timeoutMs: 20 });
    expect(await selectTests(instance, 'owner', input)).toMatchObject({ applied: false, ordering: candidates, reason: 'timeout' });
  });

  it('abstains when no candidate looks relevant', async () => {
    const { instance, traces } = plane(provider(decided(probabilities(0.05, 0.1, 0.02))).instance);
    expect(await selectTests(instance, 'owner', input)).toMatchObject({ applied: false, ordering: candidates, reason: 'low_confidence' });
    expect(traces[0]).toMatchObject({ outcome: 'decided', policyEffect: 'abstain' });
  });

  it('sends nothing when redaction cannot complete', async () => {
    const decisionProvider = provider(decided(probabilities(0.1, 0.95, 0.6)));
    const { instance } = plane(decisionProvider.instance, { secretsFor: () => { throw new Error('secret store unavailable'); } });
    expect(await selectTests(instance, 'owner', input)).toMatchObject({ applied: false, ordering: candidates, reason: 'redaction_failed' });
    expect(decisionProvider.instance.calls).toBe(0);
  });

  it('redacts a hunk whole before it is shortened, so no fragment of a secret is sent', async () => {
    const decisionProvider = provider(decided(probabilities(0.1, 0.95, 0.6)));
    const { instance, traces } = plane(decisionProvider.instance, { secretsFor: () => ({ DEPLOY_TOKEN: SECRET }) });
    // The 800-byte cut lands inside the secret.
    const hunk = `${'+'.repeat(790)}${SECRET}${'+'.repeat(500)}`;
    const result = await selectTests(instance, 'owner', { ...input, hunks: [hunk], changedPaths: [`config/${SECRET}.env`] });
    expect(result.applied).toBe(true);
    const sent = decisionProvider.seen.join('\n');
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain(SECRET.slice(0, 10));
    expect(traces[0]!.redactionCount).toBeGreaterThanOrEqual(2);
  });
});
