import { describe, expect, it } from 'vitest';
import {
  ProjectExecutionPolicySchema, DEFAULT_EXEC_ENV_KEYS, EXEC_ENV_LIMITS, ExecEnvSchema, PolicyEnvKeySchema, TOOL_SCHEMA_BY_NAME,
  execEnvEntryAdmits, execEnvEntryCovers, execEnvKeyAllowed, forbiddenExecEnvKey, forbiddenExecEnvValue, GOFLAGS_REFUSAL, secretLookingEnvKey
} from '../src/index.js';

const schema = TOOL_SCHEMA_BY_NAME.exec_run;
const workspaceId = `ws_${'a'.repeat(24)}`;
const SECRET_VALUE = 'value-that-must-not-be-echoed-7f3a';

function issueText(result: { success: boolean; error?: { issues: Array<{ message: string; path: PropertyKey[] }> } }): string {
  return JSON.stringify(result.error?.issues ?? []);
}

describe('exec environment allowlist', () => {
  it('admits the platform defaults with bounded values', () => {
    const env = { NODE_ENV: 'test', CI: '1', FORCE_COLOR: '0', GOFLAGS: '-count=1', PYTEST_ADDOPTS: '-q', VITEST_MAX_THREADS: '2' };
    expect(ExecEnvSchema.parse(env)).toEqual(env);
    expect(schema.parse({ workspaceId, argv: ['npm', 'test'], env })).toMatchObject({ env });
  });

  // Each class the platform always refuses gets its own case, so a change to one rule fails by name.
  it.each([
    ['LD_PRELOAD', 'LD_* variables'],
    ['LD_LIBRARY_PATH', 'LD_* variables'],
    ['DYLD_INSERT_LIBRARIES', 'DYLD_* variables'],
    ['NODE_OPTIONS', 'NODE_OPTIONS changes how programs start'],
    ['PYTHONPATH', 'PYTHONPATH changes how programs start'],
    ['PATH', 'PATH changes how programs start'],
    ['BASH_ENV', 'BASH_ENV changes how programs start'],
    ['GIT_DIR', 'GIT_* variables'],
    ['GIT_SSH_COMMAND', 'GIT_* variables'],
    ['BASH_FUNC_X%%', 'upper-case letters'],
    ['API_TOKEN', 'look like credentials'],
    ['AWS_SECRET_ACCESS_KEY', 'look like credentials'],
    ['NPM_AUTH', 'look like credentials']
  ])('always refuses %s', (key, reason) => {
    expect(forbiddenExecEnvKey(key)).toContain(reason);
    const result = ExecEnvSchema.safeParse({ [key]: SECRET_VALUE });
    expect(result.success).toBe(false);
    expect(issueText(result)).not.toContain(SECRET_VALUE);
  });

  it.each([
    '-toolexec=/tmp/x', '--toolexec=/tmp/x', '-toolexec /tmp/x', '--toolexec /tmp/x', '-count=1 -toolexec=x',
    '-vettool=x', '--vettool x', '-exec=x', '--exec x', '-overlay=o.json', '--overlay o.json', '-modfile=alt.mod',
    '--modfile alt.mod', "'-toolexec=x'", '"-exec" x', '-mod=mod\t-exec=x',
    // Flags that hand options to the linker, compiler or assembler can name a program to run.
    "'-ldflags=-linkmode=external -extld=/tmp/x.sh'", '-ldflags=-linkmode=external', '-ldflags=-tmpdir=/tmp/x',
    '--ldflags=-s', '-gcflags=all=-N', '-asmflags=-trimpath', '-gccgoflags=-B/tmp/x', '-pkgdir=/tmp/p',
    '-coverprofile=c.out', '-o=/tmp/out', '-compiler=gccgo', '-mod=readonly -ldflags=-s',
    // Quoting, an unknown flag, a bare value and a value outside the allowed set are refused too.
    '"-count=1"', '-tags="x y"', '-execution=1', 'x', '-tags', '-mod=other', '-count=one', '-run=Test|Other', '-msan'
  ])('refuses GOFLAGS outside the build-tuning allowlist: %s', (value) => {
    expect(forbiddenExecEnvValue('GOFLAGS', value)).toBe(GOFLAGS_REFUSAL);
    const result = ExecEnvSchema.safeParse({ GOFLAGS: value });
    expect(result.success).toBe(false);
    expect(issueText(result)).toContain('GOFLAGS may hold only build-tuning flags');
  });

  it('admits build-tuning GOFLAGS and leaves other keys alone', () => {
    for (const value of [
      '', '-count=1', '-count=1 -mod=mod', '-race -v', '-tags=exec,integration', '-run=TestExec/sub', '-trimpath', '-modcacherw',
      '--mod=vendor', '-buildvcs=false', '-p=4', '-timeout=30s', '-short -failfast', '-covermode=atomic -cover', '-cpu=1,2,4'
    ]) {
      expect(forbiddenExecEnvValue('GOFLAGS', value), value).toBeNull();
      expect(ExecEnvSchema.safeParse({ GOFLAGS: value }).success).toBe(true);
    }
    expect(forbiddenExecEnvValue('PYTEST_ADDOPTS', '-exec=x')).toBeNull();
  });

  it('refuses a secret-looking key even when an allowlist prefix matches it', () => {
    expect(execEnvEntryAdmits('VITEST_*', 'VITEST_SECRET_KEY')).toBe(true);
    expect(execEnvKeyAllowed('VITEST_SECRET_KEY', DEFAULT_EXEC_ENV_KEYS)).toBe(false);
    expect(execEnvKeyAllowed('VITEST_API_TOKEN', DEFAULT_EXEC_ENV_KEYS)).toBe(false);
    expect(execEnvKeyAllowed('VITEST_MAX_THREADS', DEFAULT_EXEC_ENV_KEYS)).toBe(true);
    const result = ExecEnvSchema.safeParse({ VITEST_SECRET_KEY: SECRET_VALUE });
    expect(result.success).toBe(false);
    expect(issueText(result)).not.toContain(SECRET_VALUE);
  });

  it('matches secret words on word boundaries only', () => {
    for (const key of ['CI', 'FORCE_COLOR', 'NODE_ENV', 'GOFLAGS', 'PYTEST_ADDOPTS', 'VITEST_POOL', 'MONKEY', 'PASSAGE']) {
      expect(secretLookingEnvKey(key)).toBe(false);
    }
    for (const key of ['TOKEN', 'GH_TOKEN', 'MY_KEY', 'DB_PASSWORD', 'SESSION_ID', 'X_COOKIE']) expect(secretLookingEnvKey(key)).toBe(true);
  });

  it('refuses keys outside the allowlist, lower-case keys and the VITEST_ prefix alone', () => {
    for (const key of ['HTTP_PROXY', 'TERM', 'node_env', 'VITEST_', 'VITEST']) {
      expect(ExecEnvSchema.safeParse({ [key]: '1' }).success).toBe(false);
    }
  });

  it('caps the entry count, key length and value length, and refuses NUL bytes', () => {
    const tooMany = Object.fromEntries(Array.from({ length: EXEC_ENV_LIMITS.maxEntries + 1 }, (_, index) => [`VITEST_X${index}`, '1']));
    expect(issueText(ExecEnvSchema.safeParse(tooMany))).toContain(`at most ${EXEC_ENV_LIMITS.maxEntries}`);
    expect(ExecEnvSchema.safeParse({ CI: 'x'.repeat(EXEC_ENV_LIMITS.maxValueLength) }).success).toBe(true);
    expect(ExecEnvSchema.safeParse({ CI: 'x'.repeat(EXEC_ENV_LIMITS.maxValueLength + 1) }).success).toBe(false);
    expect(ExecEnvSchema.safeParse({ [`VITEST_${'X'.repeat(EXEC_ENV_LIMITS.maxKeyLength)}`]: '1' }).success).toBe(false);
    const nul = ExecEnvSchema.safeParse({ CI: `a\u0000${SECRET_VALUE}` });
    expect(issueText(nul)).toContain('NUL');
    expect(issueText(nul)).not.toContain(SECRET_VALUE);
  });

  it('refuses env on a privileged command', () => {
    expect(() => schema.parse({ workspaceId, command: 'make', privileged: true, env: { CI: '1' } })).toThrow(/env/);
  });
});

describe('policy envKeys', () => {
  it('accepts entries the platform list covers and only narrows it', () => {
    for (const entry of ['CI', 'VITEST_*', 'VITEST_MAX_THREADS', 'VITEST_POOL_*']) expect(PolicyEnvKeySchema.safeParse(entry).success).toBe(true);
    for (const entry of ['HTTP_PROXY', 'NODE_*', '*', 'VITEST*', 'ci']) expect(PolicyEnvKeySchema.safeParse(entry).success).toBe(false);
  });

  it('never lets a policy name a forbidden key', () => {
    for (const entry of ['LD_PRELOAD', 'NODE_OPTIONS', 'PYTHONPATH', 'PATH', 'BASH_ENV', 'GIT_DIR', 'API_TOKEN']) {
      expect(PolicyEnvKeySchema.safeParse(entry).success).toBe(false);
    }
  });

  it('covers prefixes correctly', () => {
    expect(execEnvEntryCovers('VITEST_*', 'VITEST_POOL_*')).toBe(true);
    expect(execEnvEntryCovers('VITEST_POOL_*', 'VITEST_*')).toBe(false);
    expect(execEnvEntryCovers('CI', 'CI')).toBe(true);
    expect(execEnvEntryCovers('CI', 'VITEST_*')).toBe(false);
  });

  it('parses envKeys in a policy document scope and bounds the list', () => {
    expect(ProjectExecutionPolicySchema.safeParse({ version: 1, scope: { envKeys: ['CI', 'VITEST_*'] } }).success).toBe(true);
    expect(ProjectExecutionPolicySchema.safeParse({ version: 1, scope: { envKeys: ['LD_PRELOAD'] } }).success).toBe(false);
    const many = Array.from({ length: EXEC_ENV_LIMITS.maxPolicyEntries + 1 }, (_, index) => `VITEST_K${index}`);
    expect(ProjectExecutionPolicySchema.safeParse({ version: 1, scope: { envKeys: many } }).success).toBe(false);
  });
});
