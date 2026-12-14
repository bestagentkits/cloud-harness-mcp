import { describe, expect, it } from 'vitest';
import {
  APP_TOOL_SPECS,
  AUTOMATION_TOOL_SPECS,
  MCP_APP_MIME_TYPE,
  RunnerOperationSchema,
  TOOL_SPECS,
  WORKSPACE_EXPLORER_ALLOWED_TOOLS,
  WORKSPACE_EXPLORER_RESOURCE_URI,
  WorkspaceShowUiInputSchema
} from '../src/index.js';

describe('MCP Apps contract', () => {
  it('lets the explorer view call only read-only, non-destructive workspace tools', () => {
    const specs = new Map(TOOL_SPECS.map((spec) => [spec.name as string, spec]));
    for (const name of WORKSPACE_EXPLORER_ALLOWED_TOOLS) {
      const spec = specs.get(name);
      expect(spec, name).toBeDefined();
      expect(spec?.readOnly, name).toBe(true);
      expect(spec?.destructive, name).toBe(false);
    }
    expect(new Set(WORKSPACE_EXPLORER_ALLOWED_TOOLS).size).toBe(WORKSPACE_EXPLORER_ALLOWED_TOOLS.length);
  });

  it('never allows execution, mutation, Git transfer, lifecycle, or automation tools from the view', () => {
    const allowed = new Set<string>(WORKSPACE_EXPLORER_ALLOWED_TOOLS);
    for (const name of ['exec_run', 'bash', 'shell_io', 'tasks_run', 'tasks_cancel', 'git_push', 'git_commit', 'files_write', 'files_delete', 'files_move', 'workspace_open', 'workspace_close', 'workspace_set_active', 'agent_spawn']) {
      expect(allowed.has(name), name).toBe(false);
    }
    for (const spec of AUTOMATION_TOOL_SPECS) expect(allowed.has(spec.name), spec.name).toBe(false);
    for (const spec of APP_TOOL_SPECS) expect(allowed.has(spec.name), spec.name).toBe(false);
  });

  it('versions the view resource under the reserved ui:// scheme with the MCP Apps content type', () => {
    expect(WORKSPACE_EXPLORER_RESOURCE_URI).toBe('ui://cloud-harness/workspace-explorer-v1.html');
    expect(MCP_APP_MIME_TYPE).toBe('text/html;profile=mcp-app');
    expect(APP_TOOL_SPECS.map((spec) => [spec.name, spec.resourceUri])).toEqual([['workspace_show_ui', WORKSPACE_EXPLORER_RESOURCE_URI]]);
  });

  it('keeps the render tool read-only and outside the runner operation set', () => {
    for (const spec of APP_TOOL_SPECS) {
      expect(spec).toMatchObject({ readOnly: true, destructive: false, idempotent: true, openWorld: false });
      expect(RunnerOperationSchema.safeParse(spec.name).success, spec.name).toBe(false);
    }
  });

  it('accepts an optional workspace, an optional repository selector, and a known view only', () => {
    expect(WorkspaceShowUiInputSchema.parse({})).toEqual({ view: 'files' });
    expect(WorkspaceShowUiInputSchema.parse({ workspaceId: `ws_${'a'.repeat(24)}`, view: 'git' })).toEqual({ workspaceId: `ws_${'a'.repeat(24)}`, view: 'git' });
    expect(WorkspaceShowUiInputSchema.safeParse({ view: 'terminal' }).success).toBe(false);
    expect(WorkspaceShowUiInputSchema.safeParse({ workspaceId: 'not-a-workspace' }).success).toBe(false);
    expect(WorkspaceShowUiInputSchema.safeParse({ command: 'id' }).success).toBe(false);
    expect(WorkspaceShowUiInputSchema.parse({ repositoryId: 'web' })).toEqual({ repositoryId: 'web', view: 'files' });
    expect(WorkspaceShowUiInputSchema.parse({ repositoryId: `repo_${'a'.repeat(24)}` }).repositoryId).toBe(`repo_${'a'.repeat(24)}`);
    expect(WorkspaceShowUiInputSchema.safeParse({ repositoryId: 'Bad_Alias' }).success).toBe(false);
  });
});
