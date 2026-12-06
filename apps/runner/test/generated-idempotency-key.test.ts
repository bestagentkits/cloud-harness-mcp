import { describe, expect, it } from 'vitest';
import { GENERATED_IDEMPOTENCY_KEY_OPERATIONS, IdempotencyKeySchema } from '@cloud-harness/contracts';
import { generateIdempotencyKey, withGeneratedIdempotencyKey } from '../src/generated-idempotency-key.js';

describe('server-generated idempotency keys', () => {
  it('generates distinct keys that satisfy the public key schema', () => {
    const keys = new Set(Array.from({ length: 50 }, () => generateIdempotencyKey()));
    expect(keys.size).toBe(50);
    for (const key of keys) expect(IdempotencyKeySchema.parse(key)).toBe(key);
  });

  it.each(GENERATED_IDEMPOTENCY_KEY_OPERATIONS)('fills an omitted key for %s and keeps a supplied one', (operation) => {
    const generated = withGeneratedIdempotencyKey(operation, { workspaceId: 'ws' });
    expect(generated.idempotencyKey).toMatch(/^gen\./u);
    expect(withGeneratedIdempotencyKey(operation, { idempotencyKey: 'caller-key-1' }).idempotencyKey).toBe('caller-key-1');
  });

  it('never adds a key to an operation outside the allowlist', () => {
    for (const operation of ['agent_spawn', 'agent_message', 'github_repository_create', 'workspace_repos_finalize', 'model_profile_create', 'files_write'] as const) {
      expect(withGeneratedIdempotencyKey(operation, {})).not.toHaveProperty('idempotencyKey');
    }
  });
});
