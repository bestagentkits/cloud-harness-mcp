import { describe, expect, it } from 'vitest';
import { GENERATED_IDEMPOTENCY_KEY_OPERATIONS, TOOL_SCHEMA_BY_NAME, TOOL_SPECS } from '../src/index.js';

const workspaceId = `ws_${'a'.repeat(24)}`;
const agentId = `agent_${'b'.repeat(32)}`;

const minimal: Record<(typeof GENERATED_IDEMPOTENCY_KEY_OPERATIONS)[number], Record<string, unknown>> = {
  workspace_open: { repositoryUrl: 'https://github.com/example/repository.git' },
  shell_open: { workspaceId },
  sessions_open: { workspaceId, name: 'dev' },
  tasks_run: { workspaceId, command: 'npm test' },
  agent_spawn: { workspaceId, prompt: 'p', profileId: 'default', proxyOperations: ['files_read'] },
  agent_message: { workspaceId, agentId, mode: 'steer', message: 'hello' }
};

describe('optional idempotency keys on interactive creates', () => {
  it.each(GENERATED_IDEMPOTENCY_KEY_OPERATIONS)('%s accepts an omitted key and still validates a supplied one', (operation) => {
    const schema = TOOL_SCHEMA_BY_NAME[operation];
    expect(schema.parse(minimal[operation])).not.toHaveProperty('idempotencyKey');
    expect(schema.parse({ ...minimal[operation], idempotencyKey: 'caller-key-123' })).toMatchObject({ idempotencyKey: 'caller-key-123' });
    expect(() => schema.parse({ ...minimal[operation], idempotencyKey: 'bad key!' })).toThrow();
  });

  it('keeps the key required where a duplicate is costly or irreversible', () => {
    for (const operation of ['workspace_repos_finalize', 'github_repository_create', 'model_profile_create', 'model_profile_update', 'workspace_repo_add', 'workspace_repo_remove'] as const) {
      const shape = (TOOL_SCHEMA_BY_NAME[operation] as unknown as { shape?: Record<string, { isOptional(): boolean }> }).shape;
      expect(shape?.idempotencyKey?.isOptional(), operation).toBe(false);
    }
  });

  it('names only real tools', () => {
    const names = new Set(TOOL_SPECS.map((spec) => spec.name));
    for (const operation of GENERATED_IDEMPOTENCY_KEY_OPERATIONS) expect(names.has(operation), operation).toBe(true);
  });
});
