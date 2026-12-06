import { describe, expect, it } from 'vitest';
import {
  AgentActionDescriptorSchema,
  DEFAULT_EXEC_ENV_KEYS,
  GateDecisionSchema,
  GlobalExecutionPolicySchema,
  ProjectExecutionPolicySchema,
  type GlobalExecutionPolicy,
  type ProjectExecutionPolicy
} from '@cloud-harness/contracts';
import { planBrokeredExec, brokeredExecInput } from '../src/agent-governance/brokered-exec.js';
import { evaluateGate, type PolicySnapshot } from '../src/agent-governance/gate-evaluator.js';
import { actionFingerprint, policyWeakenings, resolveEffectivePolicy } from '../src/agent-governance/policy-merge.js';
import { CODING_GLOBAL_POLICY } from './support/coding-policy.js';

const PROJECT = `prj_${'p'.repeat(32)}`;
const GLOBAL_REVISION = `apr_${'1'.repeat(32)}`;
const PROJECT_REVISION = `apr_${'2'.repeat(32)}`;

const global = (envKeys?: string[]): GlobalExecutionPolicy => {
  const document = structuredClone(CODING_GLOBAL_POLICY);
  if (envKeys) document.scope.envKeys = envKeys;
  return GlobalExecutionPolicySchema.parse(document);
};
const project = (envKeys?: string[]): ProjectExecutionPolicy => ProjectExecutionPolicySchema.parse({ version: 1, ...(envKeys ? { scope: { envKeys } } : {}) });

function snapshot(globalDocument: GlobalExecutionPolicy, projectDocument: ProjectExecutionPolicy | null = null): PolicySnapshot {
  return {
    global: { revisionId: GLOBAL_REVISION, document: globalDocument, source: 'stored' },
    project: projectDocument
      ? { projectId: PROJECT, state: 'active', revisionId: PROJECT_REVISION, document: projectDocument, source: 'stored' }
      : null
  };
}

const command = CODING_GLOBAL_POLICY.scope.commands[0]?.split(' ') ?? [];
const descriptor = (envKeys: string[]) => AgentActionDescriptorSchema.parse({
  version: 1, actionClass: 'test', repository: 'acme/widgets', command, ...(envKeys.length ? { envKeys } : {})
});

function evaluate(envKeys: string[], globalDocument = global(), projectDocument: ProjectExecutionPolicy | null = null) {
  const decision = evaluateGate({ descriptor: descriptor(envKeys), snapshot: snapshot(globalDocument, projectDocument), advisorAvailable: false });
  expect(GateDecisionSchema.parse(decision)).toEqual(decision);
  return decision;
}

describe('environment keys at the gate', () => {
  it('allows platform-listed keys when no policy sets envKeys', () => {
    expect(evaluate(['CI', 'NODE_ENV', 'VITEST_MAX_THREADS']).decision).toBe('ALLOW');
  });

  it.each(['LD_PRELOAD', 'NODE_OPTIONS', 'PYTHONPATH', 'PATH', 'BASH_ENV', 'GIT_DIR', 'API_TOKEN', 'VITEST_SECRET_KEY'])(
    'denies %s as a platform invariant before any policy is read',
    (key) => {
      const decision = evaluate(['CI', key]);
      expect(decision).toMatchObject({ decision: 'DENY', reasons: [expect.objectContaining({ code: 'PLATFORM_ENV_FORBIDDEN', source: 'platform' })] });
    }
  );

  it('denies a key outside the platform list and a key the global policy narrowed away', () => {
    expect(evaluate(['HTTP_PROXY']).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
    expect(evaluate(['NODE_ENV'], global(['CI'])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
    expect(evaluate(['CI'], global(['CI'])).decision).toBe('ALLOW');
    expect(evaluate(['CI'], global([])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
  });

  it('lets a project narrow the list but never widen it', () => {
    expect(evaluate(['NODE_ENV'], global(), project(['CI'])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
    expect(evaluate(['VITEST_POOL'], global(['VITEST_*']), project(['VITEST_POOL'])).decision).toBe('ALLOW');
    // The global list dropped NODE_ENV, so the project's NODE_ENV is ignored rather than added back.
    expect(evaluate(['NODE_ENV'], global(['CI']), project(['CI', 'NODE_ENV'])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
  });

  it('binds the key names into the fingerprint so an approval cannot be spent with other keys', () => {
    expect(actionFingerprint(descriptor(['CI']))).not.toBe(actionFingerprint(descriptor(['NODE_ENV'])));
    expect(actionFingerprint(descriptor(['CI']))).not.toBe(actionFingerprint(descriptor([])));
  });
});

describe('inline assignments in a plain command', () => {
  const anyCommand = (envKeys?: string[]) => {
    const document = global(envKeys);
    return GlobalExecutionPolicySchema.parse({ ...document, scope: { ...document.scope, commands: ['*'] } });
  };
  const plan = (toolInput: Record<string, unknown>) => {
    const planned = planBrokeredExec('acme/widgets', toolInput);
    if (!planned.ok) throw new Error(planned.message);
    return planned;
  };
  const gate = (command: string, globalDocument: GlobalExecutionPolicy, projectDocument: ProjectExecutionPolicy | null = null) =>
    evaluateGate({ descriptor: AgentActionDescriptorSchema.parse(plan({ command }).descriptor), snapshot: snapshot(globalDocument, projectDocument), advisorAvailable: false });

  it('records leading assignment names as environment keys', () => {
    expect(plan({ command: 'TZ=UTC CI=1 npm test' }).descriptor.envKeys).toEqual(['CI', 'TZ']);
    expect(plan({ command: 'npm test', env: { NODE_ENV: 'test' } }).descriptor.envKeys).toEqual(['NODE_ENV']);
    expect(plan({ command: 'CI=1 npm test', env: { NODE_ENV: 'test' } }).descriptor.envKeys).toEqual(['CI', 'NODE_ENV']);
    expect(planBrokeredExec('acme/widgets', { command: 'CI=1 npm test', env: { CI: 'true' } })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });

  it('keeps the command analysis safe list when no policy sets envKeys', () => {
    expect(gate('TZ=UTC npm_config_loglevel=warn npm test', anyCommand()).decision).toBe('ALLOW');
  });

  it('applies a policy that narrows envKeys to inline assignments as to env', () => {
    expect(gate('TZ=UTC npm test', anyCommand(['CI'])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
    expect(gate('CI=1 npm test', anyCommand(['CI'])).decision).toBe('ALLOW');
    expect(gate('CI=1 npm test', anyCommand([])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
    expect(gate('TZ=UTC npm test', anyCommand(), project(['CI'])).reasons[0]?.code).toBe('ENV_NOT_ALLOWED');
  });

  it('refuses GOFLAGS outside the build-tuning allowlist, given in env or inline', () => {
    for (const value of ['-toolexec=/bin/sh', '--vettool x', '-exec=./run', '-overlay=o.json', '--modfile=alt.mod', '-ldflags=-linkmode=external', '-gccgoflags=-B/tmp/x']) {
      expect(planBrokeredExec('acme/widgets', { argv: ['go', 'test', './...'], env: { GOFLAGS: value } })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    }
    expect(plan({ argv: ['go', 'test', './...'], env: { GOFLAGS: '-count=1 -mod=mod' } }).env).toEqual({ GOFLAGS: '-count=1 -mod=mod' });
    // An inline GOFLAGS is not on the command analysis safe list at all.
    expect(gate('GOFLAGS=-toolexec=/bin/sh go test ./...', anyCommand()).decision).not.toBe('ALLOW');
    expect(gate('GOFLAGS=-ldflags=-linkmode=external go build ./...', anyCommand()).decision).not.toBe('ALLOW');
  });

  it('never passes an inline key on as an env entry', () => {
    const planned = plan({ command: 'CI=1 npm test', env: { NODE_ENV: 'test' } });
    const input = brokeredExecInput({ workspaceId: 'ws' }, planned.form, planned.cwd, planned.descriptor.command ?? [],
      { keys: planned.descriptor.envKeys ?? [], values: planned.env });
    expect(input.env).toEqual({ NODE_ENV: 'test' });
    expect(input.command).toBe('CI=1 npm test');
  });
});

describe('environment keys in the policy merge', () => {
  it('leaves envKeys absent until a document sets it, which means the platform list', () => {
    expect(resolveEffectivePolicy(global(), null).scope.envKeys).toBeUndefined();
    expect(resolveEffectivePolicy(global(), project(['CI'])).scope.envKeys).toEqual(['CI']);
    expect(resolveEffectivePolicy(global(['CI']), null).scope.envKeys).toEqual(['CI']);
  });

  it('reports a project entry outside the global list as ignored', () => {
    const effective = resolveEffectivePolicy(global(['CI']), project(['CI', 'NODE_ENV']));
    expect(effective.scope.envKeys).toEqual(['CI']);
    expect(effective.ignoredProjectFields).toContain('scope.envKeys: NODE_ENV is outside the global scope');
  });

  it('reports widening envKeys as a weakening and narrowing as none', () => {
    const narrow = resolveEffectivePolicy(global(['CI']), null);
    const unset = resolveEffectivePolicy(global(), null);
    expect(policyWeakenings(narrow, unset)).toEqual(expect.arrayContaining(DEFAULT_EXEC_ENV_KEYS.filter((key) => key !== 'CI').map((key) => `scope.envKeys: adds ${key}`)));
    expect(policyWeakenings(unset, narrow)).toEqual([]);
    expect(policyWeakenings(unset, resolveEffectivePolicy(global([...DEFAULT_EXEC_ENV_KEYS]), null))).toEqual([]);
  });
});
