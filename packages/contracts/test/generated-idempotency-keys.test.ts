import { describe, expect, it } from 'vitest';
import { GENERATED_IDEMPOTENCY_KEY_OPERATIONS, IdempotencyKeySchema, TOOL_SCHEMA_BY_NAME, TOOL_SPECS, generateIdempotencyKey, withGeneratedIdempotencyKey } from '../src/index.js';

const workspaceId = `ws_${'a'.repeat(24)}`;
const agentId = `agent_${'b'.repeat(32)}`;

const minimal: Record<(typeof GENERATED_IDEMPOTENCY_KEY_OPERATIONS)[number], Record<string, unknown>> = {
  workspace_open: { repositoryUrl: 'https://github.com/example/repository.git' },
  shell_open: { workspaceId },
  sessions_open: { workspaceId, name: 'dev' },
  tasks_run: { workspaceId, command: 'npm test' }
};

describe('optional idempotency keys on interactive creates', () => {
  it.each(GENERATED_IDEMPOTENCY_KEY_OPERATIONS)('%s accepts an omitted key and still validates a supplied one', (operation) => {
    const schema = TOOL_SCHEMA_BY_NAME[operation];
    expect(schema.parse(minimal[operation])).not.toHaveProperty('idempotencyKey');
    expect(schema.parse({ ...minimal[operation], idempotencyKey: 'caller-key-123' })).toMatchObject({ idempotencyKey: 'caller-key-123' });
    expect(() => schema.parse({ ...minimal[operation], idempotencyKey: 'bad key!' })).toThrow();
  });

  it('keeps the key required where a duplicate spends model budget', () => {
    expect(() => TOOL_SCHEMA_BY_NAME.agent_spawn.parse({ workspaceId, prompt: 'p', proxyOperations: ['files_read'] })).toThrow();
    expect(() => TOOL_SCHEMA_BY_NAME.agent_message.parse({ workspaceId, agentId, mode: 'steer', message: 'hello' })).toThrow();
    expect(TOOL_SCHEMA_BY_NAME.agent_spawn.parse({ workspaceId, prompt: 'p', proxyOperations: ['files_read'], idempotencyKey: 'spawn-key-1' })).not.toHaveProperty('profileId');
  });

  it('keeps the key required where a duplicate is costly or irreversible', () => {
    for (const operation of ['agent_spawn', 'agent_message', 'workspace_repos_finalize', 'github_repository_create', 'model_profile_create', 'model_profile_update', 'workspace_repo_add', 'workspace_repo_remove'] as const) {
      const shape = (TOOL_SCHEMA_BY_NAME[operation] as unknown as { shape?: Record<string, { isOptional(): boolean }> }).shape;
      expect(shape?.idempotencyKey?.isOptional(), operation).toBe(false);
    }
  });

  it('generates distinct keys that satisfy the public key schema', () => {
    const keys = new Set(Array.from({ length: 50 }, () => generateIdempotencyKey()));
    expect(keys.size).toBe(50);
    for (const key of keys) expect(IdempotencyKeySchema.parse(key)).toBe(key);
  });

  it('fills an omitted key only for the allowlisted creates and keeps a supplied one', () => {
    for (const operation of GENERATED_IDEMPOTENCY_KEY_OPERATIONS) {
      expect(withGeneratedIdempotencyKey(operation, {}).idempotencyKey).toMatch(/^gen\./u);
      expect(withGeneratedIdempotencyKey(operation, { idempotencyKey: 'caller-key-1' }).idempotencyKey).toBe('caller-key-1');
    }
    for (const operation of ['agent_spawn', 'agent_message', 'github_repository_create']) {
      expect(withGeneratedIdempotencyKey(operation, {})).not.toHaveProperty('idempotencyKey');
    }
  });

  it('names only real tools', () => {
    const names = new Set(TOOL_SPECS.map((spec) => spec.name));
    for (const operation of GENERATED_IDEMPOTENCY_KEY_OPERATIONS) expect(names.has(operation), operation).toBe(true);
  });
});
