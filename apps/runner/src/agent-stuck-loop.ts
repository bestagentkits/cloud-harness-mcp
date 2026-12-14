import { createHash } from 'node:crypto';

/** The terminal reason the runner writes when the stuck-loop guard ends an agent; classified as STUCK_LOOP. */
export const STUCK_LOOP_TERMINAL_REASON = 'agent repeated the same failing tool call';

/** The one steer message the guard sends; fixed text, so it carries nothing the agent controls. */
export const STUCK_LOOP_STEER_MESSAGE = 'The runner noticed you repeating the same failing tool call with the same error. '
  + 'Stop retrying it unchanged: read the error, inspect the relevant files, and change your approach. '
  + 'If you keep repeating it, the runner will end this run.';

const OUTPUT_HEAD_CHARS = 512;

/**
 * Normalises the head of a failure's output so incidental noise (timestamps, durations, hex ids, line
 * and column numbers) does not make the same failure look new.
 */
export function normaliseFailureOutput(text: string): string {
  return text.slice(0, OUTPUT_HEAD_CHARS * 4)
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu, '<time>')
    .replace(/\b[0-9a-f]{8,}\b/giu, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m)\b/gu, '<duration>')
    .replace(/\d+/gu, '0')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, OUTPUT_HEAD_CHARS);
}

export type StuckLoopObservation = {
  operation: string;
  /** Digest of the tool input, so a different command or path is a different call. */
  inputDigest: string;
  ok: boolean;
  /** Present for a failed result. */
  errorCode?: string | null;
  exitCode?: number | null;
  output?: string;
  /** True when the call was a workspace mutation; a successful one resets the guard. */
  mutation: boolean;
};

export type StuckLoopDecision = 'none' | 'steer' | 'stop';

/**
 * Bounded, deterministic supervision of one agent run. It counts consecutive identical failures (same
 * operation, input digest, error code, exit code, and normalised output head). Any successful mutation, or
 * a different failure, resets the count. At `steerAfter` it asks for one steer; at `stopAfter` it asks
 * for the run to end. A threshold of 0 turns that step off. It never holds more than one fingerprint.
 */
export class StuckLoopGuard {
  private fingerprint: string | null = null;
  private count = 0;
  private steered = false;

  constructor(private readonly steerAfter: number, private readonly stopAfter: number) {}

  get enabled(): boolean {
    return this.steerAfter > 0 || this.stopAfter > 0;
  }

  observe(observation: StuckLoopObservation): StuckLoopDecision {
    if (!this.enabled) return 'none';
    if (observation.ok) {
      if (observation.mutation) {
        this.fingerprint = null;
        this.count = 0;
      }
      return 'none';
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([
      observation.operation,
      observation.inputDigest,
      observation.errorCode ?? null,
      observation.exitCode ?? null,
      normaliseFailureOutput(observation.output ?? '')
    ])).digest('hex');
    if (fingerprint === this.fingerprint) this.count += 1;
    else {
      this.fingerprint = fingerprint;
      this.count = 1;
    }
    if (this.stopAfter > 0 && this.count >= this.stopAfter) return 'stop';
    if (this.steerAfter > 0 && this.count >= this.steerAfter && !this.steered) {
      this.steered = true;
      return 'steer';
    }
    return 'none';
  }

  state(): { repeatedFailures: number; steered: boolean } {
    return { repeatedFailures: this.count, steered: this.steered };
  }
}
