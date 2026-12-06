import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessError, type CapabilityPreset, type CodingShipAction, type GlobalExecutionPolicy, type RunnerOperation, type RunnerPrincipalSelector } from '@cloud-harness/contracts';
import { CodingActionBroker } from '../src/agent-governance/action-broker.js';
import type { CodingGitCommit, CodingGitPort } from '../src/agent-governance/coding-git.js';
import { CODING_COMMIT_AUTHOR, interactiveBranch, interactiveCommitMessage, type CodingPublishPort } from '../src/automation-coding.js';
import type { AutomationOperationResult } from '../src/automation-service.js';
import { initializeAutomationSchema } from '../src/automation-schema.js';
import { InteractiveCodingDriver } from '../src/interactive-coding.js';
import { CODING_GLOBAL_POLICY, CODING_PROJECT, CODING_REPOSITORY, createPolicyService, VERIFY_COMMAND } from './support/coding-policy.js';

const OWNER = 'owner';
const owner: RunnerPrincipalSelector = { kind: 'owner', ownerId: OWNER };
const WORKSPACE = `ws_${'w'.repeat(24)}`;
const AGENT = `agent_${'a'.repeat(24)}`;
const BASE = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const IDENTITY = `${CODING_COMMIT_AUTHOR.name} <${CODING_COMMIT_AUTHOR.email}>`;
const SHIP: CodingShipAction = { verifyCommand: VERIFY_COMMAND, baseBranch: 'main' };

type Call = { operation: RunnerOperation; input: Record<string, unknown> };

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

const text = (output: string): AutomationOperationResult => ({ ok: true, data: { output, exitCode: 0 } });

function setup(options: { policy?: GlobalExecutionPolicy; remoteBase?: string | null; verifyExit?: number } = {}) {
  const database = new DatabaseSync(':memory:');
  databases.push(database);
  initializeAutomationSchema(database);
  database.exec('CREATE TABLE agents (id TEXT, owner_id TEXT, generation INTEGER, status TEXT)');
  const policies = createPolicyService(database, (selector) => (selector.kind === 'owner' ? selector.ownerId : 'external'), owner);
  policies.saveGlobal(options.policy ?? { ...CODING_GLOBAL_POLICY, preset: 'ship-pr' });
  let enabled = true;
  let clock = Date.now();
  const now = () => (clock += 10_000);
  const broker = new CodingActionBroker({
    database,
    enabled: () => enabled,
    policies: policies.service,
    now,
    presets: { isEnabled: true, boundPreset: (principalId, projectId) => policies.service.boundPreset(principalId, projectId) },
    workspaces: {
      generation: () => 1, repositoryCount: () => 1, repository: () => CODING_REPOSITORY,
      project: () => ({ state: 'active', projectId: CODING_PROJECT })
    }
  });
  const admit = (preset: CapabilityPreset, ship?: CodingShipAction) => {
    database.prepare("INSERT INTO agents (id, owner_id, generation, status) VALUES (?, ?, 1, 'RUNNING')").run(AGENT, OWNER);
    return broker.admitInteractive({ ownerId: OWNER, workspaceId: WORKSPACE, workspaceGeneration: 1, agentId: AGENT, agentGeneration: 1, preset, ...(ship ? { ship } : {}) });
  };
  const checkout = { head: BASE, paths: ['src/a.ts', 'test/a.test.ts'], message: '' };
  const calls: Call[] = [];
  const handlers: Partial<Record<RunnerOperation, (input: Record<string, unknown>) => AutomationOperationResult>> = {
    exec_run: () => ({ ok: true, data: { output: '', exitCode: options.verifyExit ?? 0 } }),
    git_log: () => text(`${checkout.head}\t2026-12-01T00:00:00Z\tdev\tbase`),
    git_commit: () => {
      checkout.head = COMMIT;
      return { ok: true, data: {} };
    },
    git_diff: () => text('diff --git a/src/a.ts b/src/a.ts\n'),
    artifacts_snapshot: () => ({ ok: true, data: { artifactId: 'art_1' } }),
    github_read: (input) => {
      if (input.action === 'pr_list') return text('[]');
      if (input.ref === 'refs/heads/main') {
        const remote = options.remoteBase === undefined ? BASE : options.remoteBase;
        return text(JSON.stringify(remote === null ? { exists: false } : { exists: true, oid: remote }));
      }
      return text(JSON.stringify({ exists: false }));
    },
    github_action: () => text('https://github.com/acme/widgets/pull/31\n')
  };
  const ownCommit = (): CodingGitCommit => ({
    sha: COMMIT, parents: [BASE], author: IDENTITY, committer: IDENTITY, message: checkout.message, paths: [...checkout.paths], truncated: false
  });
  const git: CodingGitPort = {
    status: async () => ({ ok: true, data: { head: checkout.head, paths: [...checkout.paths], truncated: false } }),
    commit: async () => ({ ok: true, data: ownCommit() }),
    diff: async () => ({ ok: true, data: { text: '', truncated: false } }),
    change: async () => ({ ok: true, data: { head: checkout.head, listing: checkout.paths.join('\0'), truncated: false } })
  };
  const publish: CodingPublishPort = async (_owner, input, verifier) => {
    const refusal = await verifier.verify(ownCommit());
    if (refusal !== null) return { ok: false, error: { code: 'FORBIDDEN', retryable: false } };
    calls.push({ operation: 'git_push', input });
    return { ok: true, data: {} };
  };
  const driver = new InteractiveCodingDriver({
    database, broker, git, publish, now,
    execute: async (_owner, operation, input) => {
      calls.push({ operation, input });
      return handlers[operation]?.(input) ?? { ok: true, data: {} };
    }
  });
  const run = (id: string) => database.prepare('SELECT * FROM interactive_coding_runs WHERE id = ?').get(id) as Record<string, unknown>;
  const ticks = async (count: number) => {
    for (let index = 0; index < count; index += 1) await driver.tick();
  };
  const agentEnds = (status: string) => database.prepare('UPDATE agents SET status = ? WHERE id = ?').run(status, AGENT);
  const count = (operation: RunnerOperation) => calls.filter((call) => call.operation === operation).length;
  return { database, broker, policies, admit, checkout, calls, driver, run, ticks, agentEnds, count, setEnabled: (value: boolean) => { enabled = value; } };
}

describe('interactive ship-pr runs', () => {
  it('verifies, commits, pushes a new agent/ branch and opens a pull request through the broker once the agent succeeded', async () => {
    const context = setup();
    const binding = context.admit('ship-pr', SHIP);
    context.checkout.message = `${interactiveCommitMessage(binding.workflowId)}\n`;
    // While the agent works the run only records its base; nothing is verified or published.
    await context.ticks(3);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'RUNNING', coding_phase: 'AGENT', base_oid: BASE });
    expect(context.count('exec_run')).toBe(0);
    context.agentEnds('SUCCEEDED');
    await context.ticks(8);
    const branch = interactiveBranch(binding.workflowId);
    expect(branch).toMatch(/^agent\/preset-[a-f0-9]{12}$/u);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE', branch, commit_sha: COMMIT, pr_number: 31 });
    // The verify command ran as the runner's own brokered step, exactly as the caller named it.
    expect(context.calls.find((call) => call.operation === 'exec_run')?.input).toMatchObject({ command: VERIFY_COMMAND, privileged: false });
    // Create-only push of the verified commit, never of HEAD.
    expect(context.calls.find((call) => call.operation === 'git_push')?.input).toMatchObject({ refspec: `${COMMIT}:refs/heads/${branch}`, expectedAbsent: true });
    const pr = context.calls.find((call) => call.operation === 'github_action')?.input;
    expect(pr).toMatchObject({ action: 'pr_create', head: branch, base: 'main' });
    expect(String(pr?.body)).not.toMatch(/Closes #/u);
    const receipts = context.broker.actions.receipts(OWNER, binding.workflowId).receipts.reverse();
    expect(receipts.filter((receipt) => receipt.origin === 'runner').map((receipt) => [receipt.step, receipt.state])).toEqual([
      ['verify', 'APPLIED'], ['path_check', 'APPLIED'], ['commit', 'APPLIED'], ['push', 'APPLIED'], ['path_check', 'APPLIED'], ['open_pr', 'APPLIED']
    ]);
    expect(receipts.every((receipt) => receipt.projectId === CODING_PROJECT && receipt.decision === 'ALLOW')).toBe(true);
    // agent_status reports what the run published.
    expect(context.broker.governedRun(OWNER, WORKSPACE, AGENT, 1)).toEqual({
      runId: binding.workflowId, preset: 'ship-pr', state: 'COMPLETED', phase: 'DONE', ships: true,
      branch, commitSha: COMMIT, prNumber: 31, prUrl: 'https://github.com/acme/widgets/pull/31', mergeCommitSha: null, errorCode: null
    });
    expect(context.broker.governedRun(OWNER, WORKSPACE, `agent_${'z'.repeat(24)}`, 1)).toBeUndefined();
  });

  it('ends a run that does not ship with its agent, publishing nothing', async () => {
    const context = setup();
    const binding = context.admit('safe-coding');
    context.agentEnds('SUCCEEDED');
    await context.ticks(2);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'COMPLETED', coding_phase: 'DONE' });
    expect(context.calls).toEqual([]);
  });

  it('refuses ship under a preset that does not publish, and records nothing', () => {
    const context = setup();
    let caught: unknown;
    try {
      context.admit('safe-coding', SHIP);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessError);
    expect((caught as HarnessError).message).toMatch(/does not publish/u);
    expect(context.database.prepare('SELECT COUNT(*) AS count FROM interactive_coding_runs').get()).toEqual({ count: 0 });
  });

  it('refuses at admission a verify command the policy would never allow', () => {
    const context = setup();
    expect(() => context.admit('ship-pr', { verifyCommand: 'node scripts/deploy.mjs', baseBranch: 'main' })).toThrow(/refused the verify command/u);
  });

  it('stops a run whose checkout is not exactly the remote base branch', async () => {
    const ahead = setup({ remoteBase: 'b'.repeat(40) });
    const binding = ahead.admit('ship-pr', SHIP);
    await ahead.ticks(2);
    expect(ahead.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'BASE_UNVERIFIED' });
    const missing = setup({ remoteBase: null });
    const other = missing.admit('ship-pr', SHIP);
    await missing.ticks(2);
    expect(missing.run(other.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'BASE_UNVERIFIED' });
    expect(ahead.count('exec_run') + missing.count('exec_run')).toBe(0);
  });

  it('commits nothing when the verify command fails', async () => {
    const context = setup({ verifyExit: 1 });
    const binding = context.admit('ship-pr', SHIP);
    context.agentEnds('SUCCEEDED');
    await context.ticks(6);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'CODING_VERIFY_FAILED' });
    expect(context.count('git_commit') + context.count('git_push') + context.count('github_action')).toBe(0);
  });

  it.each([
    ['.github/workflows/x.yml', 'ACTION_DENIED:PRESET_PROTECTED_PATH'],
    ['.env', 'ACTION_DENIED:PRESET_PROTECTED_PATH'],
    ['config/.env.production', 'ACTION_DENIED:PRESET_PROTECTED_PATH'],
    ['requirements.txt', 'ACTION_DENIED:PRESET_CLASS_EXCLUDED']
  ])('refuses to commit %s when a command the agent ran wrote it, even with every path in scope', async (path, code) => {
    // exec_run writes no receipt per file, so the path check before the commit is what catches it.
    const policy: GlobalExecutionPolicy = { ...CODING_GLOBAL_POLICY, preset: 'ship-pr', scope: { ...CODING_GLOBAL_POLICY.scope, pathScopes: ['*'] } };
    const context = setup({ policy });
    const binding = context.admit('ship-pr', SHIP);
    context.checkout.message = `${interactiveCommitMessage(binding.workflowId)}\n`;
    context.checkout.paths.push(path);
    context.agentEnds('SUCCEEDED');
    await context.ticks(8);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: code });
    expect(context.count('git_commit') + context.count('git_push') + context.count('github_action')).toBe(0);
  });

  it('publishes nothing when the agent did not succeed', async () => {
    const context = setup();
    const binding = context.admit('ship-pr', SHIP);
    context.agentEnds('LIMIT_EXCEEDED');
    await context.ticks(4);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'CODING_AGENT_FAILED:LIMIT_EXCEEDED' });
    expect(context.count('exec_run') + context.count('git_push')).toBe(0);
  });

  it('fails every run at the kill switch', async () => {
    const context = setup();
    const binding = context.admit('ship-pr', SHIP);
    context.agentEnds('SUCCEEDED');
    context.setEnabled(false);
    await context.ticks(2);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'CODING_DISABLED' });
    expect(context.calls).toEqual([]);
  });

  it('fails closed on a step the policy holds for approval, since an interactive run cannot wait', async () => {
    const policy: GlobalExecutionPolicy = {
      ...CODING_GLOBAL_POLICY, preset: 'ship-pr',
      defaults: { ...CODING_GLOBAL_POLICY.defaults, publish_branch: { effect: 'require_approval', delegable: false } }
    };
    const context = setup({ policy });
    const binding = context.admit('ship-pr', SHIP);
    context.checkout.message = `${interactiveCommitMessage(binding.workflowId)}\n`;
    context.agentEnds('SUCCEEDED');
    await context.ticks(8);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED', error_code: 'ACTION_DENIED:APPROVALS_DISABLED' });
    expect(context.count('git_push')).toBe(0);
  });

  it('stops publishing once the owner narrows the bound preset below ship-pr', async () => {
    const context = setup();
    const binding = context.admit('ship-pr', SHIP);
    context.checkout.message = `${interactiveCommitMessage(binding.workflowId)}\n`;
    await context.ticks(1);
    context.policies.saveGlobal({ ...CODING_GLOBAL_POLICY, preset: 'safe-coding' });
    context.agentEnds('SUCCEEDED');
    await context.ticks(8);
    expect(context.run(binding.workflowId)).toMatchObject({ state: 'FAILED' });
    expect(String(context.run(binding.workflowId).error_code)).toMatch(/POLICY_STALE/u);
    expect(context.count('git_push')).toBe(0);
  });
});
