import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AGENT_POLICY_LIMITS, EXEC_ARGV_LIMITS, TOOL_SCHEMA_BY_NAME } from '../src/index.js';

const schema = TOOL_SCHEMA_BY_NAME.exec_run;
const workspaceId = `ws_${'a'.repeat(24)}`;

describe('exec_run structured argv', () => {
  it('accepts exactly one of command or argv', () => {
    expect(schema.parse({ workspaceId, command: 'npm test' })).toMatchObject({ command: 'npm test', cwd: '.' });
    expect(schema.parse({ workspaceId, argv: ['npm', 'test', '--', '-t', 'a b'] })).toMatchObject({ argv: ['npm', 'test', '--', '-t', 'a b'] });
    expect(() => schema.parse({ workspaceId })).toThrow(/exactly one of command or argv/);
    expect(() => schema.parse({ workspaceId, command: 'npm test', argv: ['npm', 'test'] })).toThrow(/exactly one of command or argv/);
  });

  it('keeps argv elements literal and bounded', () => {
    expect(() => schema.parse({ workspaceId, argv: [] })).toThrow();
    expect(() => schema.parse({ workspaceId, argv: ['node', ''] })).toThrow();
    expect(() => schema.parse({ workspaceId, argv: ['node', 'a\u0000b'] })).toThrow(/NUL/);
    expect(() => schema.parse({ workspaceId, argv: ['node', 'x'.repeat(EXEC_ARGV_LIMITS.maxTokenLength + 1)] })).toThrow();
    expect(() => schema.parse({ workspaceId, argv: Array.from({ length: EXEC_ARGV_LIMITS.maxTokens + 1 }, () => 'x') })).toThrow();
    expect(schema.parse({ workspaceId, argv: ['printf', '%s', '$(id); `id` | cat'] }).argv).toEqual(['printf', '%s', '$(id); `id` | cat']);
  });

  it('refuses an argv whose program is an environment assignment', () => {
    expect(() => schema.parse({ workspaceId, argv: ['LD_PRELOAD=/tmp/x.so', 'node'] })).toThrow(/NAME=value/);
    expect(() => schema.parse({ workspaceId, argv: ['PATH+=/tmp', 'node'] })).toThrow(/NAME=value/);
    expect(schema.parse({ workspaceId, argv: ['node', 'FOO=bar'] }).argv).toEqual(['node', 'FOO=bar']);
  });

  it('keeps privileged execution on the shell-command approval path only', () => {
    expect(() => schema.parse({ workspaceId, argv: ['id'], privileged: true })).toThrow(/privileged/);
    expect(schema.parse({ workspaceId, command: 'id', privileged: true })).toMatchObject({ privileged: true });
  });

  it('matches the policy descriptor command limits, so every accepted argv can be analyzed', () => {
    expect(EXEC_ARGV_LIMITS.maxTokens).toBe(AGENT_POLICY_LIMITS.maxCommandTokens);
    const json = z.toJSONSchema(schema, { io: 'input' }) as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(json.properties)).toEqual(expect.arrayContaining(['command', 'argv']));
    expect(json.required ?? []).not.toContain('command');
  });
});
