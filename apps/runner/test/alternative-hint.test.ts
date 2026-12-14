import { describe, expect, it } from 'vitest';
import { AlternativeHintSchema, GATE_REASON_CODES } from '@cloud-harness/contracts';
import { hintFor } from '../src/agent-governance/alternative-hint.js';

const APPROVAL = `apv_${'a'.repeat(32)}`;

describe('alternative hints on refused agent actions', () => {
  it('never suggests a workaround for a deny', () => {
    for (const reasonCode of GATE_REASON_CODES) {
      const hint = hintFor({ refusalCode: 'ACTION_DENIED', reasonCode, step: 'exec_run', actionClass: 'package_install', approvalId: APPROVAL });
      expect(hint.code === 'not_available' || (reasonCode === 'PLATFORM_COMMAND_UNANALYZABLE' && hint.code === 'use_argv')).toBe(true);
      expect(hint.approvalId).toBeUndefined();
    }
    expect(hintFor({ refusalCode: 'CODING_DISABLED', reasonCode: null, step: null, actionClass: null }).code).toBe('not_available');
  });

  it('maps refusal and reason codes to their static hint', () => {
    expect(hintFor({ refusalCode: 'COMMAND_UNSUPPORTED', reasonCode: null, step: 'exec_run', actionClass: 'test' }))
      .toMatchObject({ code: 'use_argv', suggestedTool: 'exec_run' });
    expect(hintFor({ refusalCode: 'ACTION_REQUIRES_APPROVAL', reasonCode: 'PLATFORM_COMMAND_UNANALYZABLE', step: 'exec_run', actionClass: 'test' }).code)
      .toBe('use_argv');
    expect(hintFor({ refusalCode: 'ACTION_REQUIRES_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED', step: 'exec_run', actionClass: 'test' }).code)
      .toBe('use_recipe');
    expect(hintFor({ refusalCode: 'ACTION_REQUIRES_APPROVAL', reasonCode: 'RULE_REQUIRE_APPROVAL', step: 'files_write', actionClass: 'package_install' }))
      .toMatchObject({ code: 'use_package_plan', suggestedTool: 'packages_plan' });
  });

  it('names the approval to wait on only when one was requested', () => {
    expect(hintFor({ refusalCode: 'ACTION_REQUIRES_APPROVAL', reasonCode: 'RULE_REQUIRE_APPROVAL', step: 'files_write', actionClass: 'edit' }).code)
      .toBe('not_available');
    expect(hintFor({ refusalCode: 'ACTION_REQUIRES_APPROVAL', reasonCode: 'MANDATORY_APPROVAL', step: 'files_write', actionClass: 'edit', approvalId: APPROVAL }))
      .toEqual({ code: 'wait_for_approval', summary: expect.any(String), approvalId: APPROVAL, dashboardUrl: '/dashboard/approvals' });
  });

  it('always produces a contract-valid hint from fixed text', () => {
    const summaries = new Set<string>();
    for (const refusalCode of ['ACTION_DENIED', 'ACTION_REQUIRES_APPROVAL', 'COMMAND_UNSUPPORTED', 'CODING_DISABLED', 'REPOSITORY_AMBIGUOUS']) {
      for (const reasonCode of [null, ...GATE_REASON_CODES]) {
        const hint = hintFor({ refusalCode, reasonCode, step: 'files_write', actionClass: 'edit', approvalId: APPROVAL });
        expect(AlternativeHintSchema.safeParse(hint).success).toBe(true);
        summaries.add(hint.summary);
      }
    }
    expect(summaries.size).toBeLessThanOrEqual(6);
  });
});
