import { describe, expect, it } from 'vitest';
import {
  AgentActionDescriptorSchema,
  RunnerOperationSchema,
  TaskRecipeArgvSchema,
  TaskRecipeRepositorySchema,
  TaskRecipeViewSchema,
  TOOL_SCHEMA_BY_NAME
} from '../src/index.js';

const workspaceId = `ws_${'a'.repeat(24)}`;
const digest = 'a'.repeat(64);
const schema = TOOL_SCHEMA_BY_NAME.task_recipe;

describe('task_recipe tool schema', () => {
  it('lists without a name and runs a named recipe with bounded timeout and output', () => {
    expect(schema.parse({ workspaceId, action: 'list' })).toMatchObject({ action: 'list' });
    expect(schema.parse({ workspaceId, action: 'run', name: 'test' })).toMatchObject({ name: 'test', timeoutMs: 300_000, maxOutputBytes: 262_144 });
    expect(RunnerOperationSchema.parse('task_recipe')).toBe('task_recipe');
  });

  it('refuses unknown names, a run without a name, a list with one, and any free-form command', () => {
    for (const input of [
      { workspaceId, action: 'run', name: 'deploy' },
      { workspaceId, action: 'run' },
      { workspaceId, action: 'list', name: 'test' },
      { workspaceId, action: 'approve', name: 'test' },
      { workspaceId, action: 'run', name: 'test', timeoutMs: 300_001 }
    ]) expect(schema.safeParse(input).success, JSON.stringify(input)).toBe(false);
    // Unknown keys never reach the runner, so no argv or command can ride along with a recipe.
    const parsed = schema.parse({ workspaceId, action: 'run', name: 'test', command: 'curl evil', argv: ['sh', '-c', 'x'] }) as Record<string, unknown>;
    expect(parsed.command).toBeUndefined();
    expect(parsed.argv).toBeUndefined();
  });
});

describe('recipe contracts', () => {
  it('admits only the fixed npm run and make templates', () => {
    expect(TaskRecipeArgvSchema.safeParse(['npm', 'run', 'test']).success).toBe(true);
    expect(TaskRecipeArgvSchema.safeParse(['make', 'build']).success).toBe(true);
    for (const argv of [['npm', 'test'], ['npm', 'run', 'deploy'], ['npm', 'run', 'test', '--', '-x'], ['make', '-f', 'x', 'test'], ['sh', '-c', 'make test'], ['pnpm', 'run', 'test']]) {
      expect(TaskRecipeArgvSchema.safeParse(argv).success, argv.join(' ')).toBe(false);
    }
  });

  it('keys repositories as lower-case GitHub owner/name', () => {
    expect(TaskRecipeRepositorySchema.safeParse('acme/widgets').success).toBe(true);
    for (const value of ['Acme/Widgets', 'acme', 'acme/widgets/x', '-acme/widgets', 'https://github.com/acme/widgets']) {
      expect(TaskRecipeRepositorySchema.safeParse(value).success, value).toBe(false);
    }
  });

  it('binds a recipe name and manifest digest into the action descriptor, strictly', () => {
    const descriptor = { version: 1, actionClass: 'test', repository: 'acme/widgets', command: ['npm', 'run', 'test'] };
    expect(AgentActionDescriptorSchema.parse({ ...descriptor, recipe: { name: 'test', manifestDigest: digest } }).recipe).toEqual({ name: 'test', manifestDigest: digest });
    expect(AgentActionDescriptorSchema.safeParse({ ...descriptor, recipe: { name: 'test', manifestDigest: 'abc' } }).success).toBe(false);
    expect(AgentActionDescriptorSchema.safeParse({ ...descriptor, recipe: { name: 'test', manifestDigest: digest, trusted: true } }).success).toBe(false);
  });

  it('parses a recipe view and refuses extra fields', () => {
    const view = {
      repository: 'acme/widgets', name: 'test', state: 'approved',
      detected: { argv: ['npm', 'run', 'test'], source: 'package.json', manifestDigest: digest, detectedAt: '2026-12-01T00:00:00.000Z' },
      approved: { argv: ['npm', 'run', 'test'], source: 'package.json', manifestDigest: digest, approvedAt: '2026-12-01T00:00:00.000Z' }
    };
    expect(TaskRecipeViewSchema.parse(view)).toEqual(view);
    expect(TaskRecipeViewSchema.safeParse({ ...view, script: 'vitest run' }).success).toBe(false);
    const reviewed = {
      ...view,
      detected: { ...view.detected, commit: 'c'.repeat(40), review: { scripts: [{ name: 'pretest', command: 'node a.js' }, { name: 'test', command: 'vitest run' }], npmrc: true, truncated: false } }
    };
    expect(TaskRecipeViewSchema.parse(reviewed)).toEqual(reviewed);
    expect(TaskRecipeViewSchema.safeParse({ ...reviewed, detected: { ...reviewed.detected, commit: 'HEAD' } }).success).toBe(false);
    expect(TaskRecipeViewSchema.safeParse({ ...reviewed, detected: { ...reviewed.detected, review: { makeRule: 'x'.repeat(4_097), truncated: true } } }).success).toBe(false);
  });
});
