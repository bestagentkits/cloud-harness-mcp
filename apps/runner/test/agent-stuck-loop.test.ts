import { describe, expect, it } from 'vitest';
import { normaliseFailureOutput, StuckLoopGuard, type StuckLoopObservation } from '../src/agent-stuck-loop.js';

const failure = (overrides: Partial<StuckLoopObservation> = {}): StuckLoopObservation => ({
  operation: 'exec_run', inputDigest: 'digest-a', ok: false, errorCode: null, exitCode: 1,
  output: 'Error: test failed at 2026-12-06T10:00:00Z after 120ms (src/a.ts:10:4)', mutation: true, ...overrides
});

describe('StuckLoopGuard', () => {
  it('steers once at the steer threshold and stops at the stop threshold', () => {
    const guard = new StuckLoopGuard(3, 5);
    expect([1, 2, 3, 4, 5].map(() => guard.observe(failure()))).toEqual(['none', 'none', 'steer', 'none', 'stop']);
    expect(guard.state()).toEqual({ repeatedFailures: 5, steered: true });
  });

  it('treats timestamps, durations, and line numbers as the same failure', () => {
    const guard = new StuckLoopGuard(2, 0);
    guard.observe(failure());
    expect(guard.observe(failure({ output: 'Error: test failed at 2026-12-07T11:22:33Z after 98ms (src/a.ts:12:9)' }))).toBe('steer');
  });

  it('resets on a different failure or a successful mutation, but not on a successful read', () => {
    const guard = new StuckLoopGuard(0, 3);
    guard.observe(failure());
    guard.observe(failure());
    expect(guard.observe(failure({ inputDigest: 'digest-b' }))).toBe('none');
    expect(guard.state().repeatedFailures).toBe(1);
    guard.observe(failure({ inputDigest: 'digest-b' }));
    guard.observe({ operation: 'files_read', inputDigest: 'r', ok: true, mutation: false });
    expect(guard.observe(failure({ inputDigest: 'digest-b' }))).toBe('stop');
    guard.observe({ operation: 'files_write', inputDigest: 'w', ok: true, mutation: true });
    expect(guard.state().repeatedFailures).toBe(0);
  });

  it('distinguishes error codes and exit codes', () => {
    const guard = new StuckLoopGuard(2, 0);
    guard.observe(failure({ exitCode: 1 }));
    expect(guard.observe(failure({ exitCode: 2 }))).toBe('none');
    expect(guard.observe(failure({ exitCode: 2, errorCode: 'TIMEOUT' }))).toBe('none');
  });

  it('is off when both thresholds are zero', () => {
    const guard = new StuckLoopGuard(0, 0);
    expect(guard.enabled).toBe(false);
    for (let index = 0; index < 10; index += 1) expect(guard.observe(failure())).toBe('none');
    expect(guard.state().repeatedFailures).toBe(0);
  });

  it('bounds the normalised output head', () => {
    expect(normaliseFailureOutput('z '.repeat(10_000)).length).toBe(512);
    expect(normaliseFailureOutput('id deadbeefcafe0123 at line 42')).toBe('id <hex> at line 0');
  });
});
