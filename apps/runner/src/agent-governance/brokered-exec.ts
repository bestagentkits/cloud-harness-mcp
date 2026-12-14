import { z } from 'zod';
import {
  AGENT_POLICY_LIMITS, EXEC_ARGV_LIMITS, EXEC_ENV_LIMITS, ExecArgvSchema, forbiddenExecEnvValue, TaskRecipeNameSchema, type AgentActionDescriptorInput, type TaskRecipeName
} from '@cloud-harness/contracts';
import { leadingAssignmentNames } from './command-analysis.js';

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
  | { ok: true; descriptor: AgentActionDescriptorInput; form: BrokeredExecForm; cwd: string; env: Record<string, string> | undefined }
  | { ok: false; code: 'COMMAND_UNSUPPORTED' | 'INVALID_INPUT'; message: string; descriptor: AgentActionDescriptorInput };

/**
 * The shape an agent's `env` must have before its keys are gated: bounded identifiers and values. Which
 * keys are allowed is the gate's decision (a forbidden key is a recorded platform DENY), and the
 * executor validates the same input against the public schema again.
 */
const BrokeredEnvShape = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u, 'environment keys must be identifiers'),
  z.string().max(EXEC_ENV_LIMITS.maxValueLength, `environment values may hold at most ${EXEC_ENV_LIMITS.maxValueLength} characters`)
    .refine((value) => !value.includes('\0'), 'environment values must not contain NUL bytes')
).refine((env) => Object.keys(env).length <= EXEC_ENV_LIMITS.maxEntries, `at most ${EXEC_ENV_LIMITS.maxEntries} environment variables may be set`)
  .superRefine((env, context) => {
    // A value that makes an admitted program run another one is refused before the gate sees the key.
    for (const [key, value] of Object.entries(env)) {
      const forbidden = forbiddenExecEnvValue(key, value);
      if (forbidden) context.addIssue({ code: 'custom', path: [key], message: forbidden });
    }
  });

/**
 * Turns an agent's `exec_run` input into the policy descriptor the gate analyzes and the form the
 * executor runs. A structured argv becomes the descriptor command element for element, and the
 * executor later receives that same array, so what runs is exactly what was analyzed. A shell string
 * is admitted only when it is plain tokens; anything else stays unanalyzable and is refused here.
 */
export function planBrokeredExec(repository: string, toolInput: Record<string, unknown>): BrokeredExecPlan {
  const cwd = typeof toolInput.cwd === 'string' ? toolInput.cwd : '.';
  const bare: AgentActionDescriptorInput = { version: 1, actionClass: 'test', repository };
  let env: Record<string, string> | undefined;
  if (toolInput.env !== undefined) {
    const parsed = BrokeredEnvShape.safeParse(toolInput.env);
    if (!parsed.success) return { ok: false, code: 'INVALID_INPUT', message: parsed.error.issues[0]?.message ?? 'env is invalid', descriptor: bare };
    env = parsed.data;
  }
  // Only the key names reach the gate and the receipt; values go to the executor alone.
  const envKeys = env === undefined ? [] : Object.keys(env).sort();
  const scoped: AgentActionDescriptorInput = { ...bare, ...(cwd !== '.' ? { paths: [cwd] } : {}), ...(envKeys.length > 0 ? { envKeys } : {}) };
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
    return { ok: true, descriptor: { ...scoped, command: argv }, form: { kind: 'argv', argv }, cwd, env };
  }
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';
  const argv = plainArgv(command);
  if (!argv) {
    return { ok: false, code: 'COMMAND_UNSUPPORTED', message: 'commands must be plain space-separated tokens without shell syntax; pass argv for arguments that need spaces or quotes', descriptor: bare };
  }
  // Inline assignments are gated as environment keys too; the command analysis still limits them to its
  // safe list. A key set both ways would leave the gate unable to tell which rule governs it.
  const inline = leadingAssignmentNames(argv);
  if (inline.some((name) => envKeys.includes(name))) {
    return { ok: false, code: 'INVALID_INPUT', message: 'set a variable either in env or inline in the command, not both', descriptor: bare };
  }
  const allKeys = [...new Set([...envKeys, ...inline])].sort();
  const descriptor: AgentActionDescriptorInput = { ...scoped, ...(allKeys.length > 0 ? { envKeys: allKeys } : {}), command: argv };
  return { ok: true, descriptor, form: { kind: 'command', command }, cwd, env };
}

/**
 * The executor input for an admitted command, rebuilt from an allowlist rather than passed through, so
 * an agent cannot smuggle a field the broker did not analyze. The broker owns these fields: an agent
 * command never runs privileged, detached or with an approval grant.
 */
export function brokeredExecInput(
  toolInput: Record<string, unknown>,
  form: BrokeredExecForm,
  cwd: string,
  admittedArgv: readonly string[],
  admittedEnv: { keys: readonly string[]; values: Record<string, string> | undefined }
): Record<string, unknown> {
  const passthrough: Record<string, unknown> = {};
  for (const key of ['workspaceId', 'repositoryId', 'timeoutMs', 'maxOutputBytes'] as const) {
    if (toolInput[key] !== undefined) passthrough[key] = toolInput[key];
  }
  return {
    ...passthrough,
    cwd,
    ...(form.kind === 'argv' ? { argv: [...admittedArgv] } : { command: form.command }),
    // Only admitted keys the caller gave a value, so nothing the gate did not see reaches the process
    // environment; an inline assignment's key stays in the command it came from.
    ...envEntries(admittedEnv),
    privileged: false,
    async: false
  };
}

function envEntries(admitted: { keys: readonly string[]; values: Record<string, string> | undefined }): { env?: Record<string, string> } {
  const values = admitted.values;
  if (!values) return {};
  const entries = admitted.keys.filter((key) => Object.hasOwn(values, key)).map((key): [string, string] => [key, values[key] as string]);
  return entries.length > 0 ? { env: Object.fromEntries(entries) } : {};
}

/**
 * Validates an agent's `recipe` input: a recipe name, run at the checkout root, with no `command`,
 * `argv` or other `cwd`. Returns the input without `recipe`, ready for the detected argv.
 */
export function recipeExecInput(toolInput: Record<string, unknown>):
  { ok: true; name: TaskRecipeName; toolInput: Record<string, unknown> } | { ok: false; message: string } {
  const name = TaskRecipeNameSchema.safeParse(toolInput.recipe);
  if (!name.success) return { ok: false, message: 'recipe must be one of test, lint, typecheck or build' };
  if (toolInput.command !== undefined || toolInput.argv !== undefined) return { ok: false, message: 'provide exactly one of command, argv or recipe' };
  if (toolInput.cwd !== undefined && toolInput.cwd !== '.') return { ok: false, message: 'a recipe runs at the repository root; omit cwd' };
  const rest: Record<string, unknown> = { ...toolInput, cwd: '.' };
  delete rest.recipe;
  return { ok: true, name: name.data, toolInput: rest };
}
