import { z } from 'zod';

/**
 * Environment variables a caller may set on one `exec_run`. The list is closed: a key runs only when
 * it is on the platform allowlist below, and an agent execution policy can narrow that list but never
 * add to it. Keys that change how a program or its loader starts, or that name a credential, are
 * refused outright, whatever any list says.
 */

export const EXEC_ENV_LIMITS = Object.freeze({ maxEntries: 16, maxKeyLength: 64, maxValueLength: 1_024, maxPolicyEntries: 32 });

/** Upper-case shell identifiers only, so a key can never be mistaken for anything else by a shell or loader. */
export const EXEC_ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
/** A policy entry: an exact key, or a key prefix that ends in `_*` (`VITEST_*`). */
const ENV_ENTRY_PATTERN = /^[A-Z][A-Z0-9_]{0,62}(?:_\*)?$/u;

/**
 * The platform allowlist. `VITEST_*` admits Vitest's own settings (`VITEST_MAX_THREADS`); a key it
 * matches is still refused when it looks like a secret or is on the forbidden list.
 */
export const DEFAULT_EXEC_ENV_KEYS: readonly string[] = Object.freeze(['NODE_ENV', 'CI', 'FORCE_COLOR', 'GOFLAGS', 'PYTEST_ADDOPTS', 'VITEST_*']);

/** Keys that alter program loading, interpreter start-up, the shell or Git, whatever their value. */
const FORBIDDEN_EXACT = new Set([
  'PATH', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS',
  'IFS', 'PS4', 'HOME', 'SHELL', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB'
]);
const FORBIDDEN_PREFIXES = ['LD_', 'DYLD_', 'GIT_', 'BASH_FUNC_'];
/** Names that look like a credential. Matched on word boundaries so `CI` or `FORCE_COLOR` never trip it. */
const SECRET_LOOKING = /(?:^|_)(?:TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|PWD|KEY|KEYS|APIKEY|CREDENTIAL|CREDENTIALS|CRED|CREDS|AUTH|PRIVATE|SESSION|COOKIE|SIGNATURE|CERT|BEARER)(?:_|$)/u;

/** True when a key looks like it names a credential; such a key's value is never logged or stored. */
export function secretLookingEnvKey(key: string): boolean {
  return SECRET_LOOKING.test(key.toUpperCase());
}

/**
 * Why a key can never be set, or null when nothing forbids it. The reason names the rule, never a
 * value, so it is safe to return to the caller and to record.
 */
export function forbiddenExecEnvKey(key: string): string | null {
  if (!EXEC_ENV_KEY_PATTERN.test(key)) return 'environment keys must be upper-case letters, digits and underscores, starting with a letter';
  if (FORBIDDEN_EXACT.has(key)) return `${key} changes how programs start and can never be set`;
  const prefix = FORBIDDEN_PREFIXES.find((candidate) => key.startsWith(candidate));
  if (prefix) return `${prefix}* variables change how programs or Git start and can never be set`;
  if (secretLookingEnvKey(key)) return 'environment keys that look like credentials can never be set';
  return null;
}

/**
 * `go` flags that make a build, vet or list run a program or read files the command does not name. A
 * `GOFLAGS` value holding one would let an admitted `go build` run agent-chosen code, so it is refused
 * in every spelling: `-flag`, `--flag`, with `=value` or followed by a separate value.
 */
const GOFLAGS_FORBIDDEN = /(?:^|[\s'"])--?(?:toolexec|vettool|exec|overlay|modfile)(?=$|[=\s'"])/u;

/**
 * Why a value can never be set for this key, or null when nothing forbids it. The reason names the rule,
 * never the value.
 */
export function forbiddenExecEnvValue(key: string, value: string): string | null {
  if (key === 'GOFLAGS' && GOFLAGS_FORBIDDEN.test(value)) {
    return 'GOFLAGS may not set -toolexec, -vettool, -exec, -overlay or -modfile';
  }
  return null;
}

/** Does one allowlist entry admit this key? */
export function execEnvEntryAdmits(entry: string, key: string): boolean {
  return entry.endsWith('_*') ? key.startsWith(entry.slice(0, -1)) && key.length > entry.length - 1 : entry === key;
}

/** Does `outer` admit everything `inner` admits? Lets a policy narrow the platform list but never widen it. */
export function execEnvEntryCovers(outer: string, inner: string): boolean {
  if (!inner.endsWith('_*')) return execEnvEntryAdmits(outer, inner);
  return outer.endsWith('_*') && inner.startsWith(outer.slice(0, -1));
}

/** Is the key admitted by the list and not forbidden by the platform? */
export function execEnvKeyAllowed(key: string, entries: readonly string[]): boolean {
  return forbiddenExecEnvKey(key) === null && entries.some((entry) => execEnvEntryAdmits(entry, key));
}

/** One policy `envKeys` entry: covered by the platform allowlist and not itself forbidden. */
export const PolicyEnvKeySchema = z.string().min(1).max(EXEC_ENV_LIMITS.maxKeyLength).superRefine((value, context) => {
  if (!ENV_ENTRY_PATTERN.test(value)) {
    context.addIssue({ code: 'custom', message: 'environment key must be an upper-case key or a KEY_* prefix' });
    return;
  }
  const concrete = value.endsWith('_*') ? value.slice(0, -2) : value;
  if (!value.endsWith('_*') && forbiddenExecEnvKey(concrete) !== null) {
    context.addIssue({ code: 'custom', message: `${value} can never be set` });
    return;
  }
  if (!DEFAULT_EXEC_ENV_KEYS.some((entry) => execEnvEntryCovers(entry, value))) {
    context.addIssue({ code: 'custom', message: `${value} is not on the platform environment allowlist (${DEFAULT_EXEC_ENV_KEYS.join(', ')})` });
  }
});

const envValue = z.string().max(EXEC_ENV_LIMITS.maxValueLength)
  .refine((value) => !value.includes('\0'), 'environment values must not contain NUL bytes');

/**
 * The `env` of one `exec_run`: at most `maxEntries` keys from the platform allowlist with bounded
 * values. Errors name the key and the rule, never the value.
 */
export const ExecEnvSchema = z.record(z.string().max(EXEC_ENV_LIMITS.maxKeyLength), envValue).superRefine((env, context) => {
  const keys = Object.keys(env);
  if (keys.length > EXEC_ENV_LIMITS.maxEntries) {
    context.addIssue({ code: 'custom', message: `at most ${EXEC_ENV_LIMITS.maxEntries} environment variables may be set` });
  }
  for (const key of keys) {
    const forbidden = forbiddenExecEnvKey(key);
    const forbiddenValue = forbidden ? null : forbiddenExecEnvValue(key, env[key] as string);
    if (forbidden) context.addIssue({ code: 'custom', path: [key], message: forbidden });
    else if (forbiddenValue) context.addIssue({ code: 'custom', path: [key], message: forbiddenValue });
    else if (!DEFAULT_EXEC_ENV_KEYS.some((entry) => execEnvEntryAdmits(entry, key))) {
      context.addIssue({ code: 'custom', path: [key], message: `${key} is not on the environment allowlist (${DEFAULT_EXEC_ENV_KEYS.join(', ')})` });
    }
  }
});
export type ExecEnv = z.infer<typeof ExecEnvSchema>;
