import { AGENT_POLICY_LIMITS, EXEC_ARGV_LIMITS, ExecArgvSchema, type AgentActionDescriptorInput } from '@cloud-harness/contracts';

/** Token shape the policy command scope uses; anything else is shell syntax the gate cannot analyze. */
const PLAIN_COMMAND = /^[A-Za-z0-9._:@/=+-]+(?: [A-Za-z0-9._:@/=+-]+)*$/u;

/** Splits a plain command into argv; null when it contains anything but plain tokens. */
export function plainArgv(command: string): string[] | null {
  const trimmed = command.trim();
  if (!PLAIN_COMMAND.test(trimmed)) return null;
  const argv = trimmed.split(' ');
  return argv.length <= AGENT_POLICY_LIMITS.maxCommandTokens && argv.every((token) => token.length <= EXEC_ARGV_LIMITS.maxTokenLength) ? argv : null;
}

/** How the executor runs an admitted command: a plain shell string, or the analyzed argv with no shell. */
export type BrokeredExecForm = { kind: 'command'; command: string } | { kind: 'argv'; argv: string[] };

export type BrokeredExecPlan =
  | { ok: true; descriptor: AgentActionDescriptorInput; form: BrokeredExecForm; cwd: string }
  | { ok: false; code: 'COMMAND_UNSUPPORTED' | 'INVALID_INPUT'; message: string; descriptor: AgentActionDescriptorInput };

/**
 * Turns an agent's `exec_run` input into the policy descriptor the gate analyzes and the form the
 * executor runs. A structured argv becomes the descriptor command element for element, and the
 * executor later receives that same array, so what runs is exactly what was analyzed. A shell string
 * is admitted only when it is plain tokens; anything else stays unanalyzable and is refused here.
 */
export function planBrokeredExec(repository: string, toolInput: Record<string, unknown>): BrokeredExecPlan {
  const cwd = typeof toolInput.cwd === 'string' ? toolInput.cwd : '.';
  const bare: AgentActionDescriptorInput = { version: 1, actionClass: 'test', repository };
  const scoped: AgentActionDescriptorInput = { ...bare, ...(cwd !== '.' ? { paths: [cwd] } : {}) };
  const hasArgv = toolInput.argv !== undefined;
  const hasCommand = toolInput.command !== undefined;
  if (hasArgv === hasCommand) {
    return { ok: false, code: 'INVALID_INPUT', message: 'provide exactly one of command or argv', descriptor: bare };
  }
  if (hasArgv) {
    const parsed = ExecArgvSchema.safeParse(toolInput.argv);
    if (!parsed.success) {
      return { ok: false, code: 'INVALID_INPUT', message: parsed.error.issues[0]?.message ?? 'argv is invalid', descriptor: bare };
    }
    const argv = [...parsed.data];
    return { ok: true, descriptor: { ...scoped, command: argv }, form: { kind: 'argv', argv }, cwd };
  }
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const argv = plainArgv(command);
  if (!argv) {
    return { ok: false, code: 'COMMAND_UNSUPPORTED', message: 'commands must be plain space-separated tokens without shell syntax; pass argv for arguments that need spaces or quotes', descriptor: bare };
  }
  return { ok: true, descriptor: { ...scoped, command: argv }, form: { kind: 'command', command }, cwd };
}

/**
 * The executor input for an admitted command, rebuilt from an allowlist rather than passed through, so
 * an agent cannot smuggle a field the broker did not analyze. The broker owns these fields: an agent
 * command never runs privileged, detached or with an approval grant.
 */
export function brokeredExecInput(toolInput: Record<string, unknown>, form: BrokeredExecForm, cwd: string, admittedArgv: readonly string[]): Record<string, unknown> {
  const passthrough: Record<string, unknown> = {};
  for (const key of ['workspaceId', 'repositoryId', 'timeoutMs', 'maxOutputBytes'] as const) {
    if (toolInput[key] !== undefined) passthrough[key] = toolInput[key];
  }
  return {
    ...passthrough,
    cwd,
    ...(form.kind === 'argv' ? { argv: [...admittedArgv] } : { command: form.command }),
    privileged: false,
    async: false
  };
}
