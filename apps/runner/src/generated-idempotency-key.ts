import { randomUUID } from 'node:crypto';
import { GENERATED_IDEMPOTENCY_KEY_OPERATIONS, type RunnerOperation } from '@cloud-harness/contracts';

const GENERATED_KEY_OPERATIONS: ReadonlySet<RunnerOperation> = new Set(GENERATED_IDEMPOTENCY_KEY_OPERATIONS);

/** A fresh key for a create the caller sent without one; it matches IdempotencyKeySchema. */
export function generateIdempotencyKey(): string {
  return `gen.${randomUUID()}`;
}

/**
 * Gives an interactive create a server-generated key when the caller omitted it, so every later
 * step records the call exactly as a keyed one. A caller-supplied key is kept unchanged, with its
 * strict replay semantics; operations outside the allowlist are returned as validated.
 */
export function withGeneratedIdempotencyKey(operation: RunnerOperation, validated: Record<string, unknown>): Record<string, unknown> {
  if (!GENERATED_KEY_OPERATIONS.has(operation) || typeof validated.idempotencyKey === 'string') return validated;
  return { ...validated, idempotencyKey: generateIdempotencyKey() };
}
