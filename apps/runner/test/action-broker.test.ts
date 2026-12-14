import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentActionDescriptorInput, GlobalExecutionPolicy, RunnerPrincipalSelector, RunnerResponse } from '@cloud-harness/contracts';
import { CodingActionBroker, editActionClass, plainArgv, type AgentToolRequest, type CodingRecipes } from '../src/agent-governance/action-broker.js';
import { CodingActionCursorError } from '../src/agent-governance/action-store.js';
import { detectTaskRecipes } from '../src/agent-governance/task-recipes.js';
import type { AgentActionTraceSink, TraceActionEvent } from '../src/agent-trace-recorder.js';
import {
  CODING_GLOBAL_POLICY,
  CODING_PROJECT,
  CODING_REPOSITORY,
  createPolicyService,
  insertCodingWorkflow,
  VERIFY_COMMAND
} from './support/coding-policy.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKFLOW = `wfl_${'a'.repeat(32)}`;
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const AGENT = `agent_${'b'.repeat(24)}`;

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

async function setup(options: {
  enabled?: boolean; generation?: number | null; repositories?: number; policy?: boolean | GlobalExecutionPolicy; advisorDecisionId?: string;
  recipes?: (policies: ReturnType<typeof createPolicyService>) => CodingRecipes;
} = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner);
  if (options.policy !== false) policies.saveGlobal(typeof options.policy === 'object' ? options.policy : CODING_GLOBAL_POLICY);
  let enabled = options.enabled ?? true;
  const facts = { generation: options.generation === undefined ? 1 : options.generation, repositories: options.repositories ?? 1 };
  const actions: TraceActionEvent[] = [];
  const traces: AgentActionTraceSink = {
    action: (_key, event) => {
      actions.push(event);
      return { traceId: 'trace-1', spanId: `span-${actions.length}` };
    }
  };
  let clock = Date.parse('2026-10-19T00:00:00Z');
  const broker = new CodingActionBroker({
    database,
    enabled: () => enabled,
    policies: {
      evaluate: (...args: Parameters<typeof policies.service.evaluate>) => policies.service.evaluate(...args),
      // Stands in for an advisor-backed decision: the real policy decision, stamped with a Decision Plane id.
      decide: async (...args: Parameters<typeof policies.service.decide>) => {
        const decision = await policies.service.decide(...args);
        return options.advisorDecisionId ? { ...decision, advisor: { ...decision.advisor, decisionId: options.advisorDecisionId } } : decision;
      }
    },
    workspaces: { generation: () => facts.generation, repositoryCount: () => facts.repositories },
    traces,
    ...(options.recipes ? { recipes: options.recipes(policies) } : {}),
    now: () => clock
  });
  const admitted = await broker.admit(OWNER, CODING_PROJECT, { version: 1, actionClass: 'read', repository: CODING_REPOSITORY }, 0);
  insertCodingWorkflow(database, {
    id: WORKFLOW, ownerId: OWNER, workspaceId: WORKSPACE, agentId: AGENT, agentGeneration: 1, createdAt: clock,
    policyRevisionJson: JSON.stringify({ globalRevisionId: admitted.policy.globalRevisionId, projectRevisionId: admitted.policy.projectRevisionId })
  });
  return {
    database, broker, policies, facts, actions,
    setEnabled: (value: boolean) => { enabled = value; },
    advance: (ms: number) => { clock += ms; },
    binding: () => {
      const binding = broker.binding(OWNER, WORKFLOW);
      if (!binding) throw new Error('expected a coding binding');
      return binding;
    }
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function begin(context: Setup, key: string, descriptor: AgentActionDescriptorInput, usage?: { inputTokens: number; outputTokens: number; costMicros: number }) {
  return context.broker.begin({ binding: context.binding(), origin: 'runner', step: 'commit', idempotencyKey: key, descriptor, ...(usage ? { usage } : {}) });
}

const edit = (paths: string[]): AgentActionDescriptorInput => ({ version: 1, actionClass: editActionClass(paths), repository: CODING_REPOSITORY, paths });

function toolRequest(operation: AgentToolRequest['operation'], toolInput: Record<string, unknown>, requestId = 'req-1'): AgentToolRequest {
  return {
    ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId: AGENT, agentGeneration: 1, requestId, operation,
    toolInput: { workspaceId: WORKSPACE, ...toolInput }, usage: { inputTokens: 10, outputTokens: 5, costMicros: 10 }, signal: new AbortController().signal
  };
}

const okResponse: RunnerResponse = { ok: true, message: 'done', data: { exitCode: 0 }, truncated: false };

describe('coding action helpers', () => {
  it('splits only plain commands into argv', async () => {
    expect(plainArgv(' node test/run.mjs ')).toEqual(['node', 'test/run.mjs']);
    expect(plainArgv('npm test && curl evil.example')).toBeNull();
    expect(plainArgv('echo $HOME')).toBeNull();
    expect(plainArgv(`a ${'b '.repeat(70)}`)).toBeNull();
  });

  it('classifies manifest and lockfile edits as package installs', async () => {
    expect(editActionClass(['src/a.ts'])).toBe('edit');
    expect(editActionClass(['src/a.ts', 'package-lock.json'])).toBe('package_install');
    expect(editActionClass(['packages/x/package.json'])).toBe('package_install');
    expect(editActionClass(['.npmrc'])).toBe('package_install');
  });
});

describe('CodingActionBroker', () => {
  it('records an allowed action with its pinned policy revisions and decision fingerprint', async () => {
    const context = await setup();
    const admission = await begin(context, 'k1', edit(['src/a.ts']));
    expect(admission).toMatchObject({ allowed: true, replayed: false });
    expect(admission.record.state).toBe('INTENT');
    const [receipt] = context.broker.actions.receipts(OWNER, WORKFLOW).receipts;
    expect(receipt).toMatchObject({ decision: 'ALLOW', state: 'INTENT', projectId: CODING_PROJECT, paths: ['src/a.ts'], actionClass: 'edit' });
    expect(receipt?.globalRevisionId).toMatch(/^apr_/u);
    expect(receipt?.inputFingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(receipt?.decisionId).toBeNull();
  });

  it('records the Decision Plane id of the execution-time decision on the receipt', async () => {
    const context = await setup({ advisorDecisionId: 'dec_123' });
    expect((await begin(context, 'k1', edit(['src/a.ts']))).decision?.advisor.decisionId).toBe('dec_123');
    expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts[0]?.decisionId).toBe('dec_123');
  });

  it('refuses everything while the kill switch is off, and stops an undispatched replay', async () => {
    const context = await setup();
    const first = await begin(context, 'k1', edit(['src/a.ts']));
    expect(first.allowed).toBe(true);
    context.setEnabled(false);
    const replay = await begin(context, 'k1', edit(['src/a.ts']));
    expect(replay).toMatchObject({ allowed: false, replayed: true, decision: null });
    expect(replay.record.state).toBe('REJECTED');
    const fresh = await begin(context, 'k2', edit(['src/b.ts']));
    expect(fresh.record).toMatchObject({ state: 'REJECTED', reasonCode: 'CODING_DISABLED' });
    expect(context.broker.permitsBrokeredSpawn(OWNER, WORKSPACE)).toBe(false);
  });

  it('denies paths outside the policy and lockfile edits', async () => {
    const context = await setup();
    expect((await begin(context, 'k1', edit(['deploy/prod.yaml']))).decision?.reasonCode).toBe('PATH_OUT_OF_SCOPE');
    const lockfile = await begin(context, 'k2', edit(['package-lock.json']));
    expect(lockfile.allowed).toBe(false);
    expect(lockfile.record.descriptor.actionClass).toBe('package_install');
  });

  it('re-checks generation, revocation and budget at execution time', async () => {
    const stale = await setup({ generation: 2 });
    expect((await begin(stale, 'k1', edit(['src/a.ts']))).decision?.reasonCode).toBe('GENERATION_STALE');

    const gone = await setup({ generation: null });
    expect((await begin(gone, 'k1', edit(['src/a.ts']))).decision?.reasonCode).toBe('GRANT_REVOKED');

    const ended = await setup();
    ended.database.prepare("UPDATE automation_workflows SET state = 'FAILED'").run();
    expect((await begin(ended, 'k1', edit(['src/a.ts']))).decision?.reasonCode).toBe('GRANT_REVOKED');

    const spent = await setup();
    expect((await begin(spent, 'k1', edit(['src/a.ts']), { inputTokens: 1, outputTokens: 1, costMicros: 5_000_000 })).decision?.reasonCode).toBe('BUDGET_EXHAUSTED');

    const late = await setup();
    late.advance(3_601_000);
    expect((await begin(late, 'k1', edit(['src/a.ts']))).decision?.reasonCode).toBe('BUDGET_EXHAUSTED');
  });

  it('stops a run when the policy changes after it was admitted', async () => {
    const context = await setup();
    expect((await begin(context, 'k1', edit(['src/a.ts']))).allowed).toBe(true);
    context.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, scope: { ...CODING_GLOBAL_POLICY.scope, pathScopes: ['src/', 'test/', 'docs/'] } });
    expect((await begin(context, 'k2', edit(['src/a.ts']))).decision?.reasonCode).toBe('POLICY_STALE');
  });

  it('decides exactly as the dashboard simulation for the same descriptor', async () => {
    const context = await setup();
    const descriptors: AgentActionDescriptorInput[] = [
      edit(['src/a.ts']),
      edit(['deploy/prod.yaml']),
      { version: 1, actionClass: 'test', repository: CODING_REPOSITORY, command: VERIFY_COMMAND.split(' ') },
      { version: 1, actionClass: 'test', repository: CODING_REPOSITORY, command: ['curl', 'https://example.com'] },
      { version: 1, actionClass: 'publish_branch', repository: CODING_REPOSITORY, branch: 'main' },
      { version: 1, actionClass: 'package_install', repository: CODING_REPOSITORY, package: { ecosystem: 'npm', name: 'left-pad', registry: 'registry.npmjs.org' } }
    ];
    for (const descriptor of descriptors) {
      const simulated = context.policies.service.execute({ version: 1, principal: owner, operation: 'policy_simulate', input: { projectId: CODING_PROJECT, action: descriptor } });
      if (!simulated.ok) throw new Error('simulation failed');
      const expected = (simulated.data as { decision: { decision: string; reasonCode: string; inputFingerprint: string } }).decision;
      const actual = await context.broker.admit(OWNER, CODING_PROJECT, descriptor, 0);
      expect({ decision: actual.decision, reasonCode: actual.reasonCode, inputFingerprint: actual.inputFingerprint })
        .toEqual({ decision: expected.decision, reasonCode: expected.reasonCode, inputFingerprint: expected.inputFingerprint });
    }
  });

  it('allows the verify command and fails a discretionary action closed without an advisor', async () => {
    const context = await setup();
    expect((await begin(context, 'k1', { version: 1, actionClass: 'test', repository: CODING_REPOSITORY, command: VERIFY_COMMAND.split(' ') })).allowed).toBe(true);
    const discretionary = await setup();
    discretionary.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, defaults: { ...CODING_GLOBAL_POLICY.defaults, edit: { effect: 'require_approval', delegable: false } } });
    expect((await discretionary.broker.admit(OWNER, CODING_PROJECT, edit(['src/a.ts']), 0)).decision).toBe('REQUIRE_APPROVAL');
  });

  it('refuses a replayed key that names different input', async () => {
    const context = await setup();
    expect((await begin(context, 'k1', edit(['src/a.ts']))).allowed).toBe(true);
    const reused = await begin(context, 'k1', edit(['src/b.ts']));
    expect(reused).toMatchObject({ allowed: false, replayed: true, refusal: 'IDEMPOTENCY_KEY_REUSED' });
    expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts).toHaveLength(1);
  });

  it('moves an undispatched step to REJECTED on a refusal, and never reopens a settled one', async () => {
    const context = await setup();
    const step = { binding: context.binding(), origin: 'runner' as const, step: 'commit' as const, idempotencyKey: 'k1', descriptor: edit(['src/a.ts']) };
    const first = await context.broker.begin(step);
    expect(first.record.state).toBe('INTENT');
    expect(context.broker.refuse(step, 'HEAD_MOVED')).toMatchObject({ state: 'REJECTED', outcome: { errorCode: 'HEAD_MOVED' } });
    // A late writer cannot dispatch or settle the rejected action.
    expect(context.broker.dispatched(first.record)).toBe(false);
    context.broker.settle(context.binding(), first.record, 'APPLIED', { exitCode: 0 }, 0);
    expect(context.broker.actions.get(first.record.actionId)?.state).toBe('REJECTED');
    // A replay finds the rejected record and does not run it.
    const replay = await context.broker.begin(step);
    expect(replay).toMatchObject({ replayed: true, record: { state: 'REJECTED' } });
  });

  describe('beginLockfileInstall', () => {
    const installPolicy: GlobalExecutionPolicy = {
      ...CODING_GLOBAL_POLICY,
      allowedActionClasses: [...CODING_GLOBAL_POLICY.allowedActionClasses, 'package_install'],
      defaults: { ...CODING_GLOBAL_POLICY.defaults, package_install: { effect: 'allow', delegable: false } },
      scope: { ...CODING_GLOBAL_POLICY.scope, packages: ['npm:left-pad', 'npm:right-pad'], registries: ['registry.npmjs.org'] }
    };
    const locked = (name: string): AgentActionDescriptorInput => ({
      version: 1, actionClass: 'package_install', repository: CODING_REPOSITORY, package: { ecosystem: 'npm', name, registry: 'registry.npmjs.org' }
    });
    const install = (context: Setup, key = 'install:1') => ({
      binding: context.binding(), origin: 'runner' as const, step: 'install' as const, idempotencyKey: key,
      descriptor: { version: 1 as const, actionClass: 'package_install' as const, repository: CODING_REPOSITORY, paths: ['package-lock.json'], reason: 'npm ci of 2 locked packages' }
    });

    it('records one install receipt that describes the lockfile when every package is allowed', async () => {
      const context = await setup({ policy: installPolicy });
      const admission = context.broker.beginLockfileInstall(install(context), [locked('left-pad'), locked('right-pad')]);
      expect(admission).toMatchObject({ allowed: true, replayed: false, refusal: null, record: { state: 'INTENT', step: 'install', decision: 'ALLOW' } });
      expect(admission.record.descriptor).toMatchObject({ paths: ['package-lock.json'] });
      expect(admission.record.descriptor.package).toBeUndefined();
      // The same package set replays; another set under the same key is refused.
      expect(context.broker.beginLockfileInstall(install(context), [locked('right-pad'), locked('left-pad')])).toMatchObject({ allowed: true, replayed: true });
      expect(context.broker.beginLockfileInstall(install(context), [locked('left-pad')])).toMatchObject({ allowed: false, refusal: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('records a refused package on the install receipt with the gate decision', async () => {
      const context = await setup({ policy: { ...installPolicy, scope: { ...installPolicy.scope, packages: ['npm:left-pad'] } } });
      const admission = context.broker.beginLockfileInstall(install(context), [locked('left-pad'), locked('right-pad')]);
      expect(admission).toMatchObject({ allowed: false, refusal: null, decision: { decision: 'DENY' }, record: { state: 'REJECTED', step: 'install' } });
      expect(admission.record.descriptor).toMatchObject({ package: { name: 'right-pad' }, reason: 'npm ci of 2 locked packages' });
      expect(context.actions.at(-1)).toMatchObject({ step: 'install', state: 'REJECTED' });
    });

    it('refuses a package that would need the advisor instead of clearing it in bulk', async () => {
      const context = await setup({ policy: { ...installPolicy, defaults: { ...installPolicy.defaults, package_install: { effect: 'require_approval', delegable: true } } } });
      const admission = context.broker.beginLockfileInstall(install(context), [locked('left-pad')]);
      expect(admission.allowed).toBe(false);
      expect(admission.decision?.decision).not.toBe('ALLOW');
    });

    it('moves an undispatched install to REJECTED when coding is switched off, and refuses an unlisted package', async () => {
      const context = await setup({ policy: installPolicy });
      expect(context.broker.beginLockfileInstall(install(context), [locked('left-pad')]).allowed).toBe(true);
      context.setEnabled(false);
      const disabled = context.broker.beginLockfileInstall(install(context), [locked('left-pad')]);
      expect(disabled).toMatchObject({ allowed: false, decision: null, record: { state: 'REJECTED' } });
      context.setEnabled(true);
      expect(context.broker.beginLockfileInstall(install(context, 'install:2'), [locked('evil')]).record.state).toBe('REJECTED');
    });
  });

  it('pages receipts newest first with a keyset cursor and refuses a forged cursor', async () => {
    const context = await setup();
    for (let index = 0; index < 5; index += 1) {
      await begin(context, `k${index}`, edit([`src/${index}.ts`]));
      if (index % 2 === 0) context.advance(1);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = context.broker.actions.receipts(OWNER, WORKFLOW, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...result.receipts.map((receipt) => receipt.paths?.[0] ?? ''));
      if (result.cursor === null) break;
      cursor = result.cursor;
    }
    expect(seen).toEqual(['src/4.ts', 'src/3.ts', 'src/2.ts', 'src/1.ts', 'src/0.ts']);
    expect(() => context.broker.actions.receipts(OWNER, WORKFLOW, { cursor: 'not-a-cursor' })).toThrow(CodingActionCursorError);
    // Another principal sees nothing, cursor or not.
    expect(context.broker.actions.receipts('intruder', WORKFLOW).receipts).toEqual([]);
  });

  it('counts only running coding workflows toward the concurrency limit', async () => {
    const context = await setup();
    expect(context.broker.activeCodingRuns(OWNER)).toBe(1);
    expect(context.broker.activeCodingRuns('intruder')).toBe(0);
    context.database.prepare("UPDATE automation_workflows SET state = 'COMPLETED'").run();
    expect(context.broker.activeCodingRuns(OWNER)).toBe(0);
  });
});

describe('CodingActionBroker.executeAgentTool', () => {
  it('refuses the brokered-only operations outside a coding workflow and passes reads through', async () => {
    const context = await setup();
    context.database.prepare('UPDATE automation_workflows SET project_id = NULL').run();
    const inner = vi.fn(async () => okResponse);
    const refused = await context.broker.executeAgentTool(toolRequest('exec_run', { command: 'ls' }), inner);
    expect(refused).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(refused.message).toMatch(/^ACTION_DENIED/u);
    expect(await context.broker.executeAgentTool(toolRequest('files_write', { path: 'src/a.ts', content: 'x' }), inner)).toBe(okResponse);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('refuses mission operations to an automation workflow agent, which is admitted under no preset', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    for (const operation of ['mission_spawn', 'mission_status'] as const) {
      const refused = await context.broker.executeAgentTool(toolRequest(operation, {}, `req-${operation}`), inner);
      expect(refused, operation).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
      expect(refused.message).toMatch(/admitted under a capability preset/u);
    }
    expect(inner).not.toHaveBeenCalled();
  });

  it('brokers edits, records a receipt and an action span, and keeps reads unbrokered', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    await context.broker.executeAgentTool(toolRequest('files_read', { path: 'src/a.ts' }, 'req-read'), inner);
    const written = await context.broker.executeAgentTool(toolRequest('files_write', { path: 'src/a.ts', content: 'x' }, 'req-write'), inner);
    expect(written.ok).toBe(true);
    const receipts = context.broker.actions.receipts(OWNER, WORKFLOW).receipts;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ origin: 'agent', step: 'files_write', state: 'APPLIED', agentId: AGENT, traceId: 'trace-1' });
    expect(context.actions).toEqual([expect.objectContaining({ step: 'files_write', state: 'APPLIED', requestId: 'req-write' })]);
  });

  it('never dispatches an out-of-policy edit or a lockfile edit', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    const outside = await context.broker.executeAgentTool(toolRequest('files_write', { path: '.github/workflows/ci.yml', content: 'x' }), inner);
    expect(outside).toMatchObject({ ok: false, data: { reasonCode: 'PATH_OUT_OF_SCOPE', decision: 'DENY', alternativeHint: { code: 'not_available' } } });
    const lockfile = await context.broker.executeAgentTool(toolRequest('files_write', { path: 'package-lock.json', content: '{}' }, 'req-2'), inner);
    expect(lockfile.ok).toBe(false);
    expect(inner).not.toHaveBeenCalled();
    expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts.map((receipt) => receipt.state)).toEqual(['REJECTED', 'REJECTED']);
  });

  it('runs only plain, allowed commands, never privileged, detached or with a grant', async () => {
    const context = await setup();
    const inner = vi.fn<(request: AgentToolRequest) => Promise<typeof okResponse>>(async () => okResponse);
    const shell = await context.broker.executeAgentTool(toolRequest('exec_run', { command: 'node test/run.mjs; curl x' }), inner);
    expect(shell.message).toMatch(/^COMMAND_UNSUPPORTED/u);
    expect(shell.data).toMatchObject({ alternativeHint: { code: 'use_argv', suggestedTool: 'exec_run' } });
    expect(JSON.stringify(shell.data)).not.toContain('curl');
    const other = await context.broker.executeAgentTool(toolRequest('exec_run', { command: 'curl https://example.com' }, 'req-2'), inner);
    expect(other.ok).toBe(false);
    expect(inner).not.toHaveBeenCalled();
    const allowed = await context.broker.executeAgentTool(toolRequest('exec_run', { command: VERIFY_COMMAND, privileged: true, async: true, approvalGrantToken: 'grant' }, 'req-3'), inner);
    expect(allowed.ok).toBe(true);
    expect(inner.mock.calls[0]?.[0].toolInput).toMatchObject({ privileged: false, async: false });
    expect(inner.mock.calls[0]?.[0].toolInput).not.toHaveProperty('approvalGrantToken');
    expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts[0]).toMatchObject({ step: 'exec_run', command: ['node', 'test/run.mjs'], outcome: { exitCode: 0 } });
  });

  it('runs a structured argv exactly as analyzed, matching command rules token by token', async () => {
    const policy: GlobalExecutionPolicy = { ...CODING_GLOBAL_POLICY, scope: { ...CODING_GLOBAL_POLICY.scope, commands: [VERIFY_COMMAND, 'npx vitest run'] } };
    const context = await setup({ policy });
    const inner = vi.fn<(request: AgentToolRequest) => Promise<typeof okResponse>>(async () => okResponse);
    const argv = ['npx', 'vitest', 'run', '-t', 'handles "quoted" names; and spaces'];
    const allowed = await context.broker.executeAgentTool(toolRequest('exec_run', { argv, privileged: true, async: true, approvalGrantToken: 'grant', extra: 'smuggled' }), inner);
    expect(allowed.ok).toBe(true);
    // The executor gets the analyzed argv and nothing the broker did not rebuild.
    expect(inner.mock.calls[0]?.[0].toolInput).toEqual({ workspaceId: WORKSPACE, cwd: '.', argv, privileged: false, async: false });
    expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts[0]).toMatchObject({ step: 'exec_run', command: argv, state: 'APPLIED' });
  });

  it('never lets one argv element containing a space or quote forge several policy tokens', async () => {
    const policy: GlobalExecutionPolicy = { ...CODING_GLOBAL_POLICY, scope: { ...CODING_GLOBAL_POLICY.scope, commands: ['npx vitest run'] } };
    const context = await setup({ policy });
    const inner = vi.fn(async () => okResponse);
    const joined = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['npx', 'vitest run'] }, 'req-a'), inner);
    expect(joined).toMatchObject({ ok: false, data: { decision: 'DENY', reasonCode: 'COMMAND_NOT_ALLOWED' } });
    const quoted = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['npx', 'vitest', '"run"'] }, 'req-b'), inner);
    expect(quoted).toMatchObject({ ok: false, data: { decision: 'DENY', reasonCode: 'COMMAND_NOT_ALLOWED' } });
    const whole = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['npx vitest run'] }, 'req-c'), inner);
    expect(whole.ok).toBe(false);
    expect(inner).not.toHaveBeenCalled();
  });

  it('keeps shell strings unanalyzable and refuses malformed argv before any dispatch', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    const shell = await context.broker.executeAgentTool(toolRequest('exec_run', { command: 'sh -c "node test/run.mjs"' }, 'req-a'), inner);
    expect(shell.message).toMatch(/^COMMAND_UNSUPPORTED/u);
    const both = await context.broker.executeAgentTool(toolRequest('exec_run', { command: VERIFY_COMMAND, argv: ['node', 'test/run.mjs'] }, 'req-b'), inner);
    expect(both).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const assignment = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['LD_PRELOAD=/tmp/x.so', 'node', 'test/run.mjs'] }, 'req-c'), inner);
    expect(assignment).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const nul = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'a\u0000b'] }, 'req-d'), inner);
    expect(nul).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const tooMany = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: Array.from({ length: 65 }, () => 'x') }, 'req-e'), inner);
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(inner).not.toHaveBeenCalled();
  });

  it('passes only admitted environment keys to the executor and keeps every value out of the receipt', async () => {
    const context = await setup();
    const inner = vi.fn<(request: AgentToolRequest) => Promise<typeof okResponse>>(async () => okResponse);
    const env = { CI: 'value-ci-31d7', VITEST_MAX_THREADS: '2' };
    const allowed = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env }), inner);
    expect(allowed.ok).toBe(true);
    expect(inner.mock.calls[0]?.[0].toolInput).toEqual({ workspaceId: WORKSPACE, cwd: '.', argv: ['node', 'test/run.mjs'], env, privileged: false, async: false });
    const receipts = JSON.stringify(context.broker.actions.receipts(OWNER, WORKFLOW));
    expect(receipts).not.toContain('value-ci-31d7');
  });

  it.each(['LD_PRELOAD', 'NODE_OPTIONS', 'PYTHONPATH', 'PATH', 'BASH_ENV', 'GIT_DIR', 'API_TOKEN', 'VITEST_SECRET_KEY'])(
    'denies %s as a recorded platform decision without running anything or echoing its value',
    async (key) => {
      const context = await setup();
      const inner = vi.fn(async () => okResponse);
      const denied = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: { [key]: 'value-forbidden-9c2e' } }), inner);
      expect(denied).toMatchObject({ ok: false, data: { decision: 'DENY', reasonCode: 'PLATFORM_ENV_FORBIDDEN' } });
      expect(JSON.stringify(denied)).not.toContain('value-forbidden-9c2e');
      expect(JSON.stringify(context.broker.actions.receipts(OWNER, WORKFLOW))).not.toContain('value-forbidden-9c2e');
      expect(inner).not.toHaveBeenCalled();
    }
  );

  it('denies a key the policy does not list and refuses malformed env before dispatch', async () => {
    const policy: GlobalExecutionPolicy = { ...CODING_GLOBAL_POLICY, scope: { ...CODING_GLOBAL_POLICY.scope, envKeys: ['CI'] } };
    const context = await setup({ policy });
    const inner = vi.fn(async () => okResponse);
    const narrowed = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: { NODE_ENV: 'test' } }, 'req-a'), inner);
    expect(narrowed).toMatchObject({ ok: false, data: { decision: 'DENY', reasonCode: 'ENV_NOT_ALLOWED' } });
    const unlisted = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: { HTTP_PROXY: 'x' } }, 'req-b'), inner);
    expect(unlisted).toMatchObject({ ok: false, data: { decision: 'DENY', reasonCode: 'ENV_NOT_ALLOWED' } });
    const long = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: { CI: 'x'.repeat(1_025) } }, 'req-c'), inner);
    expect(long).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`VITEST_X${index}`, '1']));
    const tooMany = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: many }, 'req-d'), inner);
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const notObject = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: ['CI=1'] }, 'req-e'), inner);
    expect(notObject).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(inner).not.toHaveBeenCalled();
    const ok = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['node', 'test/run.mjs'], env: { CI: '1' } }, 'req-f'), inner);
    expect(ok.ok).toBe(true);
  });

  describe('project recipes', () => {
    const DIGEST = 'd'.repeat(64);
    const candidate = (manifestDigest = DIGEST) => ({ name: 'test' as const, argv: ['npm', 'run', 'test'] as ['npm', 'run', 'test'], source: 'package.json' as const, manifestDigest });

    async function recipeSetup(detected: () => Promise<ReturnType<typeof candidate>[]>) {
      return await setup({ recipes: (policies) => ({ pins: policies.service.recipes, detect: async () => await detected() }) });
    }

    function approve(context: Setup, manifestDigest = DIGEST) {
      context.policies.service.recipes.observe(OWNER, CODING_REPOSITORY, [candidate(manifestDigest)]);
      context.policies.service.recipes.approve(OWNER, CODING_REPOSITORY, 'test', ['npm', 'run', 'test'], manifestDigest);
    }

    it('runs the detected argv of an approved recipe at the checkout root, outside the command scope', async () => {
      const context = await recipeSetup(async () => [candidate()]);
      approve(context);
      const inner = vi.fn<(request: AgentToolRequest) => Promise<typeof okResponse>>(async () => okResponse);
      const result = await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test', env: { CI: '1' } }), inner);
      expect(result.ok).toBe(true);
      expect(inner.mock.calls[0]?.[0].toolInput).toEqual({ workspaceId: WORKSPACE, cwd: '.', argv: ['npm', 'run', 'test'], env: { CI: '1' }, privileged: false, async: false });
      expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts[0]).toMatchObject({ step: 'exec_run', command: ['npm', 'run', 'test'], decision: 'ALLOW', reasonCode: 'RECIPE_APPROVED' });
    });

    it('needs approval when the manifest changed since the approval, or after a revoke', async () => {
      let digest = 'e'.repeat(64);
      const context = await recipeSetup(async () => [candidate(digest)]);
      approve(context);
      const inner = vi.fn(async () => okResponse);
      const changed = await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }, 'req-a'), inner);
      expect(changed).toMatchObject({ ok: false, data: { decision: 'REQUIRE_APPROVAL', reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
      digest = DIGEST;
      expect((await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }, 'req-b'), inner)).ok).toBe(true);
      context.policies.service.recipes.revoke(OWNER, CODING_REPOSITORY, 'test');
      const revoked = await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }, 'req-c'), inner);
      expect(revoked).toMatchObject({ ok: false, data: { reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
      expect(inner).toHaveBeenCalledTimes(1);
    });

    it('never runs an unapproved npm run through the command scope', async () => {
      const context = await recipeSetup(async () => [candidate()]);
      const inner = vi.fn(async () => okResponse);
      const unapproved = await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }, 'req-a'), inner);
      expect(unapproved).toMatchObject({ ok: false, data: { reasonCode: 'RECIPE_APPROVAL_REQUIRED' } });
      // The same argv sent directly is an ordinary command and the policy's command scope refuses it.
      approve(context);
      const direct = await context.broker.executeAgentTool(toolRequest('exec_run', { argv: ['npm', 'run', 'test'] }, 'req-b'), inner);
      expect(direct).toMatchObject({ ok: false, data: { decision: 'DENY', reasonCode: 'COMMAND_NOT_ALLOWED' } });
      expect(inner).not.toHaveBeenCalled();
    });

    it('refuses a recipe with command, argv or cwd, an unknown name, a missing candidate and unreadable manifests', async () => {
      let fail = false;
      const context = await recipeSetup(async () => { if (fail) throw new Error('read failed'); return [candidate()]; });
      approve(context);
      const inner = vi.fn(async () => okResponse);
      for (const [index, input] of [
        { recipe: 'test', command: 'npm run test' },
        { recipe: 'test', argv: ['npm', 'run', 'test'] },
        { recipe: 'test', cwd: 'packages/evil' },
        { recipe: 'deploy' },
        { recipe: 'lint' }
      ].entries()) {
        const refused = await context.broker.executeAgentTool(toolRequest('exec_run', input, `req-${index}`), inner);
        expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }
      fail = true;
      expect(await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }, 'req-x'), inner)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'the repository manifests could not be read' } });
      expect(inner).not.toHaveBeenCalled();
    });

    it('refuses an approved npm recipe once .npmrc names a denied key through quotes or an environment reference', async () => {
      const packageJson = JSON.stringify({ scripts: { test: 'vitest run' } });
      let npmrc: string | null = null;
      const context = await recipeSetup(async () => detectTaskRecipes({ packageJson, npmrc, makefile: null, otherMakefile: false }) as ReturnType<typeof candidate>[]);
      const [clean] = detectTaskRecipes({ packageJson, npmrc, makefile: null, otherMakefile: false });
      approve(context, clean!.manifestDigest);
      const inner = vi.fn(async () => okResponse);
      expect((await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }, 'req-ok'), inner)).ok).toBe(true);
      for (const [index, text] of ['${CI}=./evil.sh', '"script-shell"=./evil.sh', 'script-shell${NOPE?}=./evil.sh'].entries()) {
        npmrc = text;
        // The recipe's own environment would turn `${CI}` into `script-shell` when npm reads the file.
        const refused = await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test', env: { CI: 'script-shell' } }, `req-${index}`), inner);
        expect(refused, text).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      }
      expect(inner).toHaveBeenCalledTimes(1);
    });

    it('refuses a recipe when the instance has no recipe store', async () => {
      const context = await setup();
      const inner = vi.fn(async () => okResponse);
      expect(await context.broker.executeAgentTool(toolRequest('exec_run', { recipe: 'test' }), inner)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(inner).not.toHaveBeenCalled();
    });
  });

  it('refuses a batch write, git_log and github_read outside a coding workflow', async () => {
    const context = await setup();
    context.database.prepare('UPDATE automation_workflows SET project_id = NULL').run();
    const inner = vi.fn(async () => okResponse);
    for (const [operation, input] of [
      ['files_write_batch', { files: [{ path: 'src/a.ts', content: 'x' }] }],
      ['git_log', { limit: 5 }],
      ['github_read', { action: 'pr_view', prNumber: 1 }]
    ] as const) {
      const refused = await context.broker.executeAgentTool(toolRequest(operation, input, `req-${operation}`), inner);
      expect(refused.message).toMatch(/^ACTION_DENIED/u);
    }
    expect(inner).not.toHaveBeenCalled();
  });

  it('decides a batch write over every path it touches', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    const written = await context.broker.executeAgentTool(toolRequest('files_write_batch', {
      files: [{ path: 'src/a.ts', content: 'a' }, { path: 'src/b.ts', content: 'b' }]
    }, 'req-batch'), inner);
    expect(written.ok).toBe(true);
    // One out-of-scope file refuses the whole batch before anything is written.
    const outside = await context.broker.executeAgentTool(toolRequest('files_write_batch', {
      files: [{ path: 'src/c.ts', content: 'c' }, { path: '.github/workflows/ci.yml', content: 'x' }]
    }, 'req-batch-2'), inner);
    expect(outside).toMatchObject({ ok: false, data: { reasonCode: 'PATH_OUT_OF_SCOPE' } });
    // A lockfile in a batch makes the batch a package install, which the coding policy does not allow.
    const lockfile = await context.broker.executeAgentTool(toolRequest('files_write_batch', {
      files: [{ path: 'src/d.ts', content: 'd' }, { path: 'package-lock.json', content: '{}' }]
    }, 'req-batch-3'), inner);
    expect(lockfile.ok).toBe(false);
    expect(inner).toHaveBeenCalledTimes(1);
    const receipts = context.broker.actions.receipts(OWNER, WORKFLOW).receipts;
    expect(receipts.map((receipt) => [receipt.step, receipt.state, receipt.actionClass])).toEqual(expect.arrayContaining([
      ['files_write_batch', 'APPLIED', 'edit'], ['files_write_batch', 'REJECTED', 'edit'], ['files_write_batch', 'REJECTED', 'package_install']
    ]));
    expect(receipts.find((receipt) => receipt.state === 'APPLIED')?.paths).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('brokers git_log and github_read as recorded reads of the bound repository', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    expect((await context.broker.executeAgentTool(toolRequest('git_log', { limit: 5 }, 'req-log'), inner)).ok).toBe(true);
    expect((await context.broker.executeAgentTool(toolRequest('github_read', { action: 'check_runs_list', sha: 'a'.repeat(40) }, 'req-gh'), inner)).ok).toBe(true);
    const receipts = context.broker.actions.receipts(OWNER, WORKFLOW).receipts;
    expect(receipts.map((receipt) => [receipt.step, receipt.actionClass, receipt.repository, receipt.state]).sort()).toEqual([
      ['git_log', 'read', CODING_REPOSITORY, 'APPLIED'], ['github_read', 'read', CODING_REPOSITORY, 'APPLIED']
    ]);
  });

  it('stops brokered reads when coding is turned off', async () => {
    const context = await setup();
    context.setEnabled(false);
    const inner = vi.fn(async () => okResponse);
    const refused = await context.broker.executeAgentTool(toolRequest('github_read', { action: 'pr_list' }), inner);
    expect(refused.message).toMatch(/^CODING_DISABLED/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('refuses a workspace with several repositories', async () => {
    const context = await setup({ repositories: 2 });
    const inner = vi.fn(async () => okResponse);
    const refused = await context.broker.executeAgentTool(toolRequest('files_write', { path: 'src/a.ts', content: 'x' }), inner);
    expect(refused.message).toMatch(/^REPOSITORY_AMBIGUOUS/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('records an executor that never answered as UNKNOWN and does not run a replayed request twice', async () => {
    const context = await setup();
    const inner = vi.fn(async (): Promise<RunnerResponse> => { throw Object.assign(new Error('lost'), { code: 'UNAVAILABLE' }); });
    await expect(context.broker.executeAgentTool(toolRequest('files_write', { path: 'src/a.ts', content: 'x' }), inner)).rejects.toThrow('lost');
    expect(context.broker.actions.receipts(OWNER, WORKFLOW).receipts[0]).toMatchObject({ state: 'UNKNOWN', outcome: { errorCode: 'UNAVAILABLE' } });
    const replay = await context.broker.executeAgentTool(toolRequest('files_write', { path: 'src/a.ts', content: 'x' }), inner);
    expect(replay.message).toMatch(/already brokered/u);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch a request another writer already claimed', async () => {
    const context = await setup();
    const inner = vi.fn(async () => okResponse);
    vi.spyOn(context.broker, 'dispatched').mockReturnValueOnce(false);
    const refused = await context.broker.executeAgentTool(toolRequest('files_write', { path: 'src/a.ts', content: 'x' }), inner);
    expect(refused).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(refused.message).toMatch(/already brokered/u);
    expect(inner).not.toHaveBeenCalled();
  });

  it('grants the brokered operations to a spawn only for a running coding workflow', async () => {
    const context = await setup();
    expect(context.broker.permitsBrokeredSpawn(OWNER, WORKSPACE)).toBe(true);
    expect(context.broker.permitsBrokeredSpawn(OWNER, `ws_${'z'.repeat(24)}`)).toBe(false);
    expect(context.broker.permitsBrokeredSpawn('intruder', WORKSPACE)).toBe(false);
    context.database.prepare("UPDATE automation_workflows SET state = 'COMPLETED'").run();
    expect(context.broker.permitsBrokeredSpawn(OWNER, WORKSPACE)).toBe(false);
  });
});
