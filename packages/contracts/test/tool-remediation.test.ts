import { describe, expect, it } from 'vitest';
import { REMEDIATION_DASHBOARD_PATHS, ToolRemediationSchema, ToolResultSchema } from '../src/index.js';

describe('tool result remediation contract', () => {
  it('keeps remediation optional, so results without it parse unchanged', () => {
    const legacy = { ok: false, message: 'm', error: { code: 'CONFLICT', message: 'm', retryable: false }, truncated: false };
    expect(ToolResultSchema.parse(legacy)).toEqual(legacy);
  });

  it('accepts every allowlisted Dashboard path and nothing else', () => {
    for (const dashboardUrl of REMEDIATION_DASHBOARD_PATHS) {
      expect(ToolRemediationSchema.safeParse({ kind: 'owner_approval', summary: 's', dashboardUrl }).success).toBe(true);
      expect(dashboardUrl).toMatch(/^\/dashboard\/[a-z/-]+$/u);
    }
    for (const dashboardUrl of ['/dashboard/approvals?owner=abc', 'https://host/dashboard/models', '/dashboard/models#token=x', '/dashboard/workspaces/ws_1']) {
      expect(ToolRemediationSchema.safeParse({ kind: 'owner_approval', summary: 's', dashboardUrl }).success, dashboardUrl).toBe(false);
    }
  });

  it('bounds suggested calls to a tool name and scalar arguments', () => {
    expect(ToolRemediationSchema.safeParse({ kind: 'refresh_and_retry', summary: 's', suggestedCall: { tool: 'git_status', arguments: { workspaceId: 'ws_x' } } }).success).toBe(true);
    expect(ToolRemediationSchema.safeParse({ kind: 'refresh_and_retry', summary: 's', suggestedCall: { tool: 'Bad Tool' } }).success).toBe(false);
    expect(ToolRemediationSchema.safeParse({ kind: 'refresh_and_retry', summary: 's', suggestedCall: { tool: 'files_write', arguments: { content: { nested: true } } } }).success).toBe(false);
    expect(ToolRemediationSchema.safeParse({ kind: 'wait_for_operation', summary: 's', waitOperationId: 'not-an-op' }).success).toBe(false);
    expect(ToolRemediationSchema.safeParse({ kind: 'unknown', summary: 's' }).success).toBe(false);
  });
});
