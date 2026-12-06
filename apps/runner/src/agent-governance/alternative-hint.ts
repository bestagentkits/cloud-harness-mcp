import type { AgentActionClass, AlternativeHint, CodingActionStep } from '@cloud-harness/contracts';

/**
 * What an agent can do instead after the broker refuses one of its tool calls. The hint is computed
 * after the gate decided, from the decision alone: it never changes the decision and never echoes the
 * tool input. A DENY never gets a workaround; it is `not_available`, because hinting at a way around a
 * deny would turn the hint into a bypass channel.
 */

export type AlternativeHintInput = {
  /** The broker's refusal code: COMMAND_UNSUPPORTED, ACTION_DENIED, ACTION_REQUIRES_APPROVAL, CODING_DISABLED, ... */
  refusalCode: string;
  /** The gate's reason code when the gate decided; null for refusals the broker made before the gate. */
  reasonCode: string | null;
  step: CodingActionStep | null;
  actionClass: AgentActionClass | null;
  /** The approval an agent tool call now waits on, when one was requested. */
  approvalId?: string | undefined;
};

const SUMMARIES = {
  use_argv: 'Run the command as plain space-separated tokens without shell syntax (no pipes, redirects, globs or substitutions).',
  use_recipe: 'Use an approved task recipe for this command, or ask the owner to approve one on the Dashboard.',
  use_package_plan: 'Change dependencies through a package plan (packages_plan) that the owner approves, not by editing the manifest directly.',
  request_privilege: 'This command needs a privilege grant the owner approves on the Dashboard.',
  wait_for_approval: 'The owner must approve this action on the Dashboard. Stop here: you are continued after an approve, or retry once the owner decided.',
  not_available: 'No allowed alternative exists for this action under the current policy.'
} as const satisfies Record<AlternativeHint['code'], string>;

const RECIPE_REASONS = new Set(['RECIPE_APPROVAL_REQUIRED', 'RECIPE_PIN_STALE']);

export function hintFor(input: AlternativeHintInput): AlternativeHint {
  if (input.refusalCode === 'COMMAND_UNSUPPORTED') return hint('use_argv', 'exec_run');
  if (input.reasonCode === 'PLATFORM_COMMAND_UNANALYZABLE') return hint('use_argv', 'exec_run');
  if (input.refusalCode === 'ACTION_REQUIRES_APPROVAL') {
    if (input.reasonCode !== null && RECIPE_REASONS.has(input.reasonCode)) return hint('use_recipe');
    if (input.actionClass === 'package_install' && input.step !== 'install') return hint('use_package_plan', 'packages_plan');
    if (input.approvalId !== undefined) {
      return { code: 'wait_for_approval', summary: SUMMARIES.wait_for_approval, approvalId: input.approvalId, dashboardUrl: '/dashboard/approvals' };
    }
    return hint('not_available');
  }
  return hint('not_available');
}

function hint(code: Exclude<AlternativeHint['code'], 'wait_for_approval'>, suggestedTool?: string): AlternativeHint {
  return { code, summary: SUMMARIES[code], ...(suggestedTool ? { suggestedTool } : {}) };
}
