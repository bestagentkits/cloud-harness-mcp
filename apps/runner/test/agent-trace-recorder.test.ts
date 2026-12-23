import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentProxyOperationSchema, AgentTracesListInputSchema, HarnessError, TRACE_SPAN_KINDS, TraceSpanSchema, type TraceSpan } from '@cloud-harness/contracts';
import type { AgentLeaseSettlement } from '../src/agent-gateway-control.js';
import { AgentTraceRecorder, traceErrorClassOf, redactJwts, redactSecretPatterns, redactTraceText, redactTraceValue, traceInputDigest, type TraceRunKey } from '../src/agent-trace-recorder.js';
import { renderTraceExport } from '../src/agent-trace-export.js';
import { AgentTraceStore, traceIdFor } from '../src/agent-trace-store.js';
import { StateStore } from '../src/state-store.js';
import { settlementOf } from './support/agent-runtime-fakes.js';

const PRINCIPAL = 'principal-a';
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

let counter = 0;
function nextAgent(): TraceRunKey {
  counter += 1;
  return { agentId: `agent_${String(counter).padStart(24, '0')}`, generation: 1 };
}

function setup(options: { maxSpansPerTrace?: number; previewBytes?: number; retentionDays?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-trace-recorder-'));
  const state = new StateStore(join(directory, 'state.db'));
  cleanups.push(() => {
    try { state.close(); } catch { /* closed */ }
    rmSync(directory, { recursive: true, force: true });
  });
  const store = new AgentTraceStore(state.database, { retentionDays: options.retentionDays ?? 14, maxTracesPerPrincipal: 5_000 });
  const log = vi.fn();
  const recorder = new AgentTraceRecorder(store, {
    maxSpansPerTrace: options.maxSpansPerTrace ?? 2_000, previewBytes: options.previewBytes ?? 0, log
  });
  let clock = Date.now() - 60_000;
  const tick = (ms = 10) => { clock += ms; return clock; };

  function begin(key: TraceRunKey = nextAgent(), parent: TraceRunKey | null = null): TraceRunKey {
    recorder.begin({ ...key, principalId: PRINCIPAL, workspaceId: WORKSPACE, parent, profileId: 'default', profileRevisionId: 'rev_1', at: tick() });
    return key;
  }
  const event = (key: TraceRunKey, value: Record<string, unknown>) => recorder.observeEvent(key, value, tick());
  const usage = (key: TraceRunKey, input: number, output: number, cost: number) =>
    recorder.observeUsage(key, { inputTokens: input, outputTokens: output, costMicros: cost }, tick());

  /** One model turn with optional tools, exactly as AgentManager forwards it. */
  function turn(key: TraceRunKey, options: {
    tools?: Array<{ id: string; operation: string; input?: unknown; isError?: boolean }>; outcome?: string; errorClass?: string;
    usage?: [number, number, number] | null; deltas?: number;
  } = {}) {
    event(key, { kind: 'lifecycle', phase: 'turn_started' });
    for (let index = 0; index < (options.deltas ?? 1); index += 1) event(key, { kind: 'text_delta', text: 'x' });
    for (const tool of options.tools ?? []) {
      event(key, { kind: 'tool', phase: 'started', toolCallId: tool.id, name: tool.operation });
      recorder.toolRequested(key, { requestId: `req-${tool.id}`, toolCallId: tool.id, operation: tool.operation, input: tool.input ?? {} }, tick());
      recorder.toolCompleted(key, `req-${tool.id}`, { ok: tool.isError !== true }, tick());
      event(key, { kind: 'tool', phase: 'ended', toolCallId: tool.id, name: tool.operation, isError: tool.isError === true });
    }
    event(key, {
      kind: 'lifecycle', phase: 'turn_ended', outcome: options.outcome ?? 'stop',
      ...(options.errorClass ? { errorClass: options.errorClass } : {})
    });
    const reported = options.usage === undefined ? [100, 20, 50] as const : options.usage;
    usage(key, reported?.[0] ?? 0, reported?.[1] ?? 0, reported?.[2] ?? 0);
  }

  function settle(key: TraceRunKey, overrides: Partial<AgentLeaseSettlement> = {}) {
    recorder.settled(key, settlementOf('lease-1', overrides), tick());
  }

  function finish(key: TraceRunKey, terminal: Parameters<AgentTraceRecorder['finish']>[1]['terminal'], ledger: { inputTokens: number; outputTokens: number; costMicros: number } | null) {
    recorder.finish(key, { terminal, reason: terminal.toLowerCase(), ledger, at: tick() });
  }

  function read(key: TraceRunKey) {
    const traceId = traceIdFor(key.agentId, key.generation);
    const now = clock + 1;
    const { trace } = store.get(PRINCIPAL, traceId, now);
    const spans = store.spans(PRINCIPAL, { traceId, limit: 500 }, now).spans.map((span) => TraceSpanSchema.parse(span));
    return { trace, spans, byKind: (kind: TraceSpan['kind']) => spans.filter((span) => span.kind === kind) };
  }

  return { state, store, recorder, log, tick, begin, event, usage, turn, settle, finish, read };
}

describe('agent trace recorder failure matrix', () => {
  it('records a native login\'s exhausted usage as a provider throttle and an unknown class as other', () => {
    expect(traceErrorClassOf('quota_exhausted')).toBe('rate_limit');
    expect(traceErrorClassOf('rate_limit')).toBe('rate_limit');
    expect(traceErrorClassOf('something_new')).toBe('other');
    expect(traceErrorClassOf(undefined)).toBeNull();
  });

  it('records exhaustion only on a model call still open, and never invents a span for a standalone turn end', () => {
    const t = setup();
    const key = t.begin();
    // An open model call that ends with the class is recorded as a provider throttle.
    t.turn(key, { outcome: 'error', errorClass: 'quota_exhausted' });
    // Claude Code closes each turn on its assistant record, so its usage-limit event arrives with no open call.
    t.turn(key, { outcome: 'unknown' });
    t.event(key, { kind: 'lifecycle', phase: 'turn_ended', outcome: 'error', errorClass: 'quota_exhausted' });
    t.finish(key, 'FAILED', null);
    const models = t.read(key).byKind('model_call');
    expect(models.map((span) => [span.state, span.errorClass])).toEqual([['ERROR', 'rate_limit'], ['OK', null]]);
  });

  it('records two model calls and two tools in one trace with the profile revision', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, {
      outcome: 'toolUse', usage: [100, 20, 50],
      tools: [{ id: 'call-1', operation: 'files_read', input: { path: 'a.ts' } }, { id: 'call-2', operation: 'files_write', input: { path: 'b.ts' } }]
    });
    t.turn(key, { outcome: 'stop', usage: [200, 40, 90] });
    t.settle(key, { promptTokens: 300, outputTokens: 60, costMicros: 140, requests: 2 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 300, outputTokens: 60, costMicros: 140 });

    const { trace, spans, byKind } = t.read(key);
    expect(trace).toMatchObject({
      state: 'COMPLETED', finishReason: 'completed', profileId: 'default', profileRevisionId: 'rev_1', coverage: 'full',
      tokens: { prompt: 300, output: 60 }, costMicros: 140, costProvenance: 'estimated', requests: 2,
      modelCalls: 2, toolCalls: 2, errors: 0, reconciliationStatus: 'reconciled'
    });
    expect(trace.reconciliation).toMatchObject({ status: 'reconciled', reasons: [], spans: { inputTokens: 300, outputTokens: 60, costMicros: 140 } });
    const models = byKind('model_call');
    expect(models.map((span) => span.state)).toEqual(['OK', 'OK']);
    expect(models.map((span) => span.tokens.prompt)).toEqual([100, 200]);
    expect(models.every((span) => span.durationMs !== null && span.ttftMs !== null)).toBe(true);
    const tools = byKind('tool_call');
    expect(tools.map((span) => [span.name, span.state, span.parentSpanId])).toEqual([
      ['files_read', 'OK', models[0]!.spanId], ['files_write', 'OK', models[0]!.spanId]
    ]);
    expect(tools.every((span) => span.inputDigest?.startsWith('sha256:'))).toBe(true);
    expect(tools[0]!.attributes).toMatchObject({ brokered: true, request_id: 'req-call-1', tool_call_id: 'call-1', outcome: 'ok' });
    expect(byKind('gateway')).toHaveLength(1);
    expect(spans.find((span) => span.spanSeq === 0)).toMatchObject({ kind: 'agent_run', state: 'OK' });
    expect(t.recorder.openRuns).toBe(0);
  });

  it.each([
    ['auth', '401'], ['rate_limit', '429'], ['server', '500']
  ])('marks a failed model call with error class %s (%s) and counts retries once', (errorClass) => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { outcome: 'error', errorClass, usage: [0, 0, 0] });
    t.event(key, { kind: 'notice', message: 'retrying' });
    t.turn(key, { outcome: 'stop', usage: [80, 10, 30] });
    t.settle(key, { promptTokens: 80, outputTokens: 10, costMicros: 30, requests: 2, requestsWithoutUsage: 0 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 80, outputTokens: 10, costMicros: 30 });

    const { trace, byKind } = t.read(key);
    const models = byKind('model_call');
    expect(models.map((span) => span.state)).toEqual(['ERROR', 'OK']);
    expect(models[0]).toMatchObject({ errorClass, tokens: { prompt: null, output: null }, costMicros: null });
    expect(models[1]!.attributes.retry_count).toBe(1);
    expect(models[0]!.attributes.retry_count).toBeUndefined();
    // The retry is an attribute of the next call, not a second charge.
    expect(trace).toMatchObject({ state: 'COMPLETED', tokens: { prompt: 80, output: 10 }, costMicros: 30, errors: 1, reconciliationStatus: 'reconciled' });
  });

  it('leaves tokens null when usage is missing and takes requests without usage from the settlement', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { outcome: 'stop', usage: null });
    t.settle(key, { promptTokens: 0, outputTokens: 0, costMicros: 0, requests: 1, requestsWithoutUsage: 1 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 0, outputTokens: 0, costMicros: 0 });

    const { trace, byKind } = t.read(key);
    expect(byKind('model_call')[0]).toMatchObject({ state: 'OK', tokens: { prompt: null, output: null }, attributes: { usage_missing: true } });
    expect(trace).toMatchObject({ state: 'COMPLETED', coverage: 'partial', requestsWithoutUsage: 1, costProvenance: 'gateway_settlement' });
  });

  it('reports a stream that ended mid-turn as an UNKNOWN span in a FAILED trace', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { usage: [10, 1, 1] });
    t.event(key, { kind: 'lifecycle', phase: 'turn_started' });
    t.event(key, { kind: 'text_delta', text: 'partial' });
    t.event(key, { kind: 'tool', phase: 'started', toolCallId: 'call-x', name: 'files_read' });
    t.settle(key, { promptTokens: 30, outputTokens: 5, costMicros: 4, requests: 2 });
    t.finish(key, 'FAILED', { inputTokens: 10, outputTokens: 1, costMicros: 1 });

    const { trace, byKind } = t.read(key);
    expect(byKind('model_call').map((span) => span.state)).toEqual(['OK', 'UNKNOWN']);
    expect(byKind('tool_call').map((span) => span.state)).toEqual(['UNKNOWN']);
    expect(trace).toMatchObject({ state: 'FAILED', finishReason: 'failed', coverage: 'partial', tokens: { prompt: 10, output: 1 } });
    expect(byKind('agent_run').find((span) => span.spanSeq === 0)?.state).toBe('ERROR');
  });

  it.each([
    ['CANCELLED', 'revoked', 'CANCELLED', 'cancelled'],
    ['TIMED_OUT', 'revoked', 'TIMED_OUT', 'timed_out'],
    ['TIMED_OUT', 'expired', 'EXPIRED', 'lease_expired'],
    ['FAILED', 'expired', 'EXPIRED', 'lease_expired'],
    ['INTERRUPTED', 'revoked', 'FAILED', 'runtime_exited'],
    ['LIMIT_EXCEEDED', 'revoked', 'FAILED', 'limit_exceeded']
  ] as const)('maps a %s run settled as %s to a partial %s trace', (terminal, reason, state, finishReason) => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { usage: [10, 2, 3] });
    t.event(key, { kind: 'lifecycle', phase: 'turn_started' });
    t.settle(key, { reason, promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 2 });
    t.finish(key, terminal, { inputTokens: 10, outputTokens: 2, costMicros: 3 });
    const { trace, byKind } = t.read(key);
    expect(trace).toMatchObject({ state, finishReason, coverage: 'partial', tokens: { prompt: 10, output: 2 }, costMicros: 3 });
    expect(trace.endedAt).not.toBeNull();
    expect(byKind('model_call').map((span) => span.state)).toEqual(['OK', 'UNKNOWN']);
  });

  it('marks a crashed run INCOMPLETE with open spans UNKNOWN and keeps it INCOMPLETE through a later finish', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { usage: [10, 2, 3], tools: [{ id: 'call-1', operation: 'files_read' }] });
    t.event(key, { kind: 'lifecycle', phase: 'turn_started' });
    t.recorder.markIncomplete(key, 'runner_restart', t.tick());
    expect(t.read(key).trace).toMatchObject({ state: 'INCOMPLETE', coverage: 'partial', finishReason: 'runner_restart' });
    expect(t.read(key).byKind('model_call').map((span) => span.state)).toEqual(['OK', 'UNKNOWN']);

    // A fresh recorder (the restarted runner) settles and finishes the interrupted run.
    const restarted = new AgentTraceRecorder(t.store, { maxSpansPerTrace: 2_000, previewBytes: 0, log: () => undefined });
    restarted.settled(key, settlementOf('lease-1', { promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 2 }), t.tick());
    restarted.finish(key, { terminal: 'INTERRUPTED', reason: 'runner restarted', ledger: { inputTokens: 10, outputTokens: 2, costMicros: 3 }, at: t.tick() });
    const { trace, spans } = t.read(key);
    expect(trace).toMatchObject({ state: 'INCOMPLETE', coverage: 'partial', finishReason: 'runner_restart', tokens: { prompt: 10, output: 2 } });
    expect(spans.filter((span) => span.state === 'OPEN')).toEqual([]);
    expect(spans.find((span) => span.spanSeq === 0)?.state).toBe('UNKNOWN');
    expect(trace.reconciliation.status).toBe('reconciled');
  });

  it('links a nested child agent to its parent without double counting', () => {
    const t = setup();
    const parent = t.begin();
    const child = t.begin(nextAgent(), parent);
    t.turn(parent, { usage: [100, 10, 20] });
    t.turn(child, { usage: [50, 5, 10] });
    t.settle(child, { promptTokens: 50, outputTokens: 5, costMicros: 10, requests: 1 });
    t.finish(child, 'SUCCEEDED', { inputTokens: 50, outputTokens: 5, costMicros: 10 });
    t.settle(parent, { promptTokens: 100, outputTokens: 10, costMicros: 20, requests: 1 });
    t.finish(parent, 'SUCCEEDED', { inputTokens: 100, outputTokens: 10, costMicros: 20 });

    const parentTrace = t.read(parent).trace;
    const childTrace = t.read(child).trace;
    expect(childTrace.parentTraceId).toBe(parentTrace.traceId);
    expect(parentTrace.parentTraceId).toBeNull();
    expect(parentTrace.tokens.prompt).toBe(100);
    expect(childTrace.tokens.prompt).toBe(50);
    const { summary } = t.store.list(PRINCIPAL, AgentTracesListInputSchema.parse({}), Date.now());
    expect(summary).toMatchObject({ traces: 2, tokens: { prompt: 150, output: 15 }, costMicros: 30 });
  });

  it('caps spans with a single truncation marker and no unbounded growth', () => {
    const t = setup({ maxSpansPerTrace: 16 });
    const key = t.begin();
    for (let index = 0; index < 30; index += 1) t.turn(key, { usage: [1, 1, 1] });
    t.settle(key, { promptTokens: 30, outputTokens: 30, costMicros: 30, requests: 30 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 30, outputTokens: 30, costMicros: 30 });
    const { trace, spans } = t.read(key);
    expect(trace.truncated).toBe(true);
    expect(trace.coverage).toBe('partial');
    expect(spans.length).toBeLessThanOrEqual(16);
    expect(trace.spanCount).toBe(spans.length);
    const markers = spans.filter((span) => span.name === 'trace.truncated');
    expect(markers).toHaveLength(1);
    expect(markers[0]!.attributes.dropped_spans).toBeGreaterThan(0);
    // Totals still come from every usage report, not only the recorded spans.
    expect(trace.tokens.prompt).toBe(30);
  });

  it('expires and purges a finished trace past retention', async () => {
    const t = setup({ retentionDays: 1 });
    const key = t.begin();
    t.turn(key);
    t.settle(key);
    t.finish(key, 'SUCCEEDED', { inputTokens: 100, outputTokens: 20, costMicros: 50 });
    const traceId = traceIdFor(key.agentId, key.generation);
    const later = Date.now() + 2 * 86_400_000;
    expect(() => t.store.get(PRINCIPAL, traceId, later)).toThrowError(HarnessError);
    expect(await t.store.purgeExpired(later)).toBe(1);
    expect(t.store.findTrace(traceId)).toBeUndefined();
    expect(t.state.database.prepare('SELECT COUNT(*) AS count FROM agent_trace_spans WHERE trace_id = ?').get(traceId)).toEqual({ count: 0 });
  });

  it('keeps a finished trace past retention while its workflow waits for an approval, then a full retention after the decision', async () => {
    const t = setup({ retentionDays: 1 });
    const key = t.begin();
    t.turn(key);
    t.settle(key);
    t.finish(key, 'SUCCEEDED', { inputTokens: 100, outputTokens: 20, costMicros: 50 });
    const traceId = traceIdFor(key.agentId, key.generation);
    const requestedAt = t.tick();
    const decideBy = requestedAt + 7 * 86_400_000;
    const approval = { approvalId: 'appr-1', actionId: 'act-1', step: 'publish', reasonCode: 'policy' };
    expect(t.recorder.approval(key, { ...approval, phase: 'requested', outcome: 'pending', startedAt: requestedAt, endedAt: requestedAt, decideBy })).not.toBeNull();
    // Three days into a seven-day wait, past the one-day retention: still readable and not purged.
    const waiting = requestedAt + 3 * 86_400_000;
    expect(t.store.get(PRINCIPAL, traceId, waiting).trace.state).toBe('COMPLETED');
    expect(await t.store.purgeExpired(waiting)).toBe(0);
    // The decision lands on the last day of the wait and keeps the trace a full retention after it.
    const decidedAt = decideBy - 1_000;
    expect(t.recorder.approval(key, { ...approval, phase: 'decided', outcome: 'approved', startedAt: requestedAt, endedAt: decidedAt })).not.toBeNull();
    expect(t.recorder.action(key, {
      actionId: 'act-1', actionClass: 'git_push', decision: 'allow', reasonCode: 'policy', state: 'APPLIED', step: 'publish',
      startedAt: decidedAt, endedAt: decideBy + 60_000
    })).not.toBeNull();
    // The publish ends after the decision deadline, so retention now counts from its span.
    expect(t.store.findTrace(traceId)?.expiresAt).toBe(decideBy + 60_000 + 86_400_000);
    expect(t.store.spans(PRINCIPAL, { traceId, limit: 500 }, decidedAt + 1_000).spans.filter((span) => span.kind === 'approval' || span.kind === 'action')).toHaveLength(3);
    expect(await t.store.purgeExpired(decideBy + 60_000 + 86_400_000 - 1)).toBe(0);
    expect(await t.store.purgeExpired(decideBy + 60_000 + 86_400_000)).toBe(1);
  });

  it('holds a full trace through the approval window even though the approval span is dropped', () => {
    const t = setup({ retentionDays: 1, maxSpansPerTrace: 16 });
    const key = t.begin();
    for (let index = 0; index < 20; index += 1) t.turn(key);
    t.settle(key);
    t.finish(key, 'SUCCEEDED', null);
    const traceId = traceIdFor(key.agentId, key.generation);
    const requestedAt = t.tick();
    const decideBy = requestedAt + 7 * 86_400_000;
    expect(t.recorder.approval(key, {
      approvalId: 'appr-1', actionId: 'act-1', step: 'publish', reasonCode: 'policy', phase: 'requested', outcome: 'pending',
      startedAt: requestedAt, endedAt: requestedAt, decideBy
    })).toBeNull();
    expect(t.store.findTrace(traceId)?.expiresAt).toBe(decideBy + 86_400_000);
  });

  it('stores tool inputs only as digests by default and redacts previews when enabled', () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const input = { path: 'notes.md', content: `token=${secret}`, headers: { authorization: `Bearer ${secret}` } };
    for (const previewBytes of [0, 256]) {
      const t = setup({ previewBytes });
      const key = t.begin();
      t.turn(key, { outcome: 'toolUse', tools: [{ id: 'call-1', operation: 'files_write', input }] });
      t.settle(key);
      t.finish(key, 'SUCCEEDED', { inputTokens: 100, outputTokens: 20, costMicros: 50 });
      const tool = t.read(key).byKind('tool_call')[0]!;
      expect(tool.inputDigest).toBe(traceInputDigest(input));
      if (previewBytes === 0) expect(tool.attributes.preview).toBeUndefined();
      else expect(String(tool.attributes.preview)).toContain('[REDACTED]');
      const dump = JSON.stringify(t.state.database.prepare('SELECT * FROM agent_trace_spans').all())
        + JSON.stringify(t.state.database.prepare('SELECT * FROM agent_traces').all());
      expect(dump).not.toContain(secret);
      const traceId = traceIdFor(key.agentId, key.generation);
      for (const format of ['json', 'csv', 'otlp-json'] as const) {
        const exported = t.store.exportable(PRINCIPAL, traceId, Date.now(), 100);
        expect(renderTraceExport(exported.trace, exported.spans, format, 4 * 1024 * 1024).content).not.toContain(secret);
      }
    }
    expect(redactTraceText(`Authorization: Bearer ${secret}`)).not.toContain(secret);
    expect(redactTraceValue({ apiKey: 'plain', nested: { password: 'x' } })).toEqual({ apiKey: '[REDACTED]', nested: { password: '[REDACTED]' } });
  });

  it('writes O(turns) spans, not O(text deltas)', () => {
    const count = (deltas: number) => {
      const t = setup();
      const writes = vi.spyOn(t.store, 'writeSpan');
      const key = t.begin();
      for (let index = 0; index < 3; index += 1) t.turn(key, { deltas });
      t.settle(key);
      t.finish(key, 'SUCCEEDED', { inputTokens: 300, outputTokens: 60, costMicros: 150 });
      return writes.mock.calls.length;
    };
    const few = count(1);
    expect(count(500)).toBe(few);
    // Two writes per turn (open, close) plus a constant: the root's open and close and the budget and
    // gateway settlement spans.
    expect(few).toBeLessThanOrEqual(3 * 2 + 4);
  });
});

describe('secret pattern redaction of credential-named fields', () => {
  const secret = 'Zq7xVb2Lp9Wm4Kc8';
  it.each([
    ['double-quoted JSON key', `{"apiKey": "${secret}", "name": "app"}`],
    ['compact JSON key', `{"password":"${secret}"}`],
    ['single-quoted key', `{'client_secret': '${secret}'}`],
    ['quoted key with an unquoted value', `"db_password" = ${secret}`],
    ['YAML key', `auth:\n  api_key: ${secret}\n`],
    ['quoted YAML key', `'access_token': "${secret}"`],
    ['unquoted assignment', `API_TOKEN=${secret}`]
  ])('redacts the value of a %s', (_name, text) => {
    const redacted = redactSecretPatterns(text);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('[REDACTED]');
  });

  it('leaves fields with ordinary names alone, including names that only contain a credential word', () => {
    expect(redactSecretPatterns('{"name": "app", "port": 8080}')).toBe('{"name": "app", "port": 8080}');
    const text = '{"keywords": "a, b", "primaryKey": "id", "monkey": 1, "tokens_used": 12, "passwordHint": "pet"}';
    expect(redactSecretPatterns(text)).toBe(text);
  });

  it('keeps the key, its closing quote and the value quotes, and replaces only the value', () => {
    expect(redactSecretPatterns(`{"apiKey": "${secret}", "name": "app"}`)).toBe('{"apiKey": "[REDACTED]", "name": "app"}');
    expect(redactSecretPatterns(`{'client_secret':'${secret}'}`)).toBe(`{'client_secret':'[REDACTED]'}`);
    expect(redactSecretPatterns(`API_TOKEN=${secret}\nname=app`)).toBe('API_TOKEN=[REDACTED]\nname=app');
    expect(redactSecretPatterns(`{"token": "a\\"${secret}"}`)).toBe('{"token": "[REDACTED]"}');
  });

  it('never lets the separator of a quoted name cross a line', () => {
    expect(redactSecretPatterns('{"password":\n"name": "app"}')).toBe('{"password":\n"name": "app"}');
    expect(redactSecretPatterns(`tls.key: ${secret}\n`)).toBe('tls.key=[REDACTED]\n');
  });

  // The credential-field pattern as it shipped before quoted names were handled. Everything it redacted
  // must still be redacted: the redactor guards traces, notifications, events and memory copies.
  const PREVIOUS_FIELD_PATTERN = /\b([A-Za-z0-9_]{0,64}(?:key|token|secret|password|passwd|credential)[A-Za-z0-9_]{0,64})\s{0,8}[=:]\s{0,8}("[^"]{0,512}"|'[^']{0,512}'|[^\s,;&]{1,512})/giu;
  const names = [
    'api_key_id', 'access_key_id', 'aws_secret_access_key', 'keywords', 'primaryKey', 'monkey', 'tokens_used',
    'passwordHint', 'secretary', 'key', 'apiKey', 'API_KEY', 'credential_file', 'credentials', 'tokenizer',
    'refresh_token_expiry', 'passwd2', 'my_secret_name', 'keyring', 'publickey', 'name', 'port'
  ];
  const separators = ['=', ': ', ' = ', ':', ':\n  ', '=\t'];
  const values = [
    secret, `"${secret}"`, `'${secret}'`, `${secret}${'v'.repeat(600)}`, `"${secret} with spaces"`,
    // A multi-line quoted value ending in an escaped quote, with no later unescaped quote.
    `"line1\n${secret}\\"`, `'line1\n${secret}\\'`
  ];
  // Seeded values mixing newlines, both quotes, backslashes and separators around the secret.
  let seed = 0x2545f491;
  const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
  const alphabet = ['a', 'b', ' ', '\n', '"', "'", '\\', '\\"', "\\'", '=', ':', ',', ';'];
  const noise = (length: number) => Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');
  for (let index = 0; index < 120; index += 1) {
    const quote = ['"', "'", ''][index % 3]!;
    values.push(`${quote}${noise(Math.floor(random() * 12))}${secret}${noise(Math.floor(random() * 12))}`);
  }
  const cases = names.flatMap((name) => separators.flatMap((separator) => values.map((value) => `${name}${separator}${value}`)));
  /** What the previous field pattern alone left of a text. */
  const previousOutput = (text: string) => text.replace(new RegExp(PREVIOUS_FIELD_PATTERN.source, 'giu'), (_match, name: string) => `${name}=[REDACTED]`);

  it('still redacts every field the previous pattern redacted', () => {
    const previouslyRedacted = cases.filter((text) => new RegExp(PREVIOUS_FIELD_PATTERN.source, 'iu').test(text));
    // The table must exercise names the quoted-name rule would leave visible.
    for (const name of ['api_key_id', 'access_key_id', 'keywords', 'primaryKey', 'monkey']) {
      expect(previouslyRedacted.some((text) => text.startsWith(name))).toBe(true);
    }
    for (const text of previouslyRedacted) expect(redactSecretPatterns(text), text).toContain('[REDACTED]');
    // Wherever the previous pattern hid the secret, the redactor still hides it.
    const hiddenBefore = cases.filter((text) => !previousOutput(text).includes(secret));
    expect(hiddenBefore.some((text) => text.includes('line1\n'))).toBe(true);
    expect(hiddenBefore.length).toBeGreaterThan(1_000);
    for (const text of hiddenBefore) expect(redactSecretPatterns(text), JSON.stringify(text)).not.toContain(secret);
    for (const text of cases.filter((candidate) => !previouslyRedacted.includes(candidate) && /^(?:name|port)\b/u.test(candidate))) {
      expect(redactSecretPatterns(text)).toBe(text);
    }
  });

  it('redacts a long value whole, quoted or not, with no tail in clear', () => {
    for (const text of [`token=${'A'.repeat(5_000)}TAIL`, `"secret": "${'B'.repeat(5_000)} TAIL"`, `password: '${'C'.repeat(5_000)}TAIL'`]) {
      const redacted = redactSecretPatterns(text);
      expect(redacted).toContain('[REDACTED]');
      expect(redacted).not.toContain('TAIL');
    }
  });
});

describe('whole-token redaction of long vendor tokens and JWTs', () => {
  const tail = 'TAILMARK9';
  it.each([
    ['sk- token', `sk-${'a'.repeat(2_500)}${tail}`],
    ['pk- token after a hyphen', `id-pk-${'b'.repeat(3_000)}${tail}`],
    ['GitHub token', `ghp_${'c'.repeat(2_000)}${tail}`],
    ['fine-grained GitHub token', `github_pat_${'d'.repeat(2_000)}${tail}`],
    ['Slack token', `xoxb-${'e'.repeat(2_000)}${tail}`],
    ['bearer token', `Authorization: Bearer ${'f'.repeat(2_000)}${tail}`],
    ['JWT with a long payload', `jwt eyJhbGciOiJIUzI1NiJ9.${'g'.repeat(3_000)}${tail}.${'h'.repeat(43)} end`],
    ['JWT with a long signature', `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.${'i'.repeat(3_000)}${tail}`],
    ['private key over 4,096 characters', `-----BEGIN RSA PRIVATE KEY-----\n${'J'.repeat(6_000)}${tail}\n-----END RSA PRIVATE KEY-----`]
  ])('redacts a %s whole, leaving no tail in clear', (_name, text) => {
    const redacted = redactSecretPatterns(`before ${text} after`);
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).not.toContain(tail);
    expect(redacted.startsWith('before ')).toBe(true);
    expect(redacted.endsWith(' after')).toBe(true);
  });

  it('redacts a JWT whole when one of its segments holds a vendor-token shape', () => {
    for (const inner of ['-sk-abcdefghijkl', '-AKIAABCDEFGHIJKLMNOP', '-ghp_abcdefghijklmnopqrst']) {
      const header = 'eyJhbGciOiJIUzI1NiJ9';
      const payload = `eyJzdWIiOiIxIn0${inner}zz`;
      const signature = 'c2lnbmF0dXJlLXZhbHVl';
      const redacted = redactSecretPatterns(`auth ${header}.${payload}.${signature} done`);
      expect(redacted).toBe('auth [REDACTED] done');
    }
  });

  it('finds exactly what the unbounded JWT pattern finds', () => {
    const reference = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu;
    let seed = 0x1f2e3d4c;
    const random = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
    const pieces = ['eyJ', 'eyJ', '.', '.', '-', '_', 'a', 'ab', 'abcdefgh', 'abcd', ' ', 'x.y', '9'];
    for (let round = 0; round < 3_000; round += 1) {
      const text = Array.from({ length: 1 + Math.floor(random() * 14) }, () => pieces[Math.floor(random() * pieces.length)]).join('');
      expect(redactJwts(text), JSON.stringify(text)).toBe(text.replace(reference, '[REDACTED]'));
    }
  });

  it.each([
    ['-eyJ runs', '-eyJ'.repeat(250_000)],
    ['dotted eyJ segments', `eyJ${'a'.repeat(7)}.`.repeat(90_000)],
    ['sk- runs', 'sk-'.repeat(340_000)],
    ['short sk- tokens', '-sk-1234567'.repeat(90_000)],
    ['bearer runs', 'bearer '.repeat(143_000)],
    ['BEGIN markers without an END', '-----BEGIN PRIVATE KEY-----'.repeat(37_000)],
    ['a single long token', `sk-${'z'.repeat(1_000_000)}`],
    ['unclosed quoted field values', 'token="'.repeat(150_000)],
    ['quoted names with escaped quotes', '"token": "\\'.repeat(100_000)]
  ])('redacts 1 MB of %s in linear time', (_name, text) => {
    expect(text.length).toBeGreaterThanOrEqual(990_000);
    const started = performance.now();
    redactSecretPatterns(text);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});

describe('agent trace redaction cost', () => {
  // A run of identifier characters with no separator was quadratic for the unbounded key pattern:
  // 200 KB took seconds. Every quantifier is now bounded and strings are cut before matching.
  const adversarial = [
    'a'.repeat(1_000_000),
    `${'token'.repeat(200_000)}`,
    `${'x_'.repeat(500_000)}`,
    `Bearer ${'A'.repeat(1_000_000)}`,
    `-----BEGIN PRIVATE KEY-----${'Q'.repeat(1_000_000)}`
  ];

  it.each(adversarial.map((text, index) => [index, text] as const))('digests and previews adversarial input %i within a time budget', (_index, text) => {
    for (const previewBytes of [0, 512]) {
      const t = setup({ previewBytes });
      const key = t.begin();
      t.event(key, { kind: 'lifecycle', phase: 'turn_started' });
      const started = performance.now();
      t.recorder.toolRequested(key, { requestId: 'req-big', operation: 'files_write', input: { path: 'big.txt', content: text, nested: [text] } }, t.tick());
      expect(performance.now() - started).toBeLessThan(1_500);
      const tool = t.read(key).byKind('tool_call')[0]!;
      expect(tool.inputDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
      if (previewBytes > 0) expect(Buffer.byteLength(String(tool.attributes.preview), 'utf8')).toBeLessThanOrEqual(512);
      else expect(tool.attributes.preview).toBeUndefined();
    }
    const started = performance.now();
    redactTraceText(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('bounds the preview walk however wide the input is', () => {
    const wide = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`field_${index}`, 'v'.repeat(2_000)]));
    const started = performance.now();
    const redacted = redactTraceValue(wide) as Record<string, unknown>;
    expect(performance.now() - started).toBeLessThan(500);
    expect(Object.keys(redacted).length).toBeLessThan(256);
  });

  it('digests without matching values: credential-named keys are dropped, everything else counts', () => {
    const base = { path: 'a.ts', content: 'hello', headers: { authorization: 'Bearer one' } };
    expect(traceInputDigest(base)).toBe(traceInputDigest({ ...base, headers: { authorization: 'Bearer two' } }));
    expect(traceInputDigest(base)).not.toBe(traceInputDigest({ ...base, content: 'hello!' }));
    expect(traceInputDigest({ b: 1, a: 2 })).toBe(traceInputDigest({ a: 2, b: 1 }));
    expect(traceInputDigest(undefined)).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });
});

describe('agent trace usage semantics', () => {
  it('reports uncached prompt tokens on the settlement-only path, keeping the gateway total in reconciliation', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { outcome: 'stop', usage: null });
    t.settle(key, { promptTokens: 1_000, cacheReadTokens: 600, cacheWriteTokens: 100, outputTokens: 50, costMicros: 70, requests: 1 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 0, outputTokens: 0, costMicros: 0 });
    const { trace, byKind } = t.read(key);
    // `prompt` is uncached input on every path: the runtime reports it so, the gateway total is reduced.
    expect(trace.tokens).toMatchObject({ prompt: 300, cacheRead: 600, cacheWrite: 100, output: 50 });
    expect(byKind('gateway')[0]!.tokens).toMatchObject({ prompt: 300, cacheRead: 600, cacheWrite: 100 });
    expect(trace.reconciliation.gateway?.promptTokens).toBe(1_000);
  });

  it('keeps the runtime path uncached: cache counters are separate from the prompt', () => {
    const t = setup();
    const key = t.begin();
    t.event(key, { kind: 'lifecycle', phase: 'turn_started' });
    t.event(key, { kind: 'lifecycle', phase: 'turn_ended', outcome: 'stop' });
    t.recorder.observeUsage(key, { inputTokens: 300, outputTokens: 50, costMicros: 70, cacheReadTotal: 600, cacheWriteTotal: 100 }, t.tick());
    t.settle(key, { promptTokens: 1_000, cacheReadTokens: 600, cacheWriteTokens: 100, outputTokens: 50, costMicros: 70, requests: 1 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 300, outputTokens: 50, costMicros: 70 });
    expect(t.read(key).trace.tokens).toMatchObject({ prompt: 300, cacheRead: 600, cacheWrite: 100 });
  });

  it('treats a billed call with zero counted tokens as reported usage', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { outcome: 'stop', usage: [0, 0, 25] });
    t.settle(key, { promptTokens: 0, outputTokens: 0, costMicros: 25, requests: 1 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 0, outputTokens: 0, costMicros: 25 });
    const { trace, byKind } = t.read(key);
    expect(byKind('model_call')[0]).toMatchObject({ state: 'OK', costMicros: 25 });
    expect(byKind('model_call')[0]!.attributes.usage_missing).toBeUndefined();
    expect(trace.reconciliation.reasons).not.toContain('cost_out_of_tolerance');
    expect(trace.reconciliationStatus).toBe('reconciled');
  });
});

describe('agent trace coverage rule', () => {
  // Coverage is about data completeness, not the run's outcome: a failed run can be fully covered and
  // a completed one can be partial.
  it('marks a FAILED run with complete data full', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { usage: [10, 2, 3] });
    t.settle(key, { promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 1 });
    t.finish(key, 'FAILED', { inputTokens: 10, outputTokens: 2, costMicros: 3 });
    expect(t.read(key).trace).toMatchObject({ state: 'FAILED', coverage: 'full' });
  });

  it.each([
    ['usage missing on a call', (t: ReturnType<typeof setup>, key: TraceRunKey) => {
      t.turn(key, { usage: null });
      t.settle(key, { promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 1 });
    }],
    ['no settlement', (t: ReturnType<typeof setup>, key: TraceRunKey) => { t.turn(key, { usage: [10, 2, 3] }); }],
    ['a request without usage at the gateway', (t: ReturnType<typeof setup>, key: TraceRunKey) => {
      t.turn(key, { usage: [10, 2, 3] });
      t.settle(key, { promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 2, requestsWithoutUsage: 1 });
    }],
    ['a span left open', (t: ReturnType<typeof setup>, key: TraceRunKey) => {
      t.turn(key, { usage: [10, 2, 3] });
      t.event(key, { kind: 'lifecycle', phase: 'turn_started' });
      t.settle(key, { promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 1 });
    }]
  ] as const)('marks a COMPLETED run partial with %s', (_label, arrange) => {
    const t = setup();
    const key = t.begin();
    arrange(t, key);
    t.finish(key, 'SUCCEEDED', { inputTokens: 10, outputTokens: 2, costMicros: 3 });
    expect(t.read(key).trace).toMatchObject({ state: 'COMPLETED', coverage: 'partial' });
  });

  it('is the rule the public docs and the agent skill state', () => {
    for (const relative of ['../../../docs/mcp-api/agent-traces-models-and-accounts.md', '../../../.agents/skills/cloudharness/references/agent-traces.md']) {
      const text = readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\s+/gu, ' ');
      expect(text, relative).toMatch(/data completeness/u);
      expect(text, relative).toMatch(/failed (?:or cancelled )?run (?:with|whose) (?:complete data|every span closed with usage) is `"full"`/u);
      expect(text, relative).not.toMatch(/Anything but `COMPLETED` has `coverage: "partial"`/u);
      expect(text, relative).not.toMatch(/did not complete normally/u);
    }
  });
});

describe('agent trace budget and hook spans', () => {
  it('records the reservation, the lease issue, the limit once and the settlement as budget spans', () => {
    const t = setup();
    const key = t.begin();
    t.recorder.budget(key, { phase: 'reserve', reservedCostMicros: 500_000, at: t.tick() });
    const issueStart = t.tick();
    t.recorder.budget(key, { phase: 'lease_issue', outcome: 'issued', startedAt: issueStart, endedAt: t.tick(5) });
    t.turn(key, { usage: [10, 2, 3] });
    t.recorder.budget(key, { phase: 'limit', limit: 'output_bytes', at: t.tick() });
    t.recorder.budget(key, { phase: 'limit', limit: 'output_bytes', at: t.tick() });
    t.settle(key, { promptTokens: 10, outputTokens: 2, costMicros: 3, requests: 1 });
    t.finish(key, 'LIMIT_EXCEEDED', { inputTokens: 10, outputTokens: 2, costMicros: 3 });
    const { trace, byKind } = t.read(key);
    const budget = byKind('budget');
    expect(budget.map((span) => [span.name, span.state, span.errorClass])).toEqual([
      ['budget.reserve', 'OK', null],
      ['budget.lease_issue', 'OK', null],
      ['budget.limit', 'ERROR', 'budget'],
      ['budget.settle', 'OK', null]
    ]);
    expect(budget[0]!.attributes).toEqual({ reserved_cost_micros: 500_000 });
    expect(budget[1]!.durationMs).toBe(5);
    expect(budget[2]!.attributes).toEqual({ limit: 'output_bytes' });
    expect(budget[3]!.attributes).toMatchObject({ reserved_cost_micros: 500_000, settled_cost_micros: 3, settlement_reason: 'revoked' });
    // Budget spans carry no cost of their own, so span sums still reconcile with the ledger.
    expect(budget.every((span) => span.costMicros === null)).toBe(true);
    expect(trace).toMatchObject({ state: 'FAILED', finishReason: 'limit_exceeded', reconciliationStatus: 'reconciled' });
  });

  it('records a gateway budget refusal as a budget error and the run limit, apart from throttling', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { outcome: 'error', errorClass: 'rate_limit', usage: [0, 0, 0] });
    t.turn(key, { outcome: 'error', errorClass: 'budget', usage: [0, 0, 0] });
    t.recorder.budget(key, { phase: 'limit', limit: 'output_bytes', at: t.tick() });
    t.settle(key, { promptTokens: 0, outputTokens: 0, costMicros: 0, requests: 2 });
    t.finish(key, 'LIMIT_EXCEEDED', { inputTokens: 0, outputTokens: 0, costMicros: 0 });
    const { byKind } = t.read(key);
    expect(byKind('model_call').map((span) => [span.state, span.errorClass])).toEqual([['ERROR', 'rate_limit'], ['ERROR', 'budget']]);
    const limits = byKind('budget').filter((span) => span.name === 'budget.limit');
    expect(limits.map((span) => [span.state, span.errorClass, span.attributes])).toEqual([['ERROR', 'budget', { limit: 'model_budget' }]]);
  });

  it('marks a refused lease issue as a budget error and an ambiguous one unknown', () => {
    const t = setup();
    const refused = t.begin();
    t.recorder.budget(refused, { phase: 'lease_issue', outcome: 'refused', startedAt: t.tick(), endedAt: t.tick() });
    const ambiguous = t.begin();
    t.recorder.budget(ambiguous, { phase: 'lease_issue', outcome: 'unknown', startedAt: t.tick(), endedAt: t.tick() });
    expect(t.read(refused).byKind('budget')[0]).toMatchObject({ state: 'ERROR', errorClass: 'budget', attributes: { outcome: 'refused' } });
    expect(t.read(ambiguous).byKind('budget')[0]).toMatchObject({ state: 'UNKNOWN', errorClass: null, attributes: { outcome: 'unknown' } });
  });

  it('records an unknown settlement when the drain returned none', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { usage: [10, 2, 3] });
    t.recorder.settled(key, undefined, t.tick());
    t.finish(key, 'CANCELLED', { inputTokens: 10, outputTokens: 2, costMicros: 3 });
    expect(t.read(key).byKind('budget')).toEqual([expect.objectContaining({ name: 'budget.settle', state: 'UNKNOWN' })]);
  });

  it('keeps the hook kind reserved: no agent-reachable operation runs a workspace hook', () => {
    // Workspace lifecycle hooks run only on commit, finalize, checkout and workspace open. An agent
    // reaches the workspace only through the brokered proxy operations, none of which runs a hook,
    // so a hook span cannot occur inside an agent run. The kind stays in the contract for that path.
    // Commits, checkouts and pushes of a coding workflow are runner steps, never agent operations.
    expect(TRACE_SPAN_KINDS).toContain('hook');
    const hookTriggering = ['git_commit', 'workspace_finalize', 'git_checkout', 'workspace_open', 'hooks_run', 'repository_add'];
    for (const operation of AgentProxyOperationSchema.options) expect(hookTriggering).not.toContain(operation);
    expect(AgentProxyOperationSchema.options.every((operation) => /^(?:(?:files|grep|symbols)_|exec_run$|git_status$|git_diff$|git_log$|github_read$|mission_spawn$|mission_status$)/u.test(operation))).toBe(true);

    const t = setup();
    const key = t.begin();
    t.recorder.budget(key, { phase: 'reserve', reservedCostMicros: 1, at: t.tick() });
    t.turn(key, { tools: [{ id: 'call-1', operation: 'files_write', input: { path: 'a' } }] });
    t.settle(key);
    t.finish(key, 'SUCCEEDED', { inputTokens: 100, outputTokens: 20, costMicros: 50 });
    expect(t.read(key).byKind('hook')).toEqual([]);
  });
});

describe('agent trace finish', () => {
  it('drops the in-memory run even when the trace row is already gone', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key);
    expect(t.recorder.openRuns).toBe(1);
    t.state.database.prepare('DELETE FROM agent_traces WHERE trace_id = ?').run(traceIdFor(key.agentId, key.generation));
    t.finish(key, 'SUCCEEDED', null);
    expect(t.recorder.openRuns).toBe(0);
  });
});

describe('agent trace recorder resilience', () => {
  it('never throws into the lifecycle when the store fails, and downgrades the trace', () => {
    const t = setup();
    const key = t.begin();
    const failure = vi.spyOn(t.store, 'writeSpan').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => t.turn(key)).not.toThrow();
    failure.mockRestore();
    t.settle(key);
    t.finish(key, 'SUCCEEDED', { inputTokens: 100, outputTokens: 20, costMicros: 50 });
    const { trace } = t.read(key);
    expect(trace.coverage).toBe('partial');
    expect(trace.reconciliation.reasons).toContain('recorder_degraded');
    expect(t.log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.log.mock.calls)).toContain('agent trace recording degraded');
  });

  it('marks unreconciled totals when the spans disagree with the usage ledger', () => {
    const t = setup();
    const key = t.begin();
    t.turn(key, { usage: [100, 20, 50] });
    t.settle(key, { promptTokens: 100, outputTokens: 20, costMicros: 50, requests: 1 });
    t.finish(key, 'SUCCEEDED', { inputTokens: 120, outputTokens: 20, costMicros: 60 });
    const { trace } = t.read(key);
    expect(trace.reconciliationStatus).toBe('unreconciled');
    expect(trace.reconciliation.reasons).toEqual(expect.arrayContaining(['input_tokens_mismatch', 'cost_out_of_tolerance']));
  });

  it('ignores events of unknown runs and malformed events', () => {
    const t = setup();
    const key = nextAgent();
    expect(() => t.event(key, { kind: 'lifecycle', phase: 'turn_started' })).not.toThrow();
    const started = t.begin();
    expect(() => t.recorder.observeEvent(started, 'not-an-object', t.tick())).not.toThrow();
    expect(() => t.event(started, { kind: 'tool', phase: 'started' })).not.toThrow();
    expect(t.log).not.toHaveBeenCalled();
  });
});
